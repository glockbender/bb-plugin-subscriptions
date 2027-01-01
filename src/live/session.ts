import { execFile, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { experimental_buildProviderCliEnv as cliEnv } from "@get-bb/plugin-sdk/provider-bridge";
import hooks from "../../claude-plugin/hooks/hooks.json" with { type: "json" };
import manifest from "../../claude-plugin/.claude-plugin/plugin.json" with { type: "json" };
import source from "#session-plugin" with { type: "text" };

/** What the plugin inside the session says. */
export type SessionMessage =
  | { kind: "ready"; pid: number }
  | { kind: "got" }
  | { kind: "taken"; id: string }
  | { kind: "turn" }
  | { kind: "text"; item: string; text: string }
  /** Without `input` when the call is not allowed yet: an `ask` or a refusal follows. */
  | { kind: "tool"; id: string; tool: string; input?: Record<string, unknown> }
  | { kind: "toolEnd"; id: string; failed: boolean; text: string }
  /** What one request cost, as the API counts it. */
  | { kind: "usage"; usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } }
  /** Comes from Claude Code's StopFailure hook, before or after the `end` it explains. */
  | { kind: "failure"; about: { error?: string; error_details?: string; last_assistant_message?: string } }
  /** A helper (subagent) began or ended a turn of its own. */
  | { kind: "helper"; id: string; about: string }
  | { kind: "helperEnd"; id: string; reason: string }
  | { kind: "ask"; file: string }
  | { kind: "end"; reason: "answer" | "aborted" | "refusal" | "error"; text?: string };

/** A permission prompt of Claude Code, as its PermissionRequest hook receives it. */
export type Ask = { tool_name: string; tool_input: Record<string, unknown> };

/** What bb says to it. */
export type SessionOrder =
  | { kind: "say"; id: string; text: string; wait: boolean; model?: string; effort?: string }
  | { kind: "stop" }
  | { kind: "stopHelper"; id: string; about: string }
  | { kind: "ping" };

export type SessionPlace = { dataDir: string; cwd: string; full: boolean; model?: string; effort?: string; instructions?: string; envVars?: Record<string, string> };

export type LiveSession = {
  id: string;
  /** Whether Claude was in the middle of a turn when bb came back to the session. */
  working: boolean;
  tell(order: SessionOrder): void;
  asked(file: string): Ask;
  answer(file: string, decision: { behavior: "allow"; updatedInput?: object } | { behavior: "deny"; message: string }): void;
  /** Ends the process; the conversation stays and can be continued. */
  stop(): Promise<void>;
  /** The same for a bridge that is about to exit and cannot wait. */
  leave(): void;
};

/** What a Claude session sets for the programs it starts. Passed on, it would make this session look like a part of that one. */
const INHERITED = [
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SSE_PORT", "CLAUDE_PID",
];

const START_MS = 20_000;
const POLL_MS = 30;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(found: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(POLL_MS)) if (found()) return true;
  return found();
}

/** Writes the plugin that Claude Code loads. Running sessions watch these files, so equal text is left alone. */
function installPlugin(dataDir: string): string {
  const root = path.join(dataDir, "claude-plugin");
  const files = {
    ".claude-plugin/plugin.json": JSON.stringify(manifest),
    "hooks/hooks.json": JSON.stringify(hooks),
    "hooks/register.ts": source,
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    if (existsSync(file) && readFileSync(file, "utf8") === text) continue;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

const claude = (args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    execFile("claude", args, { cwd, env, timeout: START_MS }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || stdout || error.message).trim())) : resolve(stdout)));

const parse = (text: string): SessionMessage[] => text.split("\n").slice(0, -1).map((line) => JSON.parse(line));

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Starts a session, or returns to `resume`: to the living process if there is one, else from its saved history. */
export async function openSession(
  place: SessionPlace,
  resume: string | undefined,
  events: { onMessage(message: SessionMessage): void; onExit(): void },
): Promise<LiveSession> {
  const plugin = installPlugin(place.dataDir);
  const env = { ...cliEnv(place.envVars) };
  for (const name of INHERITED) delete env[name];
  const threads = path.join(place.dataDir, "threads");
  mkdirSync(threads, { recursive: true, mode: 0o700 });
  const at = (id: string, name: string) => path.join(threads, id, name);
  const heard = (id: string) => (existsSync(at(id, "out")) ? parse(readFileSync(at(id, "out"), "utf8")) : []);
  const pidOf = (id: string) => heard(id).flatMap((message) => (message.kind === "ready" ? [message.pid] : [])).at(-1);

  let id = resume;
  let offset = 0;
  if (id === undefined || !(await answers(id))) {
    if (id !== undefined) {
      await end(id);
      for (const name of ["in", "out", "left"]) rmSync(at(id, name), { force: true });
    }
    const said = await claude(
      id === undefined
        ? ["--bg", "--plugin-dir", plugin, ...(place.model ? ["--model", place.model] : []),
          ...(place.effort ? ["--effort", place.effort] : []), ...(place.instructions ? ["--append-system-prompt", place.instructions] : []), "--permission-mode", place.full ? "bypassPermissions" : "acceptEdits"]
        : ["--bg", "--resume", id],
      place.cwd,
      env,
    );
    const short = /backgrounded\W+([0-9a-f]{8})\b/.exec(said)?.[1];
    if (short === undefined) throw new Error(`Claude Code did not say which session it started: ${said.trim()}`);
    if (id !== undefined && !id.startsWith(short)) {
      await claude(["stop", short], place.cwd, env).catch(() => {});
      throw new Error("Claude Code opened a copy instead of the thread's session");
    }
    const connected = await until(() => {
      id = readdirSync(threads).find((name) => name.startsWith(short));
      return id !== undefined && pidOf(id) !== undefined;
    }, START_MS);
    if (!connected) {
      await claude(["stop", short], place.cwd, env).catch(() => {});
      throw new Error("Claude Code started, but its session did not connect to bb");
    }
  } else {
    offset = Buffer.byteLength(readFileSync(at(id, "out")));
  }
  return attach(id!);

  /** A process may keep the number of a dead one, so the session itself has to answer. */
  async function answers(id: string): Promise<boolean> {
    if (existsSync(at(id, "left")) || !alive(pidOf(id))) return false;
    const got = () => heard(id).filter((message) => message.kind === "got").length;
    const before = got();
    appendFileSync(at(id, "in"), `${JSON.stringify({ kind: "ping" } satisfies SessionOrder)}\n`);
    return until(() => got() > before, 3_000);
  }

  async function end(id: string): Promise<void> {
    // Also when the process is dead: Claude Code restarts a session that was not stopped, and `--resume` then makes a copy.
    await claude(["stop", id.slice(0, 8)], place.cwd, env).catch(() => {});
    if (!(await until(() => !alive(pidOf(id)), 10_000))) throw new Error("The earlier Claude Code session does not stop");
  }

  function attach(id: string): LiveSession {
    const pid = pidOf(id)!;
    const out = openSync(at(id, "out"), "r");
    const decoder = new StringDecoder("utf8");
    let rest = "";
    const read = () => {
      const size = fstatSync(out).size;
      if (size > offset) {
        const bytes = Buffer.alloc(size - offset);
        offset += readSync(out, bytes, 0, bytes.length, offset);
        const lines = (rest + decoder.write(bytes)).split("\n");
        rest = lines.pop()!;
        for (const line of lines) events.onMessage(JSON.parse(line));
      } else if (!alive(pid)) {
        // Claude Code would restart the session and go on with the turn while bb shows it as ended.
        leave();
        events.onExit();
      }
    };
    const timer = setInterval(read, POLL_MS);
    let attached = true;
    const detach = () => {
      if (!attached) return;
      attached = false;
      clearInterval(timer);
      closeSync(out);
    };
    const leave = () => {
      detach();
      writeFileSync(at(id, "left"), "");
      spawn("claude", ["stop", id.slice(0, 8)], { cwd: place.cwd, env, detached: true, stdio: "ignore" }).on("error", () => {}).unref();
    };
    return {
      id,
      working: offset > 0 && heard(id).filter(({ kind }) => kind === "turn" || kind === "end").at(-1)?.kind === "turn",
      tell: (order) => appendFileSync(at(id, "in"), `${JSON.stringify(order)}\n`),
      asked: (file) => JSON.parse(readFileSync(at(id, path.basename(file)), "utf8")),
      answer: (file, decision) => {
        const answer = at(id, `${path.basename(file)}.answer`);
        writeFileSync(`${answer}.part`, JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
        renameSync(`${answer}.part`, answer);
      },
      stop: async () => {
        detach();
        await end(id);
      },
      leave,
    };
  }
}
