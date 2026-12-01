import { randomUUID } from "node:crypto";
import type {
  ProviderConfigState,
  ProviderModel,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import type { RoomConnection } from "./runroom.js";

export type Frame = Record<string, unknown>;

export function record(value: unknown): Frame | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Frame)
    : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function errorMessage(value: unknown): string {
  return value instanceof Error
    ? value.message
    : (text(record(value)?.message) ?? String(value));
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  checkpoint?: () => void;
}

/** A reconnectable controller subscribes first and explicitly establishes its framing. */
export class RoomProtocol {
  private readonly pending = new Map<string, PendingRequest>();
  private readonly prefix = `paseo-${randomUUID()}-`;
  private nextId = 0;
  private closed = false;
  private readonly unsubscribeMessage: () => void;
  private readonly unsubscribeClose: () => void;
  private assembly:
    | {
        id: string;
        count: number;
        byteLength: number;
        parts: Buffer[];
        bytes: number;
      }
    | undefined;

  constructor(
    private readonly connection: RoomConnection,
    private readonly event: (frame: Frame) => void,
    private readonly disconnected: (error: Error) => void,
  ) {
    // Subscribe before the first query: state/history responses and events share this ordered stream.
    this.unsubscribeMessage = connection.onMessage((frame) =>
      this.receive(frame),
    );
    this.unsubscribeClose = connection.onClose((error) => {
      if (this.closed) return;
      const failure = error ?? new Error("Runroom attachment disconnected");
      this.dispose(failure);
      this.disconnected(failure);
    });
  }

  start(
    type: string,
    fields: Frame = {},
    timeoutMs = 30_000,
    checkpoint?: () => void,
  ): { id: string; result: Promise<unknown> } {
    const id = `${this.prefix}${++this.nextId}`;
    const {
      promise: result,
      resolve,
      reject,
    } = Promise.withResolvers<unknown>();
    if (this.closed) {
      reject(new Error("Runroom attachment is closed"));
      return { id, result };
    }
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`Runroom ${type} request timed out`));
    }, timeoutMs);
    this.pending.set(id, { resolve, reject, timer, checkpoint });
    try {
      this.connection.send({ ...fields, type, id });
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
    return { id, result };
  }

  request(
    type: string,
    fields: Frame = {},
    checkpoint?: () => void,
  ): Promise<unknown> {
    return this.start(type, fields, 30_000, checkpoint).result;
  }

  async initialize(adapter: string): Promise<void> {
    if (adapter !== "omp") return;
    // The ready event is not replayed when attaching to an existing process.
    // Runroom admits one controller, and OMP accepts repeated v2 negotiation.
    const response = record(
      await this.request("negotiate_protocol", { protocolVersion: 2 }),
    );
    if (response?.protocolVersion !== 2) {
      throw new Error(
        "OMP must support RPC protocol v2 for large conversation attachment",
      );
    }
  }

  send(frame: Frame): void {
    if (this.closed) throw new Error("Runroom attachment is closed");
    this.connection.send(frame);
  }

  close(): void {
    if (this.closed) return;
    this.dispose(new Error("Runroom attachment closed"));
    // This closes rpc-attach, not the daemon-owned harness. No abort/shutdown command is sent.
    this.connection.close();
  }

  private dispose(error: Error): void {
    this.closed = true;
    this.unsubscribeMessage();
    this.unsubscribeClose();
    this.assembly = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private receive(frame: Frame): void {
    if (this.closed) return;
    if (frame.type === "rpc_chunk") {
      try {
        this.chunk(frame);
      } catch (error) {
        const failure = new Error(
          `Invalid Runroom RPC chunk: ${errorMessage(error)}`,
        );
        this.close();
        this.disconnected(failure);
      }
      return;
    }
    if (frame.type === "response" && typeof frame.id === "string") {
      const pending = this.pending.get(frame.id);
      if (pending) {
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        pending.checkpoint?.();
        if (frame.success === true) pending.resolve(frame.data);
        else
          pending.reject(
            new Error(
              text(frame.error) ??
                text(record(frame.error)?.message) ??
                "Runroom RPC request failed",
            ),
          );
        return;
      }
      // OMP can reject an acknowledged prompt later with another response for the same ID.
      if (
        frame.id.startsWith(this.prefix) &&
        frame.command === "prompt" &&
        frame.success === false
      ) {
        this.event({
          type: "prompt_result",
          id: frame.id,
          status: "error",
          error: { message: text(frame.error) ?? "Prompt failed" },
        });
      }
      return;
    }
    this.event(frame);
  }

  private chunk(frame: Frame): void {
    const { chunkId, index, count, byteLength, data } = frame;
    if (
      typeof chunkId !== "string" ||
      !chunkId ||
      chunkId.length > 128 ||
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 2 ||
      count > 256 ||
      index >= count ||
      typeof byteLength !== "number" ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 1024 * 1024 ||
      byteLength > 64 * 1024 * 1024 ||
      typeof data !== "string" ||
      !data ||
      data.length > 349528
    )
      throw new Error("invalid header");
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 256 * 1024 || bytes.toString("base64") !== data)
      throw new Error("invalid base64");
    if (!this.assembly) {
      if (index !== 0) throw new Error("missing first chunk");
      this.assembly = { id: chunkId, count, byteLength, parts: [], bytes: 0 };
    }
    const assembly = this.assembly;
    if (
      assembly.id !== chunkId ||
      assembly.count !== count ||
      assembly.byteLength !== byteLength ||
      assembly.parts.length !== index
    ) {
      throw new Error("out-of-order chunk");
    }
    assembly.parts.push(bytes);
    assembly.bytes += bytes.length;
    if (assembly.bytes > byteLength) throw new Error("payload too large");
    if (assembly.parts.length !== count) return;
    this.assembly = undefined;
    if (assembly.bytes !== byteLength)
      throw new Error("payload length mismatch");
    const decoded = record(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(assembly.parts),
        ),
      ),
    );
    if (!decoded || decoded.type === "rpc_chunk")
      throw new Error("invalid payload");
    this.receive(decoded);
  }
}

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function thinkingOptions(
  model: Frame | undefined,
  adapter: string,
): ProviderThinkingOption[] {
  if (model?.reasoning !== true) return [];
  let levels: string[];
  if (adapter === "omp") {
    const efforts = record(model.thinking)?.efforts;
    levels = Array.isArray(efforts)
      ? efforts.filter(
          (level): level is string =>
            typeof level === "string" && LEVELS.includes(level),
        )
      : LEVELS;
    levels = ["auto", ...levels];
  } else {
    const mapping = record(model.thinkingLevelMap);
    levels = LEVELS.filter(
      (level) =>
        mapping?.[level] !== null &&
        (!(level === "xhigh" || level === "max") ||
          mapping?.[level] !== undefined),
    );
  }
  return levels.map((id) => ({
    id,
    label: id === "xhigh" ? "XHigh" : id[0].toUpperCase() + id.slice(1),
  }));
}

export function modelReference(model: Frame | undefined): string | undefined {
  return typeof model?.provider === "string" && typeof model.id === "string"
    ? `${model.provider}/${model.id}`
    : undefined;
}

export function mapModel(model: Frame, adapter: string): ProviderModel {
  const id = modelReference(model);
  if (!id) throw new Error("Harness returned a model without provider/id");
  const options = thinkingOptions(model, adapter);
  return {
    id,
    label: `${model.provider}/${text(model.name) ?? model.id}`,
    ...(typeof model.contextWindow === "number"
      ? { contextWindowMaxTokens: model.contextWindow }
      : {}),
    ...(options.length ? { thinkingOptions: options } : {}),
    metadata: { provider: String(model.provider), modelId: String(model.id) },
  };
}

export function configState(
  state: Frame,
  models: Frame[],
  adapter: string,
): ProviderConfigState {
  const current = record(state.model);
  const available = [...models];
  const currentId = modelReference(current);
  if (
    current &&
    currentId &&
    !available.some((model) => modelReference(model) === currentId)
  )
    available.push(current);
  return {
    model: currentId,
    thinkingOption: text(state.thinkingLevel),
    models: available.map((model) => mapModel(model, adapter)),
    modes: [],
    thinkingOptions: thinkingOptions(current, adapter),
    settings: [],
  };
}

export function mapPermission(
  frame: Frame,
  adapter: string,
): ProviderPermissionRequest | undefined {
  if (
    typeof frame.id !== "string" ||
    !["confirm", "select", "input", "editor"].includes(String(frame.method))
  )
    return;
  const title = text(frame.title) ?? "Harness question";
  const options = Array.isArray(frame.options)
    ? frame.options.filter(
        (option): option is string => typeof option === "string",
      )
    : [];
  const toolApproval =
    adapter === "omp" &&
    frame.method === "select" &&
    title.startsWith("Allow tool: ") &&
    options.length === 2 &&
    options[0] === "Approve" &&
    options[1] === "Deny";
  return {
    id: frame.id,
    name: toolApproval
      ? title.split("\n")[0].slice("Allow tool: ".length)
      : `${adapter} ${frame.method}`,
    kind: toolApproval ? "tool" : "question",
    title,
    description: text(frame.message),
    ...(toolApproval
      ? {
          actions: [
            {
              id: "approve",
              label: "Approve",
              behavior: "allow" as const,
              variant: "primary" as const,
            },
            {
              id: "deny",
              label: "Deny",
              behavior: "deny" as const,
              variant: "danger" as const,
            },
          ],
        }
      : {
          input: {
            questions: [
              {
                question: title,
                header: "Answer",
                options: (frame.method === "confirm"
                  ? ["Yes", "No"]
                  : options
                ).map((label) => ({ label })),
                multiSelect: false,
                ...(typeof frame.placeholder === "string"
                  ? { placeholder: frame.placeholder }
                  : {}),
              },
            ],
          },
        }),
    metadata: { method: String(frame.method), toolApproval, options },
  };
}

export function permissionResponse(
  request: ProviderPermissionRequest,
  response: ProviderPermissionResponse,
): Frame {
  if (response.behavior === "allow" && response.updatedPermissions?.length)
    throw new Error("Runroom cannot change harness permission policies");
  if (request.metadata?.toolApproval === true)
    return { value: response.behavior === "allow" ? "Approve" : "Deny" };
  if (response.behavior === "deny") return { cancelled: true };
  const answers = record(response.updatedInput?.answers);
  const answer =
    text(response.updatedInput?.value) ??
    (answers
      ? Object.values(answers).find(
          (value): value is string => typeof value === "string",
        )
      : undefined);
  if (request.metadata?.method === "confirm") {
    if (answer === undefined) return { confirmed: true };
    if (!/^(yes|no)$/i.test(answer.trim()))
      throw new Error("Confirmation answer must be Yes or No");
    return { confirmed: /^yes$/i.test(answer.trim()) };
  }
  if (answer === undefined) throw new Error("A text answer is required");
  if (
    request.metadata?.method === "select" &&
    Array.isArray(request.metadata.options) &&
    !request.metadata.options.includes(answer)
  ) {
    throw new Error("Answer is not one of the harness options");
  }
  return { value: answer };
}
