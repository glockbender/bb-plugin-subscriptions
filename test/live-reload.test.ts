import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi, type TestContext } from "vitest";
import source from "#session-plugin" with { type: "text" };
import ts from "typescript";

// Each order starts several small programs, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const script = ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });

function session({ onTestFinished }: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "bb-reload-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "threads", "one");
  mkdirSync(folder, { recursive: true });
  const out = path.join(folder, "out");
  const order = (value: object) => appendFileSync(path.join(folder, "in"), JSON.stringify(value) + "\n");
  const events = () => readFileSync(out, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const submit = vi.fn(async (_input: { text: string }): Promise<{ drop?: string }> => ({}));
  const abort = vi.fn();
  /** One for each module: passes it lines that come after its start. */
  const feeds: ((text: string) => void)[] = [];
  const send = vi.fn(({ text }: { text: string }) => appendFileSync(out, text));
  async function load() {
    const hooks: Record<string, Function> = {};
    const register = new Function("exports", script + "\nreturn exports.register;")({});
    register((name: string, hook: Function) => { hooks[name] = hook; });
    const run = ([program, ...args]: string[]) => execFileSync(program!, args, { encoding: "utf8" });
    const engine = {
      session: { version: () => ({ version: "test" }) },
      process: {
        hookEnv: () => ({ CLAUDE_PLUGIN_ROOT: path.join(root, "threads"), CLAUDE_CODE_SESSION_ID: "one", CLAUDE_PID: "1" }),
        run: (argv: string[]) => ({ stdout: run(argv) }),
        open: () => ({}), send,
        async *spawn({ argv }: { argv: string[] }) {
          yield { stream: "stdout", text: run(argv.filter(arg => arg !== "-F")) };
          for (;;) yield { stream: "stdout", text: await new Promise<string>(resolve => { feeds.push(resolve); }) };
        },
      },
      prompt: { submit }, turn: { abort },
    };
    const fire = (name: string, event: object) => hooks[name]!(engine, event, () => ({}));
    await fire("session.start", {});
    await new Promise(resolve => setImmediate(resolve));
    return fire;
  }
  return { load, order, events, submit, abort, send, out, feeds };
}

const say = (id: string) => ({ kind: "say", id, text: id, wait: false });

it("never resubmits an uncertain message or repeats a later completed Stop on reload", async context => {
  const { load, order, submit, events, abort } = session(context);
  const fire = await load();
  await fire("turn.start", { turnId: "actual" });
  submit.mockImplementationOnce(() => new Promise(() => {}));
  order(say("first"));
  order(say("second"));
  order({ kind: "stop" });
  order({ kind: "sync", file: "ask.one" });
  await load();
  order(say("next"));
  await load();
  await load();
  expect(submit.mock.calls.map(([input]) => input.text)).toEqual(["first", "second", "next"]);
  expect(events().filter(e => e.file === "ask.one")).toHaveLength(1);
  expect(events().filter(e => e.kind === "ready")[2]).toMatchObject({ through: 4 });
  expect(abort.mock.calls).toEqual([[{ turnId: "actual" }]]);
});

it("does not turn a failed receipt write into a refusal", async context => {
  const { load, order, submit, send, out, events } = session(context);
  send.mockImplementation(({ text }) => {
    if (JSON.parse(text).kind === "taken") throw new Error("pipe closed");
    appendFileSync(out, text);
  });
  order(say("first"));
  await load();
  await load();
  expect(events().filter(e => ["uncertain", "refused"].includes(e.kind))).toEqual([{ kind: "uncertain", line: 1 }]);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("stops the actual turn after reload and still recognises a lost end", async context => {
  const { load, order, abort, events } = session(context);
  const fire = await load();
  await fire("turn.start", { turnId: "actual" });
  order({ kind: "stop" });
  const reloaded = await load();
  expect(abort.mock.calls).toEqual([[{ turnId: "actual" }]]);
  expect(events().some(e => e.kind === "idle")).toBe(false);
  await reloaded("turn.complete", { turnId: "actual", reason: "aborted" });
  order({ kind: "stop" });
  await load();
  expect(events().filter(e => e.kind === "idle")).toHaveLength(1);
  expect(abort).toHaveBeenCalledTimes(1);
});

it("reports idle when the turn it remembers is already over", async context => {
  const { load, order, abort, events } = session(context);
  const fire = await load();
  await fire("turn.start", { turnId: "over" });
  abort.mockRejectedValue(new Error("$.turn.abort: no turn is running (asked for over)"));
  order({ kind: "stop" });
  await load();
  await vi.waitFor(() => expect(events().filter(e => e.kind === "idle")).toHaveLength(1));
});

it("leaves the orders to the newest module", async context => {
  const { load, abort, events, feeds } = session(context);
  await load();
  const fire = await load();
  await fire("turn.start", { turnId: "actual" });
  const [earlier, newest] = feeds;
  for (const feed of [earlier!, newest!]) {
    feed('{"kind":"stop"}\n');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  expect(abort.mock.calls).toEqual([[{ turnId: "actual" }]]);
  expect(events().some(e => e.kind === "idle")).toBe(false);
});

it.each(['{"kind":"turn","id":"ne', '{"kind":"end","rea', '{"kind":"turn","id":"a\\q"}'])("looks for the last whole turn line after %s", async torn => {
  const context = { onTestFinished } as TestContext;
  const { load, order, abort, out } = session(context);
  const fire = await load();
  await fire("turn.start", { turnId: "actual" });
  appendFileSync(out, torn);
  order({ kind: "stop" });
  await load();
  expect(abort.mock.calls).toEqual([[{ turnId: "actual" }]]);
});

it("leaves a stop unconfirmed when Claude Code refuses it for another reason", async context => {
  const { load, order, abort, events } = session(context);
  const fire = await load();
  await fire("turn.start", { turnId: "actual" });
  abort.mockRejectedValue(new Error("not allowed"));
  order({ kind: "stop" });
  // An unhandled rejection would fail the run.
  await load();
  expect(abort).toHaveBeenCalledTimes(1);
  expect(events().some(e => e.kind === "idle")).toBe(false);
});

it("does not replay orders when upgrading a session with old receipts", async context => {
  const { load, order, submit, out } = session(context);
  order(say("first"));
  order({ kind: "stop" });
  writeFileSync(out, '{"kind":"got","line":2}\n');
  await load();
  expect(submit).not.toHaveBeenCalled();
});

it("keeps the reload notice separate from a torn receipt", async context => {
  const { load, order, out, submit } = session(context);
  submit.mockImplementationOnce(() => new Promise(() => {}));
  order(say("first"));
  await load();
  appendFileSync(out, '{"kind":"taken"');
  await load();
  expect(readFileSync(out, "utf8").split("\n").filter(line => line.startsWith('{"kind":"ready"'))).toHaveLength(2);
  expect(submit).toHaveBeenCalledTimes(1);
});
