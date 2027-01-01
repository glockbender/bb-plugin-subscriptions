import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { threadDeltaNotificationParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { createLiveBridge } from "../../src/live/bridge.js";
import { desktopClaude } from "../../src/program.js";
import { fakeAnthropic, type ApiRequest, type Reply } from "./fake-anthropic.js";

type Wire = { id?: string | number; method?: string; params?: any; result?: any; error?: { code: number; message: string } };
export type Delta = { kind: string; [key: string]: any };

export const FULL = { permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null };
export const ASK = { permissionMode: "accept-edits", permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask" };
export const DENY = { ...ASK, permissionEscalation: "deny" };

export async function until<T>(what: string, find: () => T | undefined | false | null, ms = process.env.CI ? 25_000 : 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false && found !== null) return found;
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const clientRequestId = (n: number) => `creq_${String(n).replace(/\d/g, (digit) => "abcdefghjk"[+digit]!).padStart(10, "z")}`;

/** A door the test opens, so that "while Claude works" needs no guessed pause. */
export function door() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
}

const found = (name: string) => (path.isAbsolute(name) ? name : execFileSync("/usr/bin/which", [name], { encoding: "utf8" }).trim());
/** The one that a live thread takes on this machine. */
export const program = found(process.env.BB_CLAUDE_CODE_EXECUTABLE || desktopClaude(homedir()) || "claude");

/** The real Claude Code in its own settings folder, answered by a stand-in for Anthropic. */
export async function liveWorld(answer: (request: ApiRequest) => Reply, { trusted = true, app = false, env = {} as Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bb-live-")));
  const at = (name: string) => path.join(root, name);
  for (const name of ["config", "work", "data", "bin", "home"]) mkdirSync(at(name));
  // A link that a test can take away, so that a dying bridge cannot stop its sessions.
  const use = (program: string) => { rmSync(at("bin/claude"), { force: true }); symlinkSync(program, at("bin/claude")); };
  use(program);
  writeFileSync(
    at("config/.claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      projects: trusted ? { [at("work")]: { hasTrustDialogAccepted: true } } : {},
    }),
  );
  const api = await fakeAnthropic(answer);
  const envVars: Record<string, string> = {
    PATH: `${at("bin")}:/usr/bin:/bin`,
    BB_CLAUDE_CODE_EXECUTABLE: at("bin/claude"),
    CLAUDE_CONFIG_DIR: at("config"),
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_AUTH_TOKEN: "fake",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // Then the test lays out the desktop app in a home folder of its own.
    ...(app && { HOME: at("home"), BB_CLAUDE_CODE_EXECUTABLE: "" }),
    ...env,
  };
  let messages: Wire[] = [];
  let taken = 0;
  let ids = 0;
  const broken: string[] = [];
  const start = () =>
    createLiveBridge({
      dataDir: at("data"),
      write: (line) => {
        const message = JSON.parse(line) as Wire;
        messages.push(message);
        if (message.method !== "thread/delta") return;
        const parsed = threadDeltaNotificationParamsSchema.safeParse(message.params);
        if (!parsed.success) broken.push(`${line}: ${parsed.error.message}`);
      },
    });
  let bridge = start();
  const options = (more: object = {}) => ({ model: "haiku", envVars, ...ASK, ...more });
  const sendLine = (line: string) => bridge.handleLine(line);
  const send = (message: object) => sendLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const request = async (method: string, params: object) => {
    const id = `t${++ids}`;
    send({ id, method, params });
    const reply = await until(`the answer to ${method}`, () => messages.find((message) => message.id === id && !message.method), 25_000);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  const session = (threadId: string, { disallowedTools, ...more }: { disallowedTools?: string[]; [option: string]: unknown } = {}) =>
    ({ threadId, cwd: at("work"), options: options(more), disallowedTools, instructionMode: "append" });
  const world = {
    root, api, at, request, send, sendLine, options,
    get messages() { return messages; },
    takeMessages: () => messages.slice(taken, (taken = messages.length)),
    deltas: (threadId = "one"): Delta[] =>
      messages.filter((m) => m.method === "thread/delta" && m.params.threadId === threadId).flatMap((m) => m.params.deltas),
    kinds: (kind: string, threadId = "one") => world.deltas(threadId).filter((delta) => delta.kind === kind),
    text: (threadId = "one") =>
      world.deltas(threadId).filter((d) => d.kind === "item.textDelta" && d.channel === "agentMessage").map((d) => d.text),
    boundary: (count = 1, threadId = "one") =>
      until(`the end of turn ${count}`, () => world.deltas(threadId).filter((d) => d.kind === "turn.boundary")[count - 1]),
    start: async (threadId = "one", more: Record<string, unknown> = {}) =>
      (await request("thread/start", session(threadId, more))).providerThreadId as string,
    resume: async (providerThreadId: string, threadId = "one", more: Record<string, unknown> = {}) =>
      (await request("thread/resume", { ...session(threadId, more), providerThreadId })).providerThreadId as string,
    say: (providerThreadId: string, text: string, { threadId = "one", ...more }: { threadId?: string; [key: string]: unknown } = {}) =>
      request("turn/start", {
        threadId, providerThreadId, input: [{ type: "text", text, mentions: [] }],
        clientRequestId: clientRequestId(++ids), options: options(more),
      }),
    steer: (providerThreadId: string, text: string, { threadId = "one", interrupt = false } = {}) =>
      request("turn/steer", {
        threadId, providerThreadId, expectedTurnId: "current", interrupt, input: [{ type: "text", text, mentions: [] }],
        clientRequestId: clientRequestId(++ids), options: options(),
      }),
    stop: (providerThreadId: string, intent: "interrupt" | "release" = "interrupt", threadId = "one") =>
      request("thread/stop", { threadId, providerThreadId, intent, activeTurnId: intent === "interrupt" ? "current" : null }),
    pid: async () => (JSON.parse(await world.claude("agents", "--json", "--all")) as { pid?: number }[]).map((agent) => agent.pid),
    /** The permission prompt that bb was asked to show. */
    prompt: (count = 1) => until(`permission prompt ${count}`, () => messages.filter((m) => m.method === "interaction/request")[count - 1]),
    /** bb quits and starts again: a new bridge over the same files. */
    restart: () => { bridge.close(); messages = []; taken = 0; bridge = start(); },
    /** Another Claude Code takes the place of this one, as an update does. */
    use,
    /** bb is killed: nobody stops the session. */
    crash: () => {
      rmSync(at("bin/claude"));
      world.restart();
      use(program);
      for (const id of readdirSync(at("data/threads"))) rmSync(at(`data/threads/${id}/left`), { force: true });
    },
    claude: (...args: string[]) =>
      new Promise<string>((resolve) =>
        execFile("claude", args, { env: { ...process.env, ...envVars }, cwd: at("work"), timeout: 20_000 }, (_e, out, err) => resolve(out + err))),
    dispose: async () => {
      bridge.close();
      await world.claude("daemon", "stop", "--any");
      api.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (broken.length > 0) throw new Error(`bb would refuse these events:\n${broken.join("\n")}`);
    },
  };
  return world;
}
