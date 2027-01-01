import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { experimental_buildProviderCliEnv as cliEnv } from "@get-bb/plugin-sdk/provider-bridge";
import { claudeProgram } from "../program.js";
import hooks from "../../claude-plugin/hooks/hooks.json" with { type: "json" };
import manifest from "../../claude-plugin/.claude-plugin/plugin.json" with { type: "json" };
import source from "#session-plugin" with { type: "text" };

/** What the plugin inside the session says. */
export type SessionMessage =
  | { kind: "ready"; pid: number; version: string }
  | { kind: "got" }
  | { kind: "taken"; id: string }
  /** The message did not enter, for example because a hook of the person blocks it. */
  | { kind: "refused"; why: string }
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
  | { kind: "end"; reason: "answer" | "aborted" | "refusal" | "error" }
  /** The answer to a `stop` when no turn runs. */
  | { kind: "idle" };

/** A permission prompt of Claude Code, as its PermissionRequest hook receives it. */
export type Ask = { tool_name: string; tool_input: Record<string, unknown> };

/** What bb says to it. */
export type SessionOrder =
  | { kind: "say"; id: string; text: string; wait: boolean; model?: string; effort?: string }
  | { kind: "stop" }
  | { kind: "stopHelper"; id: string; about: string };

export type SessionPlace = { dataDir: string; cwd: string; full: boolean; model?: string; effort?: string; instructions?: string; forbidden?: string[]; envVars?: Record<string, string> };

export type LiveSession = {
  id: string;
  /** Of the Claude Code that runs the session. */
  version: string;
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

// A busy computer, or the first start after an update of Claude Code, takes its time. bb waits two minutes.
const START_MS = 40_000;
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

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Claude Code says to run `claude`, but that would trust the folder on the default subscription and not on this one. */
function explained(error: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (!/not trusted/i.test(error)) return error;
  const profile = env.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${quoted(env.CLAUDE_CONFIG_DIR)} ` : "";
  return `Claude Code does not trust this folder on the thread's subscription yet. Run this in a terminal, accept the trust prompt, quit and send the message again:\ncd ${quoted(cwd)} && ${profile}claude`;
}

const run = (program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    execFile(program, args, { cwd, env, timeout: START_MS }, (error, stdout, stderr) =>
      error ? reject(new Error(explained((stderr || stdout || error.message).trim(), cwd, env))) : resolve(stdout)));

const parse = (text: string): SessionMessage[] => text.split("\n").slice(0, -1).map((line) => JSON.parse(line));

function alive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Whether a process is a Claude Code session. Another program may have got the number of a dead one. */
function isClaude(pid: number | undefined): boolean {
  if (!alive(pid)) return false;
  try {
    return /claude/i.test(execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }));
  } catch {
    return false;
  }
}

/**
 * Starts a session, or continues `resume` from its saved history. A process that outlived a killed bb is stopped first:
 * bb would not learn of what it did meanwhile, nor of a permission prompt that waits in it.
 */
export async function openSession(
  place: SessionPlace,
  resume: string | undefined,
  events: { onMessage(message: SessionMessage): void; onExit(): void },
): Promise<LiveSession> {
  const plugin = installPlugin(place.dataDir);
  const env = { ...cliEnv(place.envVars) };
  for (const name of INHERITED) delete env[name];
  // Looked up for each call, since the desktop app may be updated while the thread is open.
  const claude = async (...args: string[]) => run(claudeProgram(env, place.dataDir), args, place.cwd, env);
  const threads = path.join(place.dataDir, "threads");
  mkdirSync(threads, { recursive: true, mode: 0o700 });
  const at = (id: string, name: string) => path.join(threads, id, name);
  const heard = (id: string) => (existsSync(at(id, "out")) ? parse(readFileSync(at(id, "out"), "utf8")) : []);
  const readyOf = (id: string) => heard(id).flatMap((message) => (message.kind === "ready" ? [message] : [])).at(-1);
  const pidOf = (id: string) => readyOf(id)?.pid;

  if (resume !== undefined) {
    await end(resume);
    if (existsSync(at(resume, ""))) for (const name of readdirSync(at(resume, ""))) rmSync(at(resume, name), { force: true });
  }
  const said = await claude(
    ...(resume === undefined
      ? [
        "--bg", "--plugin-dir", plugin, "--permission-mode", place.full ? "bypassPermissions" : "acceptEdits",
        ...(place.model ? ["--model", place.model] : []),
        ...(place.effort ? ["--effort", place.effort] : []),
        ...(place.forbidden?.length ? [`--disallowedTools=${place.forbidden.join(",")}`] : []),
        ...(place.instructions ? ["--append-system-prompt", place.instructions] : []),
      ]
      : ["--bg", "--resume", resume]),
  );
  const short = /backgrounded\W+([0-9a-f]{8})\b/.exec(said)?.[1];
  if (short === undefined) throw new Error(`Claude Code did not say which session it started: ${said.trim()}`);
  if (resume !== undefined && !resume.startsWith(short)) {
    await claude("stop", short).catch(() => {});
    throw new Error("Claude Code opened a copy instead of the thread's session");
  }
  let id: string | undefined;
  const connected = await until(() => {
    id = readdirSync(threads).find((name) => name.startsWith(short));
    return id !== undefined && pidOf(id) !== undefined;
  }, START_MS);
  if (!connected) {
    await claude("stop", short).catch(() => {});
    const version = await claude("--version").catch(() => "of an unknown version");
    throw new Error(`Claude Code ${version.trim()} started, but its session did not connect to bb`);
  }
  return attach(id!);

  async function end(id: string): Promise<void> {
    // Also when the process is dead: Claude Code restarts a session that was not stopped, and `--resume` then makes a copy.
    await claude("stop", id.slice(0, 8)).catch(() => {});
    if (!(await until(() => !isClaude(pidOf(id)), 10_000))) throw new Error("The earlier Claude Code session does not stop");
  }

  function attach(id: string): LiveSession {
    const pid = pidOf(id)!;
    const out = openSync(at(id, "out"), "r");
    const decoder = new StringDecoder("utf8");
    let offset = 0;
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
      try {
        spawn(claudeProgram(env, place.dataDir), ["stop", id.slice(0, 8)], { cwd: place.cwd, env, detached: true, stdio: "ignore" }).on("error", () => {}).unref();
      } catch {
        // The desktop app is being updated. The next start of the thread stops the session.
      }
    };
    return {
      id,
      version: readyOf(id)!.version,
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
