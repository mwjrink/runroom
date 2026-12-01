import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  createProvider,
  roomAvailability,
  roomPersistence,
} from "./provider.js";
import {
  configState,
  mapPermission,
  permissionResponse,
  record,
  RoomProtocol,
  type Frame,
} from "./protocol.js";
import { eventsAfterSnapshot, TimelineMapper } from "./protocol-timeline.js";
import type { Room, RoomConnection } from "./runroom.js";

class Attachment implements RoomConnection {
  readonly sent: Frame[] = [];
  readonly messages = new Set<(message: Frame) => void>();
  readonly closures = new Set<(error?: Error) => void>();
  detached = false;

  send(message: unknown): void {
    const frame = record(message);
    assert.ok(frame);
    assert.ok(
      this.messages.size,
      "subscribe before sending the first state query",
    );
    this.sent.push(frame);
  }
  onMessage(listener: (message: Frame) => void): () => void {
    this.messages.add(listener);
    return () => {
      this.messages.delete(listener);
    };
  }
  onClose(listener: (error?: Error) => void): () => void {
    this.closures.add(listener);
    return () => {
      this.closures.delete(listener);
    };
  }
  close(): void {
    this.detached = true;
  }
  receive(frame: Frame): void {
    for (const listener of this.messages) listener(frame);
  }
  disconnect(error: Error): void {
    for (const listener of this.closures) listener(error);
  }
}

test("RPC subscriptions precede queries and response checkpoints precede following events in the same tick", async () => {
  const attachment = new Attachment();
  const order: string[] = [];
  const protocol = new RoomProtocol(
    attachment,
    (frame) => order.push(String(frame.type)),
    () => assert.fail("unexpected disconnect"),
  );
  const pending = protocol.start("get_state", {}, 30_000, () =>
    order.push("checkpoint"),
  );
  attachment.receive({ type: "agent_start" });
  attachment.receive({
    type: "response",
    command: "get_state",
    id: pending.id,
    success: true,
    data: { isStreaming: true },
  });
  attachment.receive({ type: "agent_end" });
  assert.deepEqual(order, ["agent_start", "checkpoint", "agent_end"]);
  assert.deepEqual(await pending.result, { isStreaming: true });
  protocol.close();
});

test("foreign replies cannot resolve a request and late own prompt rejection remains observable", async () => {
  const attachment = new Attachment();
  const events: Frame[] = [];
  const protocol = new RoomProtocol(
    attachment,
    (frame) => events.push(frame),
    () => assert.fail("unexpected disconnect"),
  );
  const pending = protocol.start("prompt", { message: "hello" });
  attachment.receive({
    type: "response",
    command: "prompt",
    id: "another-client",
    success: true,
  });
  attachment.receive({
    type: "response",
    command: "prompt",
    id: pending.id,
    success: true,
    data: { agentInvoked: true },
  });
  assert.deepEqual(await pending.result, { agentInvoked: true });
  attachment.receive({
    type: "response",
    command: "prompt",
    id: "another-client",
    success: false,
    error: "foreign failure",
  });
  attachment.receive({
    type: "response",
    command: "prompt",
    id: pending.id,
    success: false,
    error: "Missing API key",
  });
  assert.deepEqual(events, [
    {
      type: "prompt_result",
      id: pending.id,
      status: "error",
      error: { message: "Missing API key" },
    },
  ]);
  protocol.close();
});

test("RPC errors reject and disconnecting rejects in-flight calls without aborting the harness", async () => {
  const attachment = new Attachment();
  let failure: Error | undefined;
  const protocol = new RoomProtocol(
    attachment,
    () => {},
    (error) => {
      failure = error;
    },
  );
  const denied = protocol.start("set_model", {
    provider: "provider",
    modelId: "absent",
  });
  const rejection = assert.rejects(denied.result);
  attachment.receive({
    type: "response",
    id: denied.id,
    command: "set_model",
    success: false,
    error: "model absent",
  });
  await rejection;
  const pending = protocol.request("get_messages");
  const disconnected = assert.rejects(pending);
  const disconnectError = new Error("socket lost");
  attachment.disconnect(disconnectError);
  await disconnected;
  assert.equal(failure, disconnectError);
  assert.deepEqual(
    attachment.sent.map((frame) => frame.type),
    ["set_model", "get_messages"],
  );
});

test("closing only detaches and rejects pending RPCs, never sends abort or shutdown", async () => {
  const attachment = new Attachment();
  const protocol = new RoomProtocol(
    attachment,
    () => {},
    () => assert.fail("intentional close is not a failure"),
  );
  const pending = protocol.request("get_state");
  const rejection = assert.rejects(pending);
  protocol.close();
  protocol.close();
  await rejection;
  assert.equal(attachment.detached, true);
  assert.deepEqual(
    attachment.sent.map((frame) => frame.type),
    ["get_state"],
  );
  assert.equal(attachment.messages.size, 0);
});

test("OMP negotiates v2 before large history queries, including reconnects", async () => {
  const attachment = new Attachment();
  const protocol = new RoomProtocol(
    attachment,
    () => {},
    () => assert.fail("unexpected disconnect"),
  );
  for (let reconnect = 0; reconnect < 2; reconnect++) {
    const initialized = protocol.initialize("omp");
    const negotiation = attachment.sent.at(-1);
    assert.equal(negotiation?.type, "negotiate_protocol");
    assert.equal(negotiation.protocolVersion, 2);
    attachment.receive({
      type: "response",
      id: negotiation.id,
      success: true,
      data: { protocolVersion: 2 },
    });
    await initialized;
  }
  const pending = protocol.start("get_messages");
  const content = "x".repeat(1024 * 1024);
  const bytes = Buffer.from(
    JSON.stringify({
      type: "response",
      command: "get_messages",
      id: pending.id,
      success: true,
      data: { messages: [{ role: "user", content }] },
    }),
  );
  const chunkSize = 256 * 1024;
  const count = Math.ceil(bytes.length / chunkSize);
  for (let index = 0; index < count; index++)
    attachment.receive({
      type: "rpc_chunk",
      chunkId: "large-history",
      index,
      count,
      byteLength: bytes.length,
      data: bytes
        .subarray(index * chunkSize, (index + 1) * chunkSize)
        .toString("base64"),
    });
  assert.deepEqual(await pending.result, {
    messages: [{ role: "user", content }],
  });
  assert.deepEqual(
    attachment.sent.map((frame) => frame.type),
    ["negotiate_protocol", "negotiate_protocol", "get_messages"],
  );
  protocol.close();
});

test("Pi keeps its native protocol and OMP must confirm v2", async () => {
  const attachment = new Attachment();
  const protocol = new RoomProtocol(
    attachment,
    () => {},
    () => {},
  );
  await protocol.initialize("pi");
  assert.equal(attachment.sent.length, 0);
  const initialized = protocol.initialize("omp");
  const negotiation = attachment.sent.at(-1);
  attachment.receive({
    type: "response",
    id: negotiation?.id,
    success: true,
    data: { protocolVersion: 1 },
  });
  await assert.rejects(initialized);
  protocol.close();
});

test("malformed chunks fail explicitly and detach instead of silently losing history", () => {
  const attachment = new Attachment();
  let failure: Error | undefined;
  new RoomProtocol(
    attachment,
    () => assert.fail("must not emit corrupt data"),
    (error) => {
      failure = error;
    },
  );
  attachment.receive({
    type: "rpc_chunk",
    chunkId: "bad",
    index: 1,
    count: 2,
    byteLength: 1024 * 1024,
    data: "eA==",
  });
  assert.ok(failure instanceof Error);
  assert.equal(attachment.detached, true);
});

test("history and streaming upsert one assistant item and preserve separate reasoning", () => {
  const items: ProviderTimelineItem[] = [];
  const mapper = new TimelineMapper((item) => items.push(item));
  mapper.restore(
    [
      {
        role: "assistant",
        timestamp: 42,
        content: [
          { type: "text", text: "Hel" },
          { type: "thinking", thinking: "Think" },
        ],
      },
    ],
    true,
  );
  mapper.handle({
    type: "message_update",
    message: {
      role: "assistant",
      timestamp: 42,
      content: [
        { type: "text", text: "Hello" },
        { type: "thinking", thinking: "Thinking" },
      ],
    },
    assistantMessageEvent: { type: "text_delta", delta: "lo" },
  });
  mapper.handle({
    type: "message_end",
    message: {
      role: "assistant",
      timestamp: 42,
      content: [
        { type: "text", text: "Hello" },
        { type: "thinking", thinking: "Thinking" },
      ],
    },
  });
  const assistant = items.filter((item) => item.type === "assistant_message");
  assert.equal(assistant.length, 2);
  assert.equal(assistant[0].id, assistant[1].id);
  assert.equal(assistant[1].text, "Hello");
  const reasoning = items.filter((item) => item.type === "reasoning");
  assert.equal(reasoning.length, 2);
  assert.notEqual(reasoning[1].id, assistant[1].id);
});

test("Pi delta-only streaming produces cumulative replacements", () => {
  const items: ProviderTimelineItem[] = [];
  const mapper = new TimelineMapper((item) => items.push(item));
  mapper.handle({
    type: "message_start",
    message: { role: "assistant", timestamp: 5, content: [] },
  });
  mapper.handle({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: "Hello",
    },
  });
  mapper.handle({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      contentIndex: 0,
      delta: " world",
    },
  });
  const assistant = items.filter((item) => item.type === "assistant_message");
  assert.deepEqual(
    assistant.map((item) => item.text),
    ["Hello", "Hello world"],
  );
  assert.equal(assistant[0].id, assistant[1].id);
});

test("snapshot checkpoint removes covered messages/tools but retains an uncommitted assistant", () => {
  const complete: Frame = {
    role: "assistant",
    timestamp: 1,
    content: [{ type: "text", text: "Done" }],
  };
  const partial: Frame = {
    role: "assistant",
    timestamp: 3,
    content: [{ type: "text", text: "Working" }],
  };
  const events: Frame[] = [
    { type: "message_start", message: { ...complete, content: [] } },
    { type: "message_update", message: complete },
    { type: "message_end", message: complete },
    {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "pwd" },
    },
    {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "/work" }] },
    },
    { type: "message_start", message: partial },
    { type: "message_update", message: partial },
    { type: "agent_end", messages: [complete] },
  ];
  const result = eventsAfterSnapshot(events, [
    complete,
    { role: "toolResult", timestamp: 2, toolCallId: "call-1", content: [] },
  ]);
  assert.deepEqual(result, events.slice(5));
});

test("restoring without replay still tracks terminal tools and continues active streaming", () => {
  const items: ProviderTimelineItem[] = [];
  const mapper = new TimelineMapper((item) => items.push(item));
  mapper.restore(
    [
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "bash",
        content: [{ type: "text", text: "done" }],
      },
      {
        role: "assistant",
        timestamp: 3,
        content: [{ type: "text", text: "Partial" }],
      },
    ],
    true,
    false,
  );
  assert.equal(items.length, 0);
  assert.equal(mapper.hasTerminalTool("call"), true);
  mapper.handle({
    type: "message_update",
    message: {
      role: "assistant",
      timestamp: 3,
      content: [{ type: "text", text: "Partial result" }],
    },
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "assistant_message");
});

test("post-registration replay publishes muted history and subsequent snapshots keep their IDs", () => {
  const items: ProviderTimelineItem[] = [];
  const mapper = new TimelineMapper((item) => items.push(item));
  const history: Frame[] = [
    { role: "user", timestamp: 1, content: "Existing question" },
    {
      role: "assistant",
      timestamp: 2,
      content: [{ type: "text", text: "Existing answer" }],
    },
  ];
  mapper.restore(history, false, false);
  assert.equal(items.length, 0);
  mapper.replay(history, false);
  assert.deepEqual(
    items.map((item) => ("text" in item ? item.text : null)),
    ["Existing question", "Existing answer"],
  );
  const ids = items.map((item) => item.id);
  mapper.handle({ type: "message_end", message: history[1] });
  assert.deepEqual(
    items.map((item) => item.id),
    ids,
  );
});

test("reconnecting after compaction preserves runtime-identified message IDs", () => {
  const first: ProviderTimelineItem[] = [];
  const second: ProviderTimelineItem[] = [];
  const earlier: Frame = { role: "user", timestamp: 1, content: "Earlier" };
  const kept: Frame = {
    role: "assistant",
    timestamp: 2,
    content: [{ type: "text", text: "Kept" }],
  };
  const mapper = new TimelineMapper((item) => first.push(item));
  mapper.restore([earlier], false);
  mapper.handle({ type: "message_start", message: kept });
  mapper.handle({
    type: "message_end",
    message: { ...kept, responseId: "arrived-at-completion" },
  });
  new TimelineMapper((item) => second.push(item)).restore(
    [{ ...kept, responseId: "arrived-at-completion" }],
    false,
  );
  assert.equal(first[1].id, second[0].id);
});

test("identical untimestamped history entries are not collapsed", () => {
  const items: ProviderTimelineItem[] = [];
  const message = { role: "user", content: "Again" };
  new TimelineMapper((item) => items.push(item)).restore(
    [message, message],
    false,
  );
  assert.equal(items.length, 2);
  assert.notEqual(items[0].id, items[1].id);
});

test("tool lifecycle preserves original arguments, partial output, and failure status", () => {
  const items: ProviderTimelineItem[] = [];
  const mapper = new TimelineMapper((item) => items.push(item));
  mapper.handle({
    type: "tool_execution_start",
    toolCallId: "shell-1",
    toolName: "bash",
    args: { command: "false" },
  });
  mapper.handle({
    type: "tool_execution_update",
    toolCallId: "shell-1",
    toolName: "bash",
    partialResult: { content: [{ type: "text", text: "working" }] },
  });
  mapper.handle({
    type: "tool_execution_end",
    toolCallId: "shell-1",
    toolName: "bash",
    isError: true,
    result: { content: [{ type: "text", text: "failed" }] },
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].id, items[2].id);
  const final = items[2];
  assert.equal(final.type, "tool_call");
  if (final.type !== "tool_call") assert.fail("expected tool call");
  assert.equal(final.status, "failed");
  assert.deepEqual(final.detail, {
    type: "shell",
    command: "false",
    output: "failed",
  });
});

test("model catalogs expose actual harness reasoning support rather than invented modes", () => {
  const model = {
    provider: "anthropic",
    id: "model",
    reasoning: true,
    thinkingLevelMap: { high: null, xhigh: "high" },
  };
  const pi = configState({ model, thinkingLevel: "medium" }, [model], "pi");
  assert.equal(pi.model, "anthropic/model");
  assert.deepEqual(
    pi.thinkingOptions.map((option) => option.id),
    ["off", "minimal", "low", "medium", "xhigh"],
  );
  assert.deepEqual(pi.modes, []);
  const ompModel = {
    provider: "openai",
    id: "model",
    reasoning: true,
    thinking: { efforts: ["low", "high"] },
  };
  const omp = configState(
    { model: ompModel, thinkingLevel: "auto" },
    [],
    "omp",
  );
  assert.deepEqual(
    omp.thinkingOptions.map((option) => option.id),
    ["auto", "low", "high"],
  );
  assert.equal(omp.models[0].id, "openai/model");
});

test("OMP tool approval denial is an explicit Deny answer, never an approval or ignored cancellation", () => {
  const request = mapPermission(
    {
      type: "extension_ui_request",
      id: "approval",
      method: "select",
      title: "Allow tool: bash\nCommand: pwd",
      options: ["Approve", "Deny"],
    },
    "omp",
  );
  assert.ok(request);
  assert.equal(request.kind, "tool");
  assert.deepEqual(permissionResponse(request, { behavior: "deny" }), {
    value: "Deny",
  });
  assert.deepEqual(permissionResponse(request, { behavior: "allow" }), {
    value: "Approve",
  });
});

test("questions require valid answers and unsupported policy updates fail explicitly", () => {
  const request = mapPermission(
    {
      type: "extension_ui_request",
      id: "select",
      method: "select",
      title: "Pick",
      options: ["A", "B"],
    },
    "pi",
  );
  assert.ok(request);
  assert.deepEqual(
    permissionResponse(request, {
      behavior: "allow",
      updatedInput: { answers: { Answer: "B" } },
    }),
    { value: "B" },
  );
  assert.deepEqual(permissionResponse(request, { behavior: "deny" }), {
    cancelled: true,
  });
  assert.throws(() =>
    permissionResponse(request, {
      behavior: "allow",
      updatedInput: { answers: { Answer: "Other" } },
    }),
  );
  assert.throws(() =>
    permissionResponse(request, {
      behavior: "allow",
      updatedPermissions: [{ mode: "always" }],
    }),
  );
  assert.equal(
    mapPermission(
      { type: "extension_ui_request", id: "custom", method: "custom" },
      "pi",
    ),
    undefined,
  );
});

test("generic, occupied, and exited rooms remain explicitly unavailable", () => {
  const room: Room = {
    id: "room-1",
    instance_id: null,
    profile: "default",
    adapter: "pi",
    current_directory: "/work",
    sandbox_directory: null,
    process_id: 100,
    attached: false,
    exit_code: null,
  };
  assert.equal(roomAvailability(room).available, true);
  assert.equal(
    roomAvailability({ ...room, adapter: "generic" }).available,
    false,
  );
  assert.equal(roomAvailability({ ...room, attached: true }).available, false);
  assert.equal(roomAvailability({ ...room, exit_code: 0 }).available, false);
});

test("provider advertises only implemented operations and refuses opens without an existing room", async () => {
  const connection = await createProvider().connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "prompt.command",
      "prompt.output_schema",
      "session.configure",
      "session.persistence",
      "session.archive",
      "permission.tool_policy",
    ],
  });
  assert.deepEqual(connection.capabilities, [
    "prompt.message",
    "session.configure",
    "session.persistence",
  ]);
  await assert.rejects(
    connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "session",
      history: "skip",
      config: {
        cwd: "/work",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
    }),
  );
  await assert.rejects(
    connection.send({
      type: "session.archive",
      requestId: "archive",
      persistence: roomPersistence("room"),
    }),
  );
  await connection.close();
});
