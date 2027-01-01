import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { State } from "../src/contract.js";
import { NO_SIGN_IN, setup } from "../src/plugin.js";
import type { Quota } from "../src/quota.js";

const FILE = `
[subscription first]
client = claude
profile = ~/.claude-a
deny = ~/work
quota_threshold = 10
quota_stop = 5

[subscription second]
client = claude
profile = ~/.claude-b
quota_stop = 5
quota_threshold = 10

[subscription third]
client = codex
profile = ~/.codex-a
`;

/** Plain folders: the rules for repositories have their own test, and git is slow. */
function makeHome() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "subscriptions-")));
  const at = (relative: string) => path.join(root, relative);
  for (const folder of ["code/own", "work/app", ".claude-a", ".claude-b", ".codex-a", ".codex-b"]) {
    mkdirSync(at(folder), { recursive: true });
  }
  return { root, at, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

let world: ReturnType<typeof makeHome>;
let host: ReturnType<typeof createFakePluginHost>;
let quota: Record<string, Quota | null>;
let place: string;
let threads: Map<string, ReturnType<typeof makeThreadResponse>>;
let ran: Set<string>;
let cleared: Set<string>;
let tasks: unknown[];

const SESSION = "6ab549f3-9396-463b-903a-dc01c77cba5b";

beforeEach(() => {
  world = makeHome();
  quota = {};
  place = world.at("code/own");
  threads = new Map();
  ran = new Set();
  cleared = new Set();
  tasks = [];
  writeSettings(FILE);
  host = createFakePluginHost({
    pluginId: "subscriptions",
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) as never },
      threads: {
        get: async ({ threadId }: { threadId: string }) => threads.get(threadId)! as never,
        events: {
          list: async ({ threadId, types, order }: {
            threadId: string; types?: readonly string[]; order?: string;
          }) => {
            const identity = (seq: number, providerThreadId: string) =>
              ({ seq, type: "thread/identity", data: { providerThreadId } });
            const all = [
              ...(ran.has(threadId) ? [identity(1, "older"), identity(5, SESSION)] : []),
              ...(cleared.has(threadId)
                ? [{
                    seq: 7, type: "system/operation",
                    data: { operation: "context_clear", status: "completed" },
                  }]
                : []),
            ].filter(({ type }) => types?.includes(type));
            return (order === "desc" ? all.reverse() : all) as never;
          },
        },
        experimental_backgroundTasks: { list: async () => ({ backgroundTasks: tasks }) as never },
      },
      environments: { get: async () => ({ path: place, additionalPaths: [] }) as never },
      projects: {
        list: async () =>
          [{ id: "p", sources: [{ type: "local_path", hostId: "here", path: place }] }] as never,
      },
    },
  });
  setup(host.bb, {
    environ: {},
    home: world.root,
    applications: world.at("Applications"),
    readQuota: async (name) => (quota[name] ? [quota[name]] : []),
  });
});
afterEach(async () => {
  await host.harness.lifecycle.dispose();
  world.dispose();
});

function writeSettings(text: string) {
  mkdirSync(world.at(".config/mothership"), { recursive: true });
  writeFileSync(world.at(".config/mothership/subscriptions.ini"), text);
}

type ThreadFields = Parameters<typeof makeThreadResponse>[0];
function thread(id: string, fields: ThreadFields = {}) {
  const made = makeThreadResponse({
    id, projectId: "p", providerId: "claude-code", environmentId: null,
    parentThreadId: null, sourceThreadId: null, ...fields,
  });
  threads.set(id, made);
  return made;
}

const rpc = <T,>(method: string, input: unknown) =>
  host.harness.behavior.callRpc(method, input) as Promise<T>;
const choose = (name: string, threadId: string | null = null, providerId = "claude-code") =>
  rpc("choose", { threadId, projectId: "p", providerId, name });
const state = (threadId: string | null = null, details = true) =>
  rpc<State>("state", { threadId, projectId: "p", providerId: "claude-code", details });

async function dispatch(id: string) {
  const own = threads.get(id)!;
  const context = makeMessageDispatchHookContext({ thread: own });
  return host.harness.inspection.registrations.hooks["message.dispatch"]!({
    ...context,
    project: { ...context.project, id: "p" },
  });
}
const environment = async (id: string | null, hostId = "here", providerId = "claude-code") =>
  Object.fromEntries(
    (
      await host.harness.behavior.resolveProviderEnv(providerId, {
        threadId: id, projectId: "p", hostId,
      })
    ).map(({ name, value }) => [name, value]),
  );

/** bb 0.52 ignores an error here, so a refusal has to be an answer. */
async function expectRefused(id: string, reason: RegExp, hostId = "here") {
  expect(await environment(id, hostId)).toMatchObject({
    CLAUDE_CONFIG_DIR: NO_SIGN_IN, ANTHROPIC_API_KEY: "",
  });
  expect(await host.bb.storage.kv.get(`refusal:${id}`)).toMatch(reason);
}

describe("choosing", () => {
  it("starts nothing until a subscription is chosen", async () => {
    thread("t");
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /No claude subscription is chosen/ });
    await expectRefused("t", /No claude subscription is chosen/);
  });

  it("runs a new thread on the project's choice and blanks API keys", async () => {
    thread("t");
    await choose("second");
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    expect(await environment("t")).toEqual({
      CLAUDE_CONFIG_DIR: world.at(".claude-b"),
      ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
    });
  });

  it("keeps the choices of the two clients apart", async () => {
    thread("t", { providerId: "codex" });
    await choose("second");
    expect(await dispatch("t")).toMatchObject({ action: "reject" });
    await choose("third", null, "codex");
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    expect(await environment("t", "here", "codex")).toEqual({
      CODEX_HOME: world.at(".codex-a"), CODEX_API_KEY: "",
    });
  });

  it("holds a thread on its subscription after the first turn", async () => {
    thread("t");
    await choose("first");
    await dispatch("t");
    await choose("second", "t");
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
    await expect(choose("first", "t")).rejects.toThrow(/already has history/);
    await choose("first");
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
    expect(await state("t")).toMatchObject({ chosen: "second", locked: true });
  });

  it("gives a child and a fork the subscription of the thread they come from", async () => {
    thread("t");
    await choose("second");
    await environment("t");
    await choose("first");
    thread("child", { parentThreadId: "t" });
    thread("fork", { sourceThreadId: "t" });
    expect(await environment("child")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
    expect(await state("fork")).toMatchObject({ chosen: "second", locked: true });
    expect(await environment("fork")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
  });

  it("keeps a fork with its history when the source is deleted first", async () => {
    const source = thread("t");
    await choose("second");
    await environment("t");
    await choose("first");
    await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: source } as never);
    thread("fork", { sourceThreadId: "t" });
    expect(await environment("fork")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
  });

  it("asks where the history is when a thread, or the source of a fork, ran without the plugin", async () => {
    await choose("second");
    thread("old");
    ran.add("old");
    thread("fork", { sourceThreadId: "old" });
    for (const id of ["fork", "old"]) {
      expect(await dispatch(id)).toMatchObject({ action: "reject", message: /holds its history/ });
      await expectRefused(id, /holds its history/);
      expect(await state(id)).toMatchObject({ chosen: null });
      await choose("first", id);
      expect((await state(id)).refusal).toBeNull();
      expect(await environment(id)).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
    }
  });

  it("uses the default folder when the subscription names none", async () => {
    mkdirSync(world.at(".claude"));
    writeSettings("[subscription plain]\nclient = claude\n");
    thread("t");
    await choose("plain");
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: "" });
  });

  it("answers questions about the client itself on the first subscription that is there", async () => {
    expect(await environment(null)).toEqual({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
    rmSync(world.at(".claude-a"), { recursive: true });
    expect(await environment(null)).toEqual({ CLAUDE_CONFIG_DIR: world.at(".claude-b") });
    expect(await environment(null, "elsewhere")).toEqual({});
    writeSettings("broken");
    expect(await environment(null)).toEqual({});
  });

  it("runs the program of the desktop app", async () => {
    const put = (file: string) => {
      mkdirSync(path.dirname(world.at(file)), { recursive: true });
      writeFileSync(world.at(file), "", { mode: 0o755 });
      return world.at(file);
    };
    const folder = "Library/Application Support/Claude/claude-code/2.1.358/0a1b";
    put(`${folder}/.verified`);
    const claude = put(`${folder}/claude.app/Contents/MacOS/claude`);
    const codex = put("Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
    expect(await environment(null)).toMatchObject({ BB_CLAUDE_CODE_EXECUTABLE: claude });
    expect(await environment(null, "here", "codex")).toMatchObject({
      BB_CODEX_BRIDGE_APP_SERVER_COMMAND: codex, BB_CODEX_BRIDGE_APP_SERVER_ARGS: '["app-server"]',
    });
    expect(await environment(null, "elsewhere")).toEqual({});
  });

  it("leaves other providers alone", async () => {
    thread("t", { providerId: "pi" });
    expect(await dispatch("t")).toEqual({ action: "proceed" });
  });
});

describe("a live Claude session", () => {
  const live = { providerId: "claude-live" };

  it("starts nothing until a subscription is chosen", async () => {
    thread("t", live);
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /No claude subscription is chosen/ });
    expect(await environment("t", "here", "claude-live")).toMatchObject({ CLAUDE_CONFIG_DIR: NO_SIGN_IN });
  });

  it("runs on the project's choice for Claude", async () => {
    thread("t", live);
    await choose("second");
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    expect(await environment("t", "here", "claude-live")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-b"), ANTHROPIC_API_KEY: "" });
  });

  it("stays on its subscription", async () => {
    thread("t", live);
    await choose("second");
    await environment("t", "here", "claude-live");
    expect(await rpc<State>("state", { threadId: "t", projectId: "p", ...live, details: true })).toMatchObject({ locked: true, movable: false });
    await expect(choose("first", "t", "claude-live")).rejects.toThrow("Start a new thread");
    await expect(rpc("move", { threadId: "t", name: "first" })).rejects.toThrow("cannot move");
  });
});

describe("things that happen at the same time", () => {
  /** Stops the next check in the middle, where it waits for bb. */
  function pauseCheck() {
    let resume = () => {};
    let reached = () => {};
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    host.harness.sdk.stub("system.config", () => {
      host.harness.sdk.stub("system.config", async () => ({ primaryHostId: "here" }) as never);
      return new Promise((resolve) => {
        resume = () => resolve({ primaryHostId: "here" });
        reached();
      }) as never;
    });
    return { waiting, resume: () => resume() };
  }
  beforeEach(async () => {
    thread("t");
    await choose("second");
    await dispatch("t");
  });

  it("keeps the thread on its subscription when a second message is checked during the first turn", async () => {
    const pause = pauseCheck();
    const second = dispatch("t");
    await pause.waiting;
    await environment("t");
    pause.resume();
    await second;
    await expect(choose("first", "t")).rejects.toThrow(/already has history/);
  });

  it("takes an answer given while the message is checked again", async () => {
    quota.first = { left: 1, resetsAt: null };
    await choose("first", "t");
    await dispatch("t");
    const pause = pauseCheck();
    const message = dispatch("t");
    await pause.waiting;
    await rpc("ignoreWarning", { threadId: "t" });
    pause.resume();
    expect(await message).toEqual({ action: "proceed" });
  });

  it("does not send on one subscription what was checked for another", async () => {
    const pause = pauseCheck();
    const message = dispatch("t");
    await pause.waiting;
    await choose("first", "t");
    pause.resume();
    expect(await message).toMatchObject({ action: "reject", message: /changed during the check/ });
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
  });
});

it("refuses a turn whose folder is unknown when the subscription has folder rules", async () => {
  thread("t");
  host.harness.sdk.stub("projects.list", async () => [] as never);
  await choose("first");
  await expectRefused("t", /folder is not known/);
});

describe("folder rules", () => {
  beforeEach(async () => {
    place = world.at("work/app");
    thread("t");
    await choose("first");
  });

  it("refuses by default, in both checks", async () => {
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /kept away from/ });
    await expectRefused("t", /kept away from/);
    expect((await state()).subscriptions).toMatchObject([
      { name: "first", selectable: false }, { name: "second", selectable: true },
    ]);
  });

  it("warns when soft, and remembers the answer for this thread only", async () => {
    await host.harness.behavior.setSettings({ folderLimit: "soft" });
    expect(await dispatch("t")).toMatchObject({ action: "wait", reason: /kept away from/ });
    expect((await state("t")).warning).toHaveLength(1);
    const before = host.harness.inspection.recheckCount;
    await rpc("ignoreWarning", { threadId: "t" });
    expect(host.harness.inspection.recheckCount).toBe(before + 1);
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    await environment("t");
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    thread("other");
    expect(await dispatch("other")).toMatchObject({ action: "wait" });
    thread("child", { parentThreadId: "t" });
    expect(await dispatch("child")).toMatchObject({ action: "wait" });
  });

  it("goes back to refusing when the limit becomes hard", async () => {
    await host.harness.behavior.setSettings({ folderLimit: "soft" });
    await dispatch("t");
    await rpc("ignoreWarning", { threadId: "t" });
    await host.harness.behavior.setSettings({ folderLimit: "hard" });
    expect(await dispatch("t")).toMatchObject({ action: "reject" });
    await expectRefused("t", /kept away from/);
  });

  it("drops a warning nobody may answer any more", async () => {
    await host.harness.behavior.setSettings({ folderLimit: "soft" });
    await dispatch("t");
    await host.harness.behavior.setSettings({ folderLimit: "hard" });
    await expectRefused("t", /kept away from/);
    expect((await state("t")).warning).toEqual([]);
  });

  it("judges the folders of the thread's own environment", async () => {
    place = world.at("code/own");
    host.harness.sdk.stub("environments.get", async () =>
      ({ path: world.at("code/own"), additionalPaths: [{ path: world.at("work/app") }] }) as never,
    );
    thread("t", { environmentId: "e" });
    await expectRefused("t", /kept away from .*work\/app/);
  });

  it("does not take a repeated refused turn as an answer", async () => {
    await host.harness.behavior.setSettings({ folderLimit: "soft" });
    await expectRefused("t", /kept away from/);
    await expectRefused("t", /kept away from/);
    expect(await state("t")).toMatchObject({ refused: true, warning: [expect.any(String)] });
    await rpc("ignoreWarning", { threadId: "t" });
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
  });

  it("takes Send now on a held message as an answer", async () => {
    await host.harness.behavior.setSettings({ folderLimit: "soft" });
    await dispatch("t");
    expect(await state("t")).toMatchObject({ refused: false, warning: [expect.any(String)] });
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
    expect((await state("t")).refusal).toBeNull();
    expect(await dispatch("t")).toEqual({ action: "proceed" });
  });
});

describe("quota", () => {
  beforeEach(async () => {
    thread("t");
    await choose("second");
  });

  it("warns below quota_stop by default, not at it", async () => {
    quota.second = { left: 5, resetsAt: null };
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    quota.first = { left: 4, resetsAt: null };
    await choose("first", "t");
    expect(await dispatch("t")).toMatchObject({ action: "wait", reason: /4% of its quota left/ });
  });

  it("refuses when hard", async () => {
    quota.second = { left: 1, resetsAt: null };
    await host.harness.behavior.setSettings({ quotaLimit: "hard" });
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /1% of its quota/ });
  });

  it("asks a child thread nothing that its parent already answered", async () => {
    quota.second = { left: 1, resetsAt: null };
    await dispatch("t");
    await rpc("ignoreWarning", { threadId: "t" });
    thread("child", { parentThreadId: "t" });
    expect(await dispatch("child")).toEqual({ action: "proceed" });
  });

  it("does not hold a thread because the quota is unknown", async () => {
    expect(await dispatch("t")).toEqual({ action: "proceed" });
  });
});

describe("what cannot be trusted stops the thread, also with soft limits", () => {
  beforeEach(async () => {
    thread("t");
    await choose("second");
    await host.harness.behavior.setSettings({ folderLimit: "soft", quotaLimit: "soft" });
  });
  const stops = (reason: RegExp, hostId?: string) => expectRefused("t", reason, hostId);

  it.each([
    ["a broken file", FILE + "\nnonsense", /cannot be used/],
    ["a subscription that is gone", FILE.replace("[subscription second]", "[subscription renamed]"), /No claude subscription is chosen/],
    ["a profile folder that is gone", FILE.replace("~/.claude-b", "~/.claude-gone"), /does not exist/],
  ])("%s", async (_name, text, reason) => {
    writeSettings(text);
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: reason });
    await stops(reason);
  });

  it("a profile that moved after the thread began", async () => {
    await environment("t");
    writeSettings(FILE.replace("~/.claude-b", "~/.codex-b"));
    await stops(/profile folder of second changed/);
  });

  it("another machine", async () => {
    await stops(/runs on another one/, "elsewhere");
  });

  it("a check that takes too long, and it leaves no trace when it ends later", async () => {
    let release = () => {};
    host.harness.sdk.stub("system.config", () =>
      new Promise((resolve) => {
        release = () => resolve({ primaryHostId: "here" });
      }) as never,
    );
    const started = Date.now();
    await stops(/took too long/);
    expect(Date.now() - started).toBeLessThan(4_800);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await host.bb.storage.kv.get("thread:t")).toBeUndefined();
  });

  it("an error in the plugin itself", async () => {
    host.harness.sdk.stub("system.config", async () => {
      throw new Error("boom");
    });
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /plugin failed/ });
    await stops(/plugin failed/);
  });
});

describe("moving a thread that has history", () => {
  const history = (profile: string) => world.at(`${profile}/projects/-code-own/${SESSION}.jsonl`);
  const move = (name: string, threadId = "t") => rpc("move", { threadId, name });
  const finish = (id: string) =>
    host.harness.behavior.emitThreadEvent("thread.idle", { thread: threads.get(id)! } as never);

  beforeEach(async () => {
    thread("t", { status: "idle" });
    await choose("first");
    await environment("t");
    await finish("t");
    ran.add("t");
    mkdirSync(path.dirname(history(".claude-a")), { recursive: true });
    writeFileSync(history(".claude-a"), "one\n");
  });

  it("continues from a copy, and lets Claude Code open it, for the thread and its forks", async () => {
    expect(await environment("t")).not.toHaveProperty("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG");
    await finish("t");
    expect(await state("t")).toMatchObject({ chosen: "first", movable: true });
    await move("second");
    expect(readFileSync(history(".claude-b"), "utf8")).toBe("one\n");
    expect(existsSync(history(".claude-a"))).toBe(true);
    expect(await state("t")).toMatchObject({ chosen: "second", locked: true });
    thread("fork", { sourceThreadId: "t" });
    expect(await state("fork")).toMatchObject({ locked: true, movable: false });
    thread("child", { parentThreadId: "t" });
    for (const id of ["t", "fork"]) {
      expect(await environment(id)).toMatchObject({
        CLAUDE_CONFIG_DIR: world.at(".claude-b"), CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1",
      });
    }
    expect(await environment("child")).not.toHaveProperty("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG");
  });

  it("does not carry an answered warning over to the new subscription", async () => {
    quota.first = quota.second = { left: 3, resetsAt: null };
    await dispatch("t");
    await rpc("ignoreWarning", { threadId: "t" });
    expect(await dispatch("t")).toEqual({ action: "proceed" });
    await move("second");
    expect(await dispatch("t")).toMatchObject({ action: "wait" });
  });

  it.each([
    ["the thread works", () => void thread("t", { status: "active" }), /Move it when it is idle/],
    ["background tasks run", () => void tasks.push({}), /background tasks/],
    ["the history is gone", () => rmSync(history(".claude-a")), /history of this thread is not in/],
    ["it never ran", () => void ran.clear(), /no history of its own/],
  ])("stays where it was when %s", async (_name, arrange, reason) => {
    arrange();
    await expect(move("second")).rejects.toThrow(reason);
    expect(existsSync(history(".claude-b"))).toBe(false);
    expect(await state("t")).toMatchObject({ chosen: "first", locked: true });
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
  });

  it("waits for a turn that was admitted but that bb does not show as active yet", async () => {
    await environment("t");
    await expect(move("second")).rejects.toThrow(/Move it when it is idle/);
    await finish("t");
    await move("second");
  });

  it("stays where it was when a turn begins during the copy", async () => {
    let asked = 0;
    host.harness.sdk.stub("threads.get", async () => {
      asked += 1;
      return { ...threads.get("t")!, status: asked < 3 ? "idle" : "active" } as never;
    });
    await expect(move("second")).rejects.toThrow(/Move it when it is idle/);
    expect(asked).toBe(3);
    expect(await state("t")).toMatchObject({ chosen: "first" });
  });

  it("lets a cleared thread choose again, and sends nothing of what was cleared", async () => {
    await move("second");
    cleared.add("t");
    expect(await state("t")).toMatchObject({ chosen: "second", locked: false, movable: false });
    expect(await environment("t")).not.toHaveProperty("CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG");
    await finish("t");
    rmSync(history(".claude-a"));
    await expect(move("first")).rejects.toThrow(/Just choose/);
    await choose("first", "t");
    expect(existsSync(history(".claude-a"))).toBe(false);
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
  });

  it("holds to the hard limits of the new subscription", async () => {
    thread("b", { status: "idle" });
    await choose("second", "b");
    place = world.at("work/app");
    await environment("b");
    await finish("b");
    ran.add("b");
    await expect(move("first", "b")).rejects.toThrow(/kept away from/);
    expect(await state("b")).toMatchObject({ chosen: "second" });
  });

  it("applies rules written to the file later, to the next move and to a moved thread", async () => {
    await move("second");
    writeSettings(FILE.replace("profile = ~/.claude-b", "profile = ~/.claude-b\ndeny = ~/code"));
    expect(await dispatch("t")).toMatchObject({ action: "reject", message: /kept away from/ });
    await expectRefused("t", /kept away from/);
    await move("first");
    await expect(move("second")).rejects.toThrow(/kept away from/);
    expect(await environment("t")).toMatchObject({ CLAUDE_CONFIG_DIR: world.at(".claude-a") });
  });

  it("refuses a thread without history, the same subscription, and Codex", async () => {
    await expect(move("first")).rejects.toThrow(/already runs on first/);
    await expect(move("third")).rejects.toThrow(/no subscription third/);
    thread("new", { status: "idle" });
    await expect(move("second", "new")).rejects.toThrow(/Just choose/);
    thread("x", { providerId: "codex", status: "idle" });
    await expect(move("second", "x")).rejects.toThrow(/Only a Claude thread/);
  });
});
