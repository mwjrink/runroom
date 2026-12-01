import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConfigChanges,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderModel,
  type ProviderPermissionRequest,
  type ProviderPermissionResponse,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import {
  attachRoom,
  listRooms,
  type Room,
  type RoomConnection,
} from "./runroom.js";
import {
  configState,
  errorMessage,
  mapPermission,
  permissionResponse,
  record,
  RoomProtocol,
  text,
  type Frame,
} from "./protocol.js";
import { eventsAfterSnapshot, TimelineMapper } from "./protocol-timeline.js";

const CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "prompt.steer",
  "session.configure",
  "session.list",
  "session.persistence",
  "permission",
] as const;

export interface RoomAvailability {
  available: boolean;
  reason?: string;
}

export function roomAvailability(room: Room): RoomAvailability {
  if (room.adapter !== "pi" && room.adapter !== "omp")
    return {
      available: false,
      reason: `Adapter ${room.adapter} does not expose a supported Pi/OMP RPC protocol`,
    };
  if (room.exit_code !== null)
    return { available: false, reason: `Harness exited (${room.exit_code})` };
  if (room.attached)
    return {
      available: false,
      reason: "Room already has an attached RPC client",
    };
  return { available: true };
}

export function roomPersistence(roomId: string): ProviderPersistence {
  return { version: 1, data: { roomId } };
}

const attachedRooms = new Map<string, AttachedSession>();

/** Paseo's create path registers its timeline consumer only after session.ready. */
export async function synchronizeRoom(roomId: string): Promise<void> {
  const session = attachedRooms.get(roomId);
  if (!session) throw new Error("Runroom attachment is no longer available");
  await session.synchronize();
}

function selectedRoom(
  input: Extract<ProviderInput, { type: "session.open" }>,
): string {
  if (input.persistence) {
    const roomId = record(input.persistence.data)?.roomId;
    if (
      input.persistence.version !== 1 ||
      typeof roomId !== "string" ||
      !roomId
    )
      throw new Error(
        "Invalid Runroom persistence; expected version 1 and data.roomId",
      );
    const optionId = input.config.providerOptions?.roomId;
    if (optionId !== undefined && optionId !== roomId)
      throw new Error(
        "Runroom room selection conflicts with persisted room identity",
      );
    return roomId;
  }
  const roomId = input.config.providerOptions?.roomId;
  if (typeof roomId !== "string" || !roomId)
    throw new Error(
      "Select an existing Runroom room. This provider never creates harness processes.",
    );
  return roomId;
}

export function createProvider(): ProviderRegistration {
  return {
    id: "runroom",
    label: "Runroom",
    description:
      "Attach to existing daemon-owned Pi and OMP RPC rooms; closing only disconnects",
    async status() {
      try {
        await listRooms();
        return { available: true };
      } catch (error) {
        return { available: false, diagnostic: errorMessage(error) };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1))
        throw new Error("Runroom requires Paseo provider protocol version 1");
      return createConnection(
        negotiateProviderCapabilities(request.capabilities, CAPABILITIES),
      );
    },
  };
}

function createConnection(capabilities: readonly string[]): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, AttachedSession>();
  const opening = new Set<string>();
  let closed = false;
  const emit = (event: ProviderEvent): void => {
    if (!closed) for (const listener of listeners) listener(event);
  };

  async function dispatch(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog": {
        const models = new Map<string, ProviderModel>([
          [
            "existing",
            {
              id: "existing",
              label: "Keep room model",
              description: "Attach without changing the running harness model",
            },
          ],
        ]);
        for (const session of sessions.values()) {
          if (
            input.cwd &&
            input.cwd !== session.room.current_directory &&
            input.cwd !== session.room.sandbox_directory
          )
            continue;
          for (const model of session.configuration.models)
            models.set(model.id, model);
        }
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: { models: [...models.values()], modes: [] },
        });
        return;
      }
      case "sessions": {
        let rooms = await listRooms();
        if (input.cwd)
          rooms = rooms.filter(
            (room) =>
              room.current_directory === input.cwd ||
              room.sandbox_directory === input.cwd,
          );
        if (input.query) {
          const query = input.query.toLowerCase();
          rooms = rooms.filter((room) =>
            `${room.id} ${room.profile} ${room.adapter} ${room.current_directory}`
              .toLowerCase()
              .includes(query),
          );
        }
        if (input.limit !== undefined)
          rooms = rooms.slice(0, Math.max(0, input.limit));
        emit({
          type: "sessions",
          requestId: input.requestId,
          sessions: rooms.map((room) => {
            const availability = roomAvailability(room);
            return {
              persistence: roomPersistence(room.id),
              cwd: room.current_directory,
              title: `${room.profile} · ${room.id}`,
              description: availability.available
                ? `${room.adapter} · existing Runroom room`
                : `Unavailable: ${availability.reason}`,
            };
          }),
        });
        return;
      }
      case "session.open": {
        try {
          const roomId = selectedRoom(input);
          if (
            [...sessions.values()].some((session) => session.room.id === roomId)
          )
            throw new Error(
              "This Runroom room is already attached by this provider connection",
            );
          const room = (await listRooms()).find(
            (candidate) => candidate.id === roomId,
          );
          if (!room)
            throw new Error(`Runroom room no longer exists: ${roomId}`);
          const availability = roomAvailability(room);
          if (!availability.available) throw new Error(availability.reason);
          if (closed) return;
          const connection = await attachRoom(roomId);
          if (closed) {
            connection.close();
            return;
          }
          const session = new AttachedSession(
            input.sessionId,
            room,
            connection,
            emit,
          );
          sessions.set(input.sessionId, session);
          attachedRooms.set(roomId, session);
          try {
            await session.open(input, capabilities);
          } catch (error) {
            session.close();
            sessions.delete(input.sessionId);
            throw error;
          }
        } finally {
          opening.delete(input.sessionId);
        }
        return;
      }
      case "session.close": {
        const session = requireSession(input.sessionId);
        session.close();
        sessions.delete(input.sessionId);
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.prompt":
        await requireSession(input.sessionId).prompt(input.prompt);
        return;
      case "session.configure":
        await requireSession(input.sessionId).configure(input.changes);
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.interrupt":
        await requireSession(input.sessionId).interrupt();
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      case "session.permission":
        await requireSession(input.sessionId).respond(
          input.permissionId,
          input.response,
        );
        return;
      default:
        throw new Error(`Runroom does not support ${input.type}`);
    }
  }

  function requireSession(id: string): AttachedSession {
    const session = sessions.get(id);
    if (!session) throw new Error(`Unknown Runroom session: ${id}`);
    return session;
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Runroom provider connection is closed");
      requireProviderCapabilities(capabilities, input);
      if (input.type === "session.open") {
        if (sessions.has(input.sessionId) || opening.has(input.sessionId))
          throw new Error(`Session already exists: ${input.sessionId}`);
        selectedRoom(input);
        opening.add(input.sessionId);
      } else if ("sessionId" in input) {
        requireSession(input.sessionId);
      }
      // The boundary acknowledges admission here; operation results arrive as correlated events.
      queueMicrotask(() => {
        if (closed) return;
        void dispatch(input).catch((error: unknown) => {
          if ("requestId" in input)
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: errorMessage(error) },
            });
          else if (input.type === "session.prompt")
            emit({
              type: "session.prompt_result",
              sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId,
              result: {
                type: "failed",
                error: { message: errorMessage(error) },
              },
            });
          else if (input.type === "session.permission")
            emit({
              type: "session.notice",
              sessionId: input.sessionId,
              notice: {
                id: `permission-error:${input.permissionId}`,
                severity: "error",
                title: "Permission response failed",
                description: errorMessage(error),
              },
            });
        });
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const session of sessions.values()) session.close();
      sessions.clear();
      listeners.clear();
    },
  };
}

interface ActiveTurn {
  id: string;
  started: boolean;
  canceled: boolean;
  sawAssistant?: boolean;
  error?: string;
}

interface SubmittedPrompt {
  turnId: string;
  clientMessageId: string;
}

class AttachedSession {
  private readonly protocol: RoomProtocol;
  private readonly timeline: TimelineMapper;
  private buffered: Frame[] | undefined = [];
  private state: Frame = {};
  private models: Frame[] = [];
  private closed = false;
  private timelineRegistered = false;
  private turn: ActiveTurn | undefined;
  private readonly permissions = new Map<string, ProviderPermissionRequest>();
  private readonly submitted = new Map<string, SubmittedPrompt>();
  private compactionActive = false;
  private settlingTurnId: string | undefined;
  private settleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly id: string,
    readonly room: Room,
    connection: RoomConnection,
    private readonly emit: (event: ProviderEvent) => void,
  ) {
    this.timeline = new TimelineMapper((item) =>
      this.publish({ type: "timeline.item", sessionId: this.id, item }),
    );
    this.protocol = new RoomProtocol(
      connection,
      (frame) => {
        if (this.buffered) this.buffered.push(frame);
        else this.handle(frame);
      },
      (error) => {
        if (this.closed) return;
        this.finishTurn("failed", error.message);
        this.close();
        this.emit({
          type: "session.runtime_failed",
          sessionId: this.id,
          error: { message: error.message },
        });
      },
    );
  }

  get configuration(): ProviderConfigState {
    return configState(this.state, this.models, this.room.adapter);
  }

  async open(
    input: Extract<ProviderInput, { type: "session.open" }>,
    capabilities: readonly string[],
  ): Promise<void> {
    this.timelineRegistered = Boolean(input.persistence);
    await this.protocol.initialize(this.room.adapter);
    let stateBoundary = 0;
    let historyBoundary = 0;
    const state = record(
      await this.protocol.request("get_state", {}, () => {
        stateBoundary = this.buffered?.length ?? 0;
      }),
    );
    if (!state || typeof state.isStreaming !== "boolean")
      throw new Error("Harness returned invalid get_state data");
    this.state = state;
    const history = record(
      await this.protocol.request("get_messages", {}, () => {
        historyBoundary = this.buffered?.length ?? 0;
      }),
    );
    if (!history || !Array.isArray(history.messages))
      throw new Error("Harness returned invalid get_messages data");
    const messages = history.messages.map((message: unknown) => {
      const value = record(message);
      if (!value || typeof value.role !== "string")
        throw new Error("Harness returned an invalid history message");
      return value;
    });
    const available = record(
      await this.protocol.request("get_available_models"),
    );
    if (!available || !Array.isArray(available.models))
      throw new Error("Harness returned invalid get_available_models data");
    this.models = available.models.map((model: unknown) => {
      const value = record(model);
      if (!value) throw new Error("Harness returned an invalid model");
      return value;
    });
    if (this.closed)
      throw new Error("Runroom attachment closed while synchronizing");
    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: this.id,
      capabilities,
      restoration: "core",
      persistence: roomPersistence(this.room.id),
      title:
        text(state.sessionName) ??
        input.config.title ??
        `${this.room.profile} · ${this.room.id}`,
      cwd: this.room.current_directory,
    });
    this.publishConfig();
    // Native create discards early conversation rows. Its server handler explicitly
    // synchronizes after registration; import/resume can replay before readiness.
    const replay = input.history === "replay" && Boolean(input.persistence);
    this.timeline.restore(messages, state.isStreaming === true, replay);
    if (state.isStreaming === true) this.startTurn();
    this.compactionActive = state.isCompacting === true;
    if (this.compactionActive)
      this.timeline.handle({ type: "compaction_start" });
    const buffered = this.buffered ?? [];
    const beforeHistory = eventsAfterSnapshot(
      buffered.slice(0, historyBoundary),
      messages,
    );
    const stateCovered = new Set(buffered.slice(0, stateBoundary));
    // State is a checkpoint in the same ordered RPC stream, not a guess taken before subscription.
    for (const frame of [
      ...beforeHistory,
      ...buffered.slice(historyBoundary),
    ]) {
      if (stateCovered.has(frame) && isStateEvent(frame)) continue;
      this.handle(frame);
    }
    this.buffered = undefined;
    if (
      input.config.systemPrompt ||
      Object.keys(input.config.mcpServers).length ||
      Object.keys(input.config.env).length
    ) {
      this.publish({
        type: "session.notice",
        sessionId: this.id,
        notice: {
          id: "runroom-existing-configuration",
          severity: "warning",
          title: "Using existing harness configuration",
          description:
            "Attaching does not change the room's environment, system prompt, MCP servers, or launch settings.",
        },
      });
    }
    if (input.config.mode || Object.keys(input.config.settings).length)
      throw new Error(
        "Runroom cannot apply modes or provider settings to existing rooms",
      );
    const model =
      input.config.model === "existing" ? undefined : input.config.model;
    if (model || input.config.thinkingOption)
      await this.configure({
        model,
        thinkingOption: input.config.thinkingOption,
      });
    this.publish({
      type: "session.ready",
      requestId: input.requestId,
      sessionId: this.id,
    });
  }

  async synchronize(): Promise<void> {
    this.assertOpen();
    this.timelineRegistered = true;
    if (this.buffered)
      throw new Error("Room synchronization is already in progress");
    this.buffered = [];
    let stateBoundary = 0;
    let historyBoundary = 0;
    try {
      const state = record(
        await this.protocol.request("get_state", {}, () => {
          stateBoundary = this.buffered?.length ?? 0;
        }),
      );
      if (!state || typeof state.isStreaming !== "boolean")
        throw new Error("Harness returned invalid get_state data");
      const history = record(
        await this.protocol.request("get_messages", {}, () => {
          historyBoundary = this.buffered?.length ?? 0;
        }),
      );
      if (!history || !Array.isArray(history.messages))
        throw new Error("Harness returned invalid get_messages data");
      const messages = history.messages.map((message: unknown) => {
        const value = record(message);
        if (!value || typeof value.role !== "string")
          throw new Error("Harness returned an invalid history message");
        return value;
      });
      if (this.closed)
        throw new Error("Runroom attachment closed while synchronizing");
      this.state = state;
      this.publishConfig();
      this.timeline.replay(messages, state.isStreaming);
      if (state.isStreaming && !this.turn) this.startTurn();
      const buffered = this.buffered;
      const stateCovered = new Set(buffered.slice(0, stateBoundary));
      for (const frame of [
        ...eventsAfterSnapshot(buffered.slice(0, historyBoundary), messages),
        ...buffered.slice(historyBoundary),
      ]) {
        if (!stateCovered.has(frame) || !isStateEvent(frame))
          this.handle(frame);
      }
    } finally {
      this.buffered = undefined;
    }
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    this.assertOpen();
    if (prompt.input.type !== "message" || prompt.outputSchema !== undefined)
      throw new Error(
        "Runroom supports message prompts, not commands or structured output schemas",
      );
    if (prompt.clearPendingPermissions && this.permissions.size)
      throw new Error(
        "Resolve pending harness permissions before sending another prompt",
      );
    const pieces: string[] = [];
    const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
    for (const part of prompt.input.content) {
      if (part.type === "text") pieces.push(part.text);
      else if (part.type === "image") images.push(part);
      else throw new Error(`Unsupported Runroom prompt content: ${part.type}`);
    }
    const fields: Frame = {
      message: pieces.join("\n"),
      ...(images.length ? { images } : {}),
    };
    if (prompt.delivery === "steer") {
      const active = this.turn;
      if (!active?.started)
        throw new Error("There is no active Runroom turn to steer");
      this.timeline.expectUser(prompt.clientMessageId);
      try {
        await this.protocol.request("steer", fields);
        this.publish({
          type: "session.prompt_result",
          sessionId: this.id,
          clientMessageId: prompt.clientMessageId,
          result: { type: "steer", turnId: active.id },
        });
      } catch (error) {
        this.timeline.forgetUser(prompt.clientMessageId);
        throw error;
      }
      return;
    }
    if (this.turn)
      throw new Error(
        "A Runroom turn is already active; use steering or interrupt it first",
      );
    const turn: ActiveTurn = {
      id: randomUUID(),
      started: false,
      canceled: false,
    };
    this.turn = turn;
    this.timeline.expectUser(prompt.clientMessageId);
    const request = this.protocol.start("prompt", fields);
    this.submitted.set(request.id, {
      turnId: turn.id,
      clientMessageId: prompt.clientMessageId,
    });
    // A turn handle is admission, not execution success; rejection below terminates this same handle.
    this.publish({
      type: "session.prompt_result",
      sessionId: this.id,
      clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId: turn.id },
    });
    void request.result.then(
      (value) => {
        if (
          record(value)?.agentInvoked === false &&
          this.turn?.id === turn.id
        ) {
          this.finishTurn("completed");
          this.timeline.forgetUser(prompt.clientMessageId);
        }
      },
      (error: unknown) => {
        this.timeline.forgetUser(prompt.clientMessageId);
        if (this.turn?.id === turn.id)
          this.finishTurn("failed", errorMessage(error));
        this.submitted.delete(request.id);
      },
    );
    // Keep only recent prompt correlation; IDs from another RPC client are never consumed.
    if (this.submitted.size > 32)
      this.submitted.delete(this.submitted.keys().next().value as string);
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    this.assertOpen();
    if (
      changes.mode !== undefined ||
      (changes.settings && Object.keys(changes.settings).length)
    )
      throw new Error(
        "Runroom does not support mode or provider-setting changes",
      );
    if (changes.model === null || changes.thinkingOption === null)
      throw new Error(
        "Runroom cannot reset model/thinking to an unspecified default",
      );
    const target = changes.model ?? this.configuration.model;
    const model = this.configuration.models.find(
      (candidate) => candidate.id === target,
    );
    if (changes.model !== undefined && !model)
      throw new Error(`Model is unavailable in this room: ${changes.model}`);
    if (
      changes.thinkingOption !== undefined &&
      !model?.thinkingOptions?.some(
        (option) => option.id === changes.thinkingOption,
      )
    ) {
      throw new Error(
        `Thinking level is unsupported for this model: ${changes.thinkingOption}`,
      );
    }
    try {
      if (
        changes.model !== undefined &&
        changes.model !== this.configuration.model
      ) {
        const slash = changes.model.indexOf("/");
        if (slash <= 0 || slash === changes.model.length - 1)
          throw new Error("Model must use provider/model format");
        await this.protocol.request("set_model", {
          provider: changes.model.slice(0, slash),
          modelId: changes.model.slice(slash + 1),
        });
      }
      if (changes.thinkingOption !== undefined)
        await this.protocol.request("set_thinking_level", {
          level: changes.thinkingOption,
        });
    } finally {
      await this.refreshState();
    }
  }

  async interrupt(): Promise<void> {
    this.assertOpen();
    if (this.turn) this.turn.canceled = true;
    try {
      await this.protocol.request("abort");
    } catch (error) {
      if (this.turn) this.turn.canceled = false;
      throw error;
    }
    // Completion comes from the actual agent boundary, never from the abort acknowledgement.
  }

  async respond(
    id: string,
    response: ProviderPermissionResponse,
  ): Promise<void> {
    this.assertOpen();
    const permission = this.permissions.get(id);
    if (!permission)
      throw new Error(`Unknown or expired harness permission: ${id}`);
    const answer = permissionResponse(permission, response);
    this.protocol.send({ type: "extension_ui_response", id, ...answer });
    this.permissions.delete(id);
    this.publish({
      type: "session.permission_resolved",
      sessionId: this.id,
      permissionId: id,
    });
    if (response.behavior === "deny" && response.interrupt)
      await this.interrupt();
  }

  close(): void {
    if (attachedRooms.get(this.room.id) === this)
      attachedRooms.delete(this.room.id);
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.settleTimer);
    this.settlingTurnId = undefined;
    this.buffered = undefined;
    this.protocol.close();
    this.permissions.clear();
    this.submitted.clear();
  }

  private handle(frame: Frame): void {
    if (this.closed) return;
    switch (frame.type) {
      case "agent_start":
        this.startTurn();
        break;
      case "message_start":
      case "message_update":
      case "tool_execution_start":
        if (
          record(frame.message)?.role === "assistant" ||
          frame.type === "tool_execution_start"
        ) {
          this.startTurn();
          if (record(frame.message)?.role === "assistant" && this.turn)
            this.turn.sawAssistant = true;
        }
        break;
      case "message_end": {
        const message = record(frame.message);
        if (this.turn && message?.role === "assistant") {
          this.turn.sawAssistant = true;
          if (message.stopReason === "aborted") this.turn.canceled = true;
          else if (message.stopReason === "error" || message.errorMessage)
            this.turn.error =
              text(message.errorMessage) ?? "Harness turn failed";
        }
        break;
      }
      case "agent_end":
        if (Array.isArray(frame.messages))
          for (const value of frame.messages) {
            const message = record(value);
            if (message?.role === "assistant" && this.turn) {
              this.turn.sawAssistant = true;
              if (message.stopReason === "aborted") this.turn.canceled = true;
              else if (message.stopReason === "error" || message.errorMessage)
                this.turn.error =
                  text(message.errorMessage) ?? "Harness turn failed";
            }
          }
        if (this.room.adapter === "omp") {
          // OMP emits internal extension-only cycles too; these do not complete a model turn.
          if (this.turn?.sawAssistant) this.settleWhenIdle();
        } else if (frame.willRetry === undefined) this.finishTurn();
        return;
      case "agent_settled":
        this.finishTurn();
        return;
      case "prompt_result":
        this.promptOutcome(frame);
        return;
      case "auto_retry_start":
        if (this.turn) this.turn.error = undefined;
        this.timeline.handle(frame);
        return;
      case "thinking_level_changed":
        this.state = { ...this.state, thinkingLevel: frame.level };
        this.publishConfig();
        return;
      case "model_changed":
        if (record(frame.model))
          this.state = { ...this.state, model: frame.model };
        this.publishConfig();
        return;
      case "extension_ui_request": {
        if (frame.method === "notify") {
          this.publish({
            type: "session.notice",
            sessionId: this.id,
            notice: {
              id: text(frame.id) ?? randomUUID(),
              severity:
                frame.notifyType === "error"
                  ? "error"
                  : frame.notifyType === "warning"
                    ? "warning"
                    : "info",
              title:
                text(frame.message) ??
                text(frame.title) ??
                "Harness notification",
            },
          });
          return;
        }
        const permission = mapPermission(frame, this.room.adapter);
        if (permission) {
          this.permissions.set(permission.id, permission);
          this.publish({
            type: "session.permission",
            sessionId: this.id,
            request: permission,
          });
        } else if (
          typeof frame.id === "string" &&
          ["custom", "dialog"].includes(String(frame.method))
        ) {
          this.protocol.send({
            type: "extension_ui_response",
            id: frame.id,
            cancelled: true,
          });
          this.publish({
            type: "session.notice",
            sessionId: this.id,
            notice: {
              id: `unsupported-ui:${frame.id}`,
              severity: "error",
              title: `Unsupported harness UI request: ${String(frame.method)}`,
              description:
                "The request was cancelled; no approval was granted.",
            },
          });
        }
        return;
      }
      case "extension_ui_cancel":
      case "extension_ui_request_cancelled":
        if (typeof frame.id === "string") {
          this.permissions.delete(frame.id);
          this.publish({
            type: "session.permission_resolved",
            sessionId: this.id,
            permissionId: frame.id,
          });
        }
        return;
      case "process_exit":
        this.finishTurn(
          "failed",
          text(frame.error) ?? "Harness process exited",
        );
        this.publish({
          type: "session.runtime_failed",
          sessionId: this.id,
          error: { message: text(frame.error) ?? "Harness process exited" },
        });
        this.close();
        return;
      case "compaction_start":
      case "auto_compaction_start":
        this.compactionActive = true;
        break;
      case "compaction_end":
      case "auto_compaction_end":
        this.compactionActive = false;
        break;
    }
    this.timeline.handle(frame);
  }

  private promptOutcome(frame: Frame): void {
    const id = text(frame.id);
    if (!id) return;
    const prompt = this.submitted.get(id);
    if (!prompt) return;
    if (frame.status === "error" || frame.error) {
      const error =
        text(record(frame.error)?.message) ??
        text(frame.error) ??
        "Harness rejected prompt";
      if (this.turn?.id === prompt.turnId) this.finishTurn("failed", error);
      else
        this.publish({
          type: "session.notice",
          sessionId: this.id,
          notice: {
            id: `prompt-error:${id}`,
            severity: "error",
            title: "Prompt failed",
            description: error,
          },
        });
      this.timeline.forgetUser(prompt.clientMessageId);
    } else if (
      frame.agentInvoked === false &&
      this.turn?.id === prompt.turnId
    ) {
      this.finishTurn("completed");
      this.timeline.forgetUser(prompt.clientMessageId);
    }
  }

  private startTurn(): void {
    this.turn ??= { id: randomUUID(), started: false, canceled: false };
    if (this.turn.started) return;
    this.turn.started = true;
    this.publish({
      type: "session.turn",
      sessionId: this.id,
      turnId: this.turn.id,
      state: "started",
    });
  }

  private finishTurn(
    state?: "completed" | "failed" | "canceled",
    error?: string,
  ): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.settlingTurnId = undefined;
    for (const permissionId of this.permissions.keys())
      this.publish({
        type: "session.permission_resolved",
        sessionId: this.id,
        permissionId,
      });
    this.permissions.clear();
    const failure = error ?? turn.error;
    const outcome =
      state ?? (turn.canceled ? "canceled" : failure ? "failed" : "completed");
    this.publish({
      type: "session.turn",
      sessionId: this.id,
      turnId: turn.id,
      state: outcome,
      ...(failure ? { error: { message: failure } } : {}),
    });
    void this.refreshState().catch((reason: unknown) => {
      if (!this.closed)
        this.publish({
          type: "session.notice",
          sessionId: this.id,
          notice: {
            id: "state-refresh-failed",
            severity: "warning",
            title: "Could not refresh room state",
            description: errorMessage(reason),
          },
        });
    });
    void this.protocol
      .request("get_session_stats")
      .then((value) => {
        const stats = record(value);
        const tokens = record(stats?.tokens);
        const context = record(stats?.contextUsage);
        this.publish({
          type: "session.usage",
          sessionId: this.id,
          turnId: turn.id,
          usage: {
            ...(typeof tokens?.input === "number"
              ? { inputTokens: tokens.input }
              : {}),
            ...(typeof tokens?.output === "number"
              ? { outputTokens: tokens.output }
              : {}),
            ...(typeof tokens?.cacheRead === "number"
              ? { cachedInputTokens: tokens.cacheRead }
              : {}),
            ...(typeof stats?.cost === "number"
              ? { totalCostUsd: stats.cost }
              : {}),
            ...(typeof context?.tokens === "number"
              ? { contextWindowUsedTokens: context.tokens }
              : {}),
            ...(typeof context?.contextWindow === "number"
              ? { contextWindowMaxTokens: context.contextWindow }
              : {}),
          },
        });
      })
      .catch((reason: unknown) => {
        if (!this.closed)
          this.publish({
            type: "session.notice",
            sessionId: this.id,
            notice: {
              id: "usage-refresh-failed",
              severity: "warning",
              title: "Harness usage unavailable",
              description: errorMessage(reason),
            },
          });
      });
  }

  private settleWhenIdle(): void {
    const turnId = this.turn?.id;
    if (!turnId || this.settlingTurnId === turnId) return;
    this.settlingTurnId = turnId;
    const deadline = Date.now() + 30_000;
    const check = async (): Promise<void> => {
      if (this.closed || this.turn?.id !== turnId) return;
      try {
        await this.refreshState();
        if (this.closed || this.turn?.id !== turnId) return;
        if (
          this.state.isStreaming === false &&
          this.state.isCompacting !== true
        ) {
          this.finishTurn();
          return;
        }
        if (Date.now() >= deadline)
          throw new Error("OMP did not become promptable after agent_end");
        this.settleTimer = setTimeout(() => {
          void check();
        }, 100);
      } catch (error) {
        if (this.closed) return;
        this.publish({
          type: "session.runtime_failed",
          sessionId: this.id,
          error: { message: errorMessage(error) },
        });
        this.close();
      }
    };
    void check();
  }

  private async refreshState(): Promise<void> {
    const state = record(await this.protocol.request("get_state"));
    if (!state || typeof state.isStreaming !== "boolean")
      throw new Error("Harness returned invalid get_state data");
    this.state = state;
    this.publishConfig();
  }

  private publishConfig(): void {
    this.publish({
      type: "session.config",
      sessionId: this.id,
      config: this.configuration,
    });
  }

  private publish(event: ProviderEvent): void {
    if (
      !this.closed &&
      (event.type !== "timeline.item" || this.timelineRegistered)
    )
      this.emit(event);
  }

  private assertOpen(): void {
    if (this.closed || this.buffered)
      throw new Error("Runroom room is not connected and ready");
  }
}

function isStateEvent(frame: Frame): boolean {
  return [
    "agent_start",
    "agent_end",
    "agent_settled",
    "thinking_level_changed",
    "model_changed",
    "compaction_start",
    "compaction_end",
    "auto_compaction_start",
    "auto_compaction_end",
  ].includes(String(frame.type));
}
