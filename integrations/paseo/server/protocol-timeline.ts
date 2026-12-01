import { createHash } from "node:crypto";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { record, text, type Frame } from "./protocol.js";

interface MessageCursor {
  id: string;
  message: Frame;
}

interface ToolCursor {
  name: string;
  args: Frame;
  terminal: boolean;
}

export function messageKey(message: Frame): string {
  // A provider responseId can appear halfway through streaming; timestamp is already stable.
  const identity =
    (typeof message.timestamp === "number" ||
    typeof message.timestamp === "string"
      ? String(message.timestamp)
      : undefined) ??
    text(message.id) ??
    text(message.responseId);
  return `${String(message.role)}:${identity ?? createHash("sha256").update(JSON.stringify(message)).digest("hex")}`;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => text(record(part)?.text) ?? "")
    .filter(Boolean)
    .join("\n");
}

function rendered(value: unknown): string {
  return (
    contentText(record(value)?.content) ||
    (typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
  );
}

export function toolDetail(
  name: string,
  args: Frame,
  result?: unknown,
): ProviderToolCallDetail {
  const output = result === undefined ? undefined : rendered(result);
  const path = text(args.path) ?? text(args.file_path) ?? text(args.filePath);
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
    case "exec":
      return {
        type: "shell",
        command: text(args.command) ?? text(args.cmd) ?? "",
        output,
        ...(typeof record(result)?.exitCode === "number"
          ? { exitCode: record(result)?.exitCode as number }
          : {}),
      };
    case "read":
    case "read_file":
      if (path)
        return {
          type: "read",
          filePath: path,
          content: output,
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        };
      break;
    case "write":
    case "write_file":
      if (path)
        return { type: "write", filePath: path, content: text(args.content) };
      break;
    case "edit":
    case "edit_file":
      if (path)
        return {
          type: "edit",
          filePath: path,
          oldString: text(args.oldText) ?? text(args.old_string),
          newString: text(args.newText) ?? text(args.new_string),
          unifiedDiff: text(record(record(result)?.details)?.diff),
        };
      break;
    case "grep":
    case "find":
    case "glob":
    case "search":
    case "web_search":
      return {
        type: "search",
        query: text(args.pattern) ?? text(args.query) ?? "",
        content: output,
      };
    case "fetch":
    case "web_fetch":
      if (typeof args.url === "string")
        return { type: "fetch", url: args.url, result: output };
      break;
  }
  return {
    type: "plain_text",
    label: name,
    text: [JSON.stringify(args), output].filter(Boolean).join("\n\n"),
  };
}

/** Emits full item replacements under stable IDs, never append-only copies of streamed text. */
export class TimelineMapper {
  private readonly identities = new Map<string, string>();
  private readonly tools = new Map<string, ToolCursor>();
  private readonly emitted = new Map<string, string>();
  private nextMessage = 0;
  private active: MessageCursor | undefined;
  private readonly pendingClients: string[] = [];
  private muted = false;

  constructor(private readonly emit: (item: ProviderTimelineItem) => void) {}

  expectUser(clientMessageId: string): void {
    this.pendingClients.push(clientMessageId);
  }

  forgetUser(clientMessageId: string): void {
    const index = this.pendingClients.indexOf(clientMessageId);
    if (index !== -1) this.pendingClients.splice(index, 1);
  }

  restore(messages: Frame[], streaming: boolean, replay = true): void {
    this.muted = !replay;
    const seen = new Set<string>();
    for (const message of messages) {
      const key = messageKey(message);
      // Two identical messages without runtime timestamps remain distinct history entries.
      if (seen.has(key)) this.identities.delete(key);
      seen.add(key);
      const cursor = this.cursor(message);
      this.message(cursor, false);
      if (streaming && message.role === "assistant") this.active = cursor;
      else this.active = undefined;
    }
    this.muted = false;
  }

  /** Republish authoritative snapshots after the native agent record is registered. */
  replay(messages: Frame[], streaming: boolean): void {
    this.emitted.clear();
    this.restore(messages, streaming);
  }

  hasTerminalTool(callId: string): boolean {
    return this.tools.get(callId)?.terminal === true;
  }

  handle(frame: Frame): void {
    switch (frame.type) {
      case "message_start": {
        const message = record(frame.message);
        if (!message) return;
        const cursor = this.cursor(message);
        if (message.role === "assistant") this.active = cursor;
        this.message(cursor, true);
        return;
      }
      case "message_end": {
        const message = record(frame.message);
        if (!message) return;
        const cursor =
          message.role === "assistant" && this.active
            ? { id: this.active.id, message }
            : this.cursor(message);
        this.identities.set(messageKey(message), cursor.id);
        this.message(cursor, true);
        if (message.role === "assistant") this.active = undefined;
        return;
      }
      case "message_update": {
        const message = record(frame.message);
        if (!this.active)
          this.active = this.cursor(
            message ?? { role: "assistant", content: [] },
          );
        if (message && Array.isArray(message.content)) {
          this.active.message = message;
        } else {
          const update = record(frame.assistantMessageEvent);
          if (!update || typeof update.delta !== "string") return;
          const content = Array.isArray(this.active.message.content)
            ? [...this.active.message.content]
            : [];
          const index =
            typeof update.contentIndex === "number" ? update.contentIndex : 0;
          const part = record(content[index]) ?? {};
          if (update.type === "text_delta")
            content[index] = {
              type: "text",
              text: (text(part.text) ?? "") + update.delta,
            };
          else if (update.type === "thinking_delta")
            content[index] = {
              type: "thinking",
              thinking: (text(part.thinking) ?? "") + update.delta,
            };
          else return;
          this.active.message = { ...this.active.message, content };
        }
        this.message(this.active, true);
        return;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end": {
        const callId = text(frame.toolCallId);
        if (!callId) return;
        const previous = this.tools.get(callId);
        const name = text(frame.toolName) ?? previous?.name ?? "tool";
        const args = record(frame.args) ?? previous?.args ?? {};
        const terminal = frame.type === "tool_execution_end";
        this.tools.set(callId, { name, args, terminal });
        this.tool(
          callId,
          name,
          args,
          terminal ? frame.result : frame.partialResult,
          terminal
            ? frame.isError === true || record(frame.result)?.isError === true
              ? "failed"
              : "completed"
            : "running",
        );
        return;
      }
      case "compaction_start":
      case "auto_compaction_start":
      case "compaction_end":
      case "auto_compaction_end":
        this.item({
          type: "compaction",
          id: "compaction",
          status: String(frame.type).endsWith("start")
            ? "loading"
            : "completed",
          trigger: String(frame.type).startsWith("auto_") ? "auto" : "manual",
          ...(typeof record(frame.result)?.tokensBefore === "number"
            ? { preTokens: record(frame.result)?.tokensBefore as number }
            : {}),
        });
        return;
      case "notice":
        if (typeof frame.message === "string")
          this.item({
            type: "notification",
            id: `notice:${hash(frame)}`,
            level:
              frame.level === "error"
                ? "error"
                : frame.level === "warning"
                  ? "warning"
                  : "info",
            message: frame.message,
          });
        return;
      case "auto_retry_start":
        this.item({
          type: "notification",
          id: `retry:${String(frame.attempt)}`,
          level: "warning",
          message: `Retry ${String(frame.attempt)}/${String(frame.maxAttempts)}: ${text(frame.errorMessage) ?? "Retrying"}`,
        });
        return;
      case "auto_retry_end":
        if (frame.success === false && typeof frame.finalError === "string")
          this.item({
            type: "error",
            id: `retry-error:${String(frame.attempt)}`,
            message: frame.finalError,
          });
        return;
      case "command_output":
        if (typeof frame.text === "string")
          this.item({
            type: "notification",
            id: `command:${hash(frame)}`,
            level: "info",
            message: frame.text,
          });
    }
  }

  private cursor(message: Frame): MessageCursor {
    const key = messageKey(message);
    let id = this.identities.get(key);
    if (!id) {
      const stable =
        message.responseId !== undefined ||
        message.id !== undefined ||
        message.timestamp !== undefined;
      id = stable
        ? `message:${createHash("sha256").update(key).digest("hex")}`
        : `message:${this.nextMessage}`;
      this.nextMessage++;
      this.identities.set(key, id);
    }
    return { id, message };
  }

  private message(cursor: MessageCursor, live: boolean): void {
    const { id, message } = cursor;
    if (message.role === "user") {
      const existing = this.emitted.has(`${id}:user`);
      const clientMessageId =
        live && !existing ? this.pendingClients.shift() : undefined;
      this.item({
        type: "user_message",
        id: `${id}:user`,
        text: contentText(message.content),
        messageId: id,
        ...(clientMessageId ? { clientMessageId } : {}),
      });
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      message.content.forEach((value: unknown, index: number) => {
        const part = record(value);
        if (!part) return;
        if (part.type === "text" && typeof part.text === "string")
          this.item({
            type: "assistant_message",
            id: `${id}:part:${index}`,
            messageId: id,
            text: part.text,
          });
        if (part.type === "thinking" && typeof part.thinking === "string")
          this.item({
            type: "reasoning",
            id: `${id}:part:${index}`,
            text: part.thinking,
          });
        if (part.type === "toolCall" && typeof part.id === "string") {
          const name = text(part.name) ?? "tool";
          const args = record(part.arguments) ?? {};
          if (!this.hasTerminalTool(part.id)) {
            this.tools.set(part.id, { name, args, terminal: false });
            this.tool(part.id, name, args, undefined, "running");
          }
        }
      });
      if (typeof message.errorMessage === "string" && message.errorMessage)
        this.item({
          type: "error",
          id: `${id}:error`,
          message: message.errorMessage,
        });
    } else if (
      message.role === "toolResult" &&
      typeof message.toolCallId === "string"
    ) {
      const previous = this.tools.get(message.toolCallId);
      const name = text(message.toolName) ?? previous?.name ?? "tool";
      const args = previous?.args ?? {};
      this.tools.set(message.toolCallId, { name, args, terminal: true });
      this.tool(
        message.toolCallId,
        name,
        args,
        message,
        message.isError === true ? "failed" : "completed",
      );
    } else if (message.role === "bashExecution") {
      const callId = `${id}:bash`;
      this.item({
        type: "tool_call",
        id: callId,
        callId,
        name: "bash",
        detail: {
          type: "shell",
          command: text(message.command) ?? "",
          output: text(message.output),
          exitCode:
            typeof message.exitCode === "number" ? message.exitCode : null,
        },
        ...(message.cancelled === true
          ? { status: "canceled", error: null }
          : typeof message.exitCode === "number" && message.exitCode !== 0
            ? {
                status: "failed",
                error: text(message.output) ?? `Exit code ${message.exitCode}`,
              }
            : { status: "completed", error: null }),
      });
    } else if (message.role === "custom" && message.display !== false) {
      const content = contentText(message.content);
      if (content)
        this.item({
          type: "notification",
          id: `${id}:custom`,
          level: "info",
          message: content,
        });
    }
  }

  private tool(
    callId: string,
    name: string,
    args: Frame,
    result: unknown,
    status: "running" | "completed" | "failed",
  ): void {
    this.item({
      type: "tool_call",
      id: `tool:${callId}`,
      callId,
      name,
      detail: toolDetail(name, args, result),
      ...(status === "failed"
        ? { status, error: rendered(result) || "Tool failed" }
        : { status, error: null }),
    });
  }

  private item(item: ProviderTimelineItem): void {
    const serialized = JSON.stringify(item);
    if (this.emitted.get(item.id) === serialized) return;
    this.emitted.set(item.id, serialized);
    if (!this.muted) this.emit(item);
  }
}

function hash(frame: Frame): string {
  return createHash("sha256").update(JSON.stringify(frame)).digest("hex");
}

/** Drop history-covered events, preserving partial messages not yet included by get_messages. */
export function eventsAfterSnapshot(
  events: Frame[],
  messages: Frame[],
): Frame[] {
  const known = new Set(messages.map(messageKey));
  const terminalTools = new Set(
    messages
      .filter((message) => message.role === "toolResult")
      .map((message) => text(message.toolCallId)),
  );
  const skip = new Set<number>();
  let assistantGroup: number[] = [];
  for (let index = 0; index < events.length; index++) {
    const frame = events[index];
    const message = record(frame.message);
    if (frame.type === "message_start" && message?.role === "assistant")
      assistantGroup = [];
    if (
      String(frame.type).startsWith("message_") &&
      (message?.role === "assistant" || frame.type === "message_update")
    ) {
      assistantGroup.push(index);
      if (message && known.has(messageKey(message)))
        for (const member of assistantGroup) skip.add(member);
      if (frame.type === "message_end") assistantGroup = [];
    } else if (
      String(frame.type).startsWith("message_") &&
      message &&
      known.has(messageKey(message))
    )
      skip.add(index);
    if (
      String(frame.type).startsWith("tool_execution_") &&
      terminalTools.has(text(frame.toolCallId))
    )
      skip.add(index);
  }
  return events.filter((_, index) => !skip.has(index));
}
