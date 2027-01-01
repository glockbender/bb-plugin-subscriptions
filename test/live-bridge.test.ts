import { afterEach, expect, it, vi } from "vitest";
import { PROVIDER_BRIDGE_PROTOCOL_VERSION } from "@get-bb/plugin-sdk/provider-bridge";
import { createLiveBridge } from "../src/live/bridge.js";
import { registerLiveClaude } from "../src/live/provider.js";
import { openSession, type Ask, type SessionMessage } from "../src/live/session.js";
import checked from "../src/live/checked.json" with { type: "json" };

vi.mock("../src/live/session.js", () => ({ openSession: vi.fn() }));

afterEach(() => { vi.useRealTimers(); });

async function start(asks: Record<string, Ask> = {}, working = true) {
  const messages: any[] = [];
  const bridge = createLiveBridge({ dataDir: ".", write: line => messages.push(JSON.parse(line)) });
  const send = (message: object) => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const answer = vi.fn();
  let orders = 0;
  const tell = vi.fn(() => ++orders);
  const stop = vi.fn();
  vi.mocked(openSession).mockResolvedValueOnce({
    id: "session", version: checked.claudeCode[0]!, tell, asked: file => asks[file]!, answer,
    stop, leave: vi.fn(),
  });
  const options = {
    model: "haiku", envVars: { CLAUDE_CONFIG_DIR: "/unused" }, permissionMode: "accept-edits",
    permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask",
  };
  send({ id: 1, method: "thread/start", params: { threadId: "one", cwd: "/work", options, instructionMode: "append" } });
  await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ id: 1, result: { providerThreadId: "session" } })));
  send({ id: 2, method: "turn/start", params: {
    threadId: "one", providerThreadId: "session", input: [{ type: "text", text: "go", mentions: [] }],
    clientRequestId: "creq_zzzzzzzzzb", options,
  } });
  const hear = (event: SessionMessage) => vi.mocked(openSession).mock.calls.at(-1)![2].onMessage(event);
  if (working) hear({ kind: "turn" });
  return {
    hear, send, answer, tell, stop, messages, options, bridge,
    prompts: () => messages.filter(m => m.method === "interaction/request"),
    deltas: (kind: string) => messages.flatMap(m => m.params?.deltas ?? []).filter(d => d.kind === kind),
  };
}

it("does not end a failed turn twice if the person stops before the reason arrives", async () => {
  const { hear, send, deltas } = await start();
  vi.useFakeTimers();
  hear({ kind: "end", reason: "error" });
  send({ id: 3, method: "thread/stop", params: { threadId: "one", providerThreadId: "session", intent: "interrupt", activeTurnId: "current" } });
  hear({ kind: "idle" });
  hear({ kind: "failure", about: { error: "failed" } });
  await vi.runAllTimersAsync();
  expect(deltas("turn.boundary")).toMatchObject([{ status: "failed" }]);
});

it.each([false, true])("keeps hidden calls separate even if the second id arrives late (%s)", async late => {
  const ask = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
  const { hear, send, prompts, answer, deltas } = await start({ second: ask("echo two"), first: ask("echo one") });
  vi.useFakeTimers();
  hear({ kind: "tool", tool: "Bash", id: "a" });
  if (late) hear({ kind: "ask", file: "second" });
  hear({ kind: "tool", tool: "Bash", id: "b" });
  if (!late) hear({ kind: "ask", file: "second" });
  hear({ kind: "ask", file: "first" });
  hear({ kind: "got", line: 2, file: "second" });
  hear({ kind: "got", line: 3, file: "first" });
  await vi.runAllTimersAsync();
  expect(prompts().map(m => m.params.payload.subject.command)).toEqual(["echo two", "echo one"]);
  send({ id: prompts()[1].id, result: { decision: "deny" } });
  send({ id: prompts()[0].id, result: { decision: "allow_once" } });
  await vi.runAllTimersAsync();
  expect(answer.mock.calls).toEqual([["first", expect.objectContaining({ behavior: "deny" })], ["second", { behavior: "allow" }]]);
  hear({ kind: "toolEnd", id: "a", text: "one", failed: false });
  hear({ kind: "toolEnd", id: "b", text: "two", failed: false });
  hear({ kind: "end", reason: "answer" });
  expect(deltas("item.close")).toMatchObject([
    { key: { providerItemId: "a" }, item: { type: "tool", tool: "Bash", result: "one" } },
    { key: { providerItemId: "b" }, item: { type: "tool", tool: "Bash", result: "two" } },
  ]);
});

it("links a single hidden command to its prompt once its id has arrived", async () => {
  const { hear, prompts, tell } = await start({ first: { tool_name: "Bash", tool_input: { command: "echo one" } } });
  vi.useFakeTimers();
  hear({ kind: "ask", file: "first" });
  expect(tell).toHaveBeenCalledWith({ kind: "sync", file: "first" });
  hear({ kind: "tool", tool: "Bash", id: "a" });
  hear({ kind: "got", line: 2, file: "first" });
  await vi.runAllTimersAsync();
  expect(prompts()[0].params.payload.subject).toMatchObject({ itemId: "a", command: "echo one" });
});

it("uses the id in a prompt even when the call arrives later", async () => {
  const { hear, prompts, deltas } = await start({
    second: { tool_name: "Bash", tool_input: { command: "echo two" }, tool_use_id: "b" },
    first: { tool_name: "Bash", tool_input: { command: "echo one" }, tool_use_id: "a" },
  });
  vi.useFakeTimers();
  hear({ kind: "tool", tool: "Bash", id: "a" });
  hear({ kind: "ask", file: "second" });
  hear({ kind: "tool", tool: "Bash", id: "b" });
  hear({ kind: "ask", file: "first" });
  await vi.runAllTimersAsync();
  expect(prompts().map(m => m.params.payload.subject)).toEqual(expect.arrayContaining([
    expect.objectContaining({ itemId: "a", command: "echo one" }),
    expect.objectContaining({ itemId: "b", command: "echo two" }),
  ]));
  hear({ kind: "toolEnd", id: "b", text: "two", failed: false });
  hear({ kind: "toolEnd", id: "a", text: "one", failed: false });
  expect(deltas("item.close")).toMatchObject([
    { item: { command: "echo two" }, aggregatedOutput: "two" },
    { item: { command: "echo one" }, aggregatedOutput: "one" },
  ]);
});

it("closes a failed turn once when the session exits before the explanation", async () => {
  const { hear, deltas } = await start();
  vi.useFakeTimers();
  hear({ kind: "end", reason: "error" });
  vi.mocked(openSession).mock.calls.at(-1)![2].onExit();
  await vi.runAllTimersAsync();
  expect(deltas("turn.boundary")).toMatchObject([{ status: "failed" }]);
});

it("keeps an early explanation for this turn only", async () => {
  const { hear, deltas } = await start();
  vi.useFakeTimers();
  hear({ kind: "failure", about: { error_details: "plan exhausted" } });
  hear({ kind: "end", reason: "error" });
  hear({ kind: "turn" });
  hear({ kind: "end", reason: "error" });
  await vi.runAllTimersAsync();
  expect(deltas("turn.boundary").map(d => d.error.message)).toEqual(["plan exhausted", "Claude could not answer"]);
});

it.each([true, false])("denies an abandoned prompt exactly once (waiting for call ids: %s)", async syncing => {
  const { hear, send, prompts, answer } = await start({
    first: { tool_name: "Bash", tool_input: { command: "echo one" }, tool_use_id: syncing ? undefined : "a" },
  });
  vi.useFakeTimers();
  hear({ kind: "ask", file: "first" });
  if (syncing) hear({ kind: "got", line: 2, file: "first" });
  hear({ kind: "end", reason: "answer" });
  for (const { id } of prompts()) send({ id, result: { decision: "allow_once" } });
  await vi.runAllTimersAsync();
  expect(answer.mock.calls).toEqual([["first", expect.objectContaining({ behavior: "deny" })]]);
  if (syncing) expect(prompts()).toHaveLength(0);
});

it("refuses changed restrictions even when the thread is still open", async () => {
  const { send, messages, options } = await start();
  send({ id: 3, method: "thread/resume", params: {
    threadId: "one", providerThreadId: "session", cwd: "/work", options, disallowedTools: ["Write"], instructionMode: "append",
  } });
  await vi.waitFor(() => expect(messages.find(m => m.id === 3)?.error?.message).toContain("Claude keeps the access"));
});

it("only starts one session for concurrent opens", async () => {
  const messages: any[] = [];
  const bridge = createLiveBridge({ dataDir: ".", write: line => messages.push(JSON.parse(line)) });
  const params = {
    threadId: "one", cwd: "/work", instructionMode: "append",
    options: { model: "haiku", envVars: { CLAUDE_CONFIG_DIR: "/unused" }, permissionMode: "accept-edits",
      permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask" },
  };
  vi.mocked(openSession).mockClear().mockResolvedValue({
    id: "session", version: checked.claudeCode[0]!, tell: vi.fn(), asked: vi.fn(), answer: vi.fn(), stop: vi.fn(), leave: vi.fn(),
  });
  for (const id of [1, 2]) bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method: "thread/start", params }));
  await vi.waitFor(() => expect(messages.filter(m => m.id)).toHaveLength(2));
  expect(openSession).toHaveBeenCalledTimes(1);
});

it("warns about uncertain delivery without reporting a refusal or resending", async () => {
  const { hear, deltas, tell } = await start();
  hear({ kind: "uncertain", line: 1 });
  expect(deltas("provider.warning")).toMatchObject([{ summary: expect.stringContaining("may not have arrived") }]);
  expect(tell).toHaveBeenCalledTimes(1);
  hear({ kind: "end", reason: "answer" });
  vi.mocked(openSession).mock.calls.at(-1)![2].onExit();
  expect(deltas("turn.boundary")).toMatchObject([{ status: "completed" }]);
});

it("reports a damaged line without closing the turn", async () => {
  const { hear, deltas } = await start();
  hear({ kind: "damaged" });
  expect(deltas("provider.warning")).toMatchObject([{ summary: expect.stringContaining("damaged") }]);
  expect(deltas("turn.boundary")).toHaveLength(0);
});

it.each(["exit", "uncertain"])("does not close a completed turn again on a late %s", async event => {
  const { hear, deltas } = await start();
  hear({ kind: "end", reason: "answer" });
  if (event === "exit") vi.mocked(openSession).mock.calls.at(-1)![2].onExit();
  else hear({ kind: "uncertain", line: 1 });
  expect(deltas("turn.boundary")).toMatchObject([{ status: "completed" }]);
});

it("denies a prompt that reached the bridge after its turn ended", async () => {
  const { hear, prompts, answer } = await start({ first: { tool_name: "Bash", tool_input: {}, tool_use_id: "a" } });
  hear({ kind: "end", reason: "answer" });
  hear({ kind: "ask", file: "first" });
  expect(prompts()).toHaveLength(0);
  expect(answer.mock.calls).toEqual([["first", expect.objectContaining({ behavior: "deny" })]]);
});

it.each(["idle", "uncertain"])("does not confirm Stop while a submitted message could still start a turn (%s)", async event => {
  const { send, hear, messages } = await start({}, false);
  vi.useFakeTimers();
  send({ id: 3, method: "thread/stop", params: { threadId: "one", providerThreadId: "session", intent: "interrupt", activeTurnId: "current" } });
  hear(event === "idle" ? { kind: "idle" } : { kind: "uncertain", line: 1 });
  await vi.runAllTimersAsync();
  expect(messages.find(m => m.id === 3)?.error?.message).toContain("did not stop");
});

it("stops a session if the bridge closes during its launch", async () => {
  const { send, bridge, options, messages } = await start();
  const stop = vi.fn();
  vi.mocked(openSession).mockResolvedValueOnce({
    id: "another", version: checked.claudeCode[0]!, tell: vi.fn(), asked: vi.fn(), answer: vi.fn(), stop, leave: vi.fn(),
  });
  send({ id: 3, method: "thread/start", params: { threadId: "two", cwd: "/work", options, instructionMode: "append" } });
  bridge.close();
  await vi.waitFor(() => expect(messages.some(m => m.id === 3)).toBe(true));
  expect(stop).toHaveBeenCalledOnce();
});

it.each([
  ["release", { method: "thread/stop", params: { intent: "release", activeTurnId: null } }],
  ["archive", { method: "thread/archive", params: {} }],
])("denies outstanding requests on %s and ignores a late approval", async (_, { method, params }) => {
  const { send, hear, prompts, answer } = await start({ first: { tool_name: "Bash", tool_input: {}, tool_use_id: "a" } });
  hear({ kind: "ask", file: "first" });
  send({ id: 3, method, params: { threadId: "one", providerThreadId: "session", ...params } });
  send({ id: prompts()[0].id, result: { decision: "allow_once" } });
  await new Promise(resolve => setImmediate(resolve));
  expect(answer.mock.calls).toEqual([["first", expect.objectContaining({ behavior: "deny" })]]);
});

it("reopens a thread whose session did not stop when it was archived", async () => {
  const { send, hear, messages, options, stop } = await start();
  hear({ kind: "end", reason: "answer" });
  stop.mockRejectedValueOnce(new Error("does not stop"));
  send({ id: 3, method: "thread/archive", params: { threadId: "one", providerThreadId: "session" } });
  await vi.waitFor(() => expect(messages.find(m => m.id === 3)?.error?.message).toBe("does not stop"));
  const tell = vi.fn(() => 1);
  vi.mocked(openSession).mockResolvedValueOnce({
    id: "session", version: checked.claudeCode[0]!, tell, asked: vi.fn(), answer: vi.fn(), stop: vi.fn(), leave: vi.fn(),
  });
  send({ id: 4, method: "turn/start", params: {
    threadId: "one", providerThreadId: "session", input: [{ type: "text", text: "again", mentions: [] }],
    clientRequestId: "creq_zzzzzzzzzc", options,
  } });
  await vi.waitFor(() => expect(messages.find(m => m.id === 4)).toMatchObject({ result: {} }));
  expect(vi.mocked(openSession).mock.calls.at(-1)![1]).toBe("session");
  expect(tell).toHaveBeenCalledWith(expect.objectContaining({ kind: "say", text: "again" }));
});

it("tells bb in both places that it takes an archive, or bb would not send it", async () => {
  const register = vi.fn();
  registerLiveClaude({ providers: { register } } as never);
  expect(register.mock.calls[0]![0].capabilities.supportsThreadArchive).toBe(true);
  const { send, messages } = await start();
  send({ id: 3, method: "initialize", params: { protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION, client: { name: "bb", version: "0" } } });
  await vi.waitFor(() => expect(messages.find(m => m.id === 3)).toMatchObject({ result: { capabilities: { threadArchive: true } } }));
});

it("asks about the input a hook of the person put in place of the original", async () => {
  const { hear, prompts } = await start({ first: { tool_name: "Bash", tool_input: { command: "echo changed" }, tool_use_id: "a" } });
  hear({ kind: "tool", tool: "Bash", id: "a" });
  hear({ kind: "tool", tool: "Bash", id: "a", input: { command: "echo original" } });
  hear({ kind: "ask", file: "first" });
  await vi.waitFor(() => expect(prompts()).toHaveLength(1));
  expect(prompts()[0].params.payload.subject).toMatchObject({ itemId: "a", command: "echo changed" });
});

it("closes a turn whose opening line was damaged", async () => {
  const { hear, deltas } = await start({}, false);
  hear({ kind: "damaged" });
  hear({ kind: "end", reason: "answer" });
  expect(deltas("turn.open")).toHaveLength(1);
  expect(deltas("turn.boundary")).toMatchObject([{ status: "completed" }]);
});

it.each([
  { kind: "uncertain", line: 1 },
  { kind: "refused", line: 1, why: "no" },
] as const)("keeps a newer message pending when an earlier one is $kind", async event => {
  const { hear, send, options, deltas } = await start();
  hear({ kind: "end", reason: "answer" });
  send({ id: 3, method: "turn/start", params: {
    threadId: "one", providerThreadId: "session", input: [{ type: "text", text: "next", mentions: [] }],
    clientRequestId: "creq_zzzzzzzzzc", options,
  } });
  await new Promise(resolve => setImmediate(resolve));
  hear(event);
  expect(deltas("turn.boundary")).toMatchObject([{ status: "completed" }]);
  expect(deltas("provider.warning")).toHaveLength(1);
});

it("does not take the late end of a lost turn for the end of a newer one", async () => {
  const { hear, send, options, deltas } = await start({}, false);
  hear({ kind: "damaged" });
  hear({ kind: "uncertain", line: 1 });
  send({ id: 3, method: "turn/start", params: {
    threadId: "one", providerThreadId: "session", input: [{ type: "text", text: "next", mentions: [] }],
    clientRequestId: "creq_zzzzzzzzzc", options,
  } });
  await new Promise(resolve => setImmediate(resolve));
  hear({ kind: "end", reason: "answer" });
  expect(deltas("turn.boundary")).toMatchObject([{ status: "failed" }]);
});
