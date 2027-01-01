import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { experimental_buildProviderCliEnv as cliEnv } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import { accessOf, ACCESS_CHANGED } from "./access.js";
import { claudeProgram } from "../program.js";
import hooks from "../../claude-plugin/hooks/hooks.json" with { type: "json" };
import manifest from "../../claude-plugin/.claude-plugin/plugin.json" with { type: "json" };
import source from "#session-plugin" with { type: "text" };

const line = z.int().positive();
const id = z.string();
const event = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), pid: z.int().positive(), version: z.string(), through: z.int().nonnegative().optional() }),
  z.object({ kind: z.literal("uncertain"), line }),
  z.object({ kind: z.literal("damaged") }),
  z.object({ kind: z.literal("got"), line, file: z.string().optional() }),
  z.object({ kind: z.literal("taken"), line, id }),
  z.object({ kind: z.literal("refused"), line, why: z.string() }),
  z.object({ kind: z.literal("turn"), id: id.optional() }),
  z.object({ kind: z.literal("text"), item: z.string(), text: z.string() }),
  // A call that needs permission may have no input here until the person answers.
  z.object({ kind: z.literal("tool"), id, tool: z.string(), input: z.record(z.string(), z.unknown()).optional() }),
  z.object({ kind: z.literal("toolEnd"), id, failed: z.boolean(), text: z.string() }),
  z.object({ kind: z.literal("usage"), usage: z.object({
    input_tokens: z.number(), output_tokens: z.number(), cache_read_input_tokens: z.number().optional(), cache_creation_input_tokens: z.number().optional(),
  }) }),
  z.object({ kind: z.literal("failure"), about: z.object({
    error: z.string().nullish(), error_details: z.string().nullish(), last_assistant_message: z.string().nullish(),
  }) }),
  z.object({ kind: z.literal("helper"), id, about: z.string() }),
  z.object({ kind: z.literal("helperEnd"), id, reason: z.string() }),
  z.object({ kind: z.literal("ask"), file: z.string() }),
  z.object({ kind: z.literal("end"), reason: z.string() }),
  z.object({ kind: z.literal("idle") }),
]);

export type SessionMessage = z.infer<typeof event>;

/** A permission prompt of Claude Code, as its PermissionRequest hook receives it. */
export type Ask = { tool_name: string; tool_input: Record<string, unknown>; tool_use_id?: string };

/** What bb says to it. */
export type SessionOrder =
  | { kind: "say"; id: string; text: string; wait: boolean; model?: string; effort?: string }
  | { kind: "sync"; file: string }
  | { kind: "stop" }
  | { kind: "stopHelper"; id: string; about: string };

export type SessionPlace = { dataDir: string; cwd: string; full: boolean; model?: string; effort?: string; instructions?: string; forbidden?: string[]; envVars?: Record<string, string> };

export type LiveSession = {
  id: string;
  /** Of the Claude Code that runs the session. */
  version: string;
  /** Returns the number of the order, which its receipt names as `line`. */
  tell(order: SessionOrder): number;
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

class TrustError extends Error {}

/** Claude Code says to run `claude`, but that would trust the folder on the default subscription and not on this one. */
function explained(error: string, cwd: string, env: NodeJS.ProcessEnv): Error {
  if (!/not trusted/i.test(error)) return new Error(error);
  const profile = quoted(env.CLAUDE_CONFIG_DIR ?? "");
  return new TrustError(`Claude Code does not trust this folder on the thread's subscription yet. Run this in a terminal, accept the trust prompt, quit and send the message again:\ncd ${quoted(cwd)} && CLAUDE_CONFIG_DIR=${profile} claude`);
}

const run = (program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    execFile(program, args, { cwd, env, timeout: START_MS }, (error, stdout, stderr) =>
      error ? reject(explained((stderr || stdout || error.message).trim(), cwd, env)) : resolve(stdout)));

function parse(line: string, folder: string): SessionMessage {
  try {
    const message = JSON.parse(line);
    if (message.kind === "failure" && typeof message.file === "string") {
      message.about = JSON.parse(readFileSync(path.join(folder, path.basename(message.file)), "utf8"));
    }
    return event.parse(message);
  } catch {
    // A torn line must not hide a later event or prevent the next resume.
    return { kind: "damaged" };
  }
}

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
  const access = (id: string) => path.join(place.dataDir, "access", id);
  if (resume !== undefined) {
    if (!/^[0-9a-f]{8}[0-9a-f-]*$/.test(resume)) throw new Error("Invalid Claude Code session id");
    if (existsSync(access(resume))) {
      if (readFileSync(access(resume), "utf8") !== accessOf(place)) throw new Error(ACCESS_CHANGED);
    } else if (!place.full || place.forbidden?.length) {
      throw new Error("The original access of this thread is unknown. Start a new thread to use these restrictions.");
    }
  }
  const plugin = installPlugin(place.dataDir);
  const env = { ...cliEnv(place.envVars) };
  for (const name of INHERITED) delete env[name];
  // Looked up for each call, since the desktop app may be updated while the thread is open.
  const claude = async (...args: string[]) => run(claudeProgram(env, place.dataDir), args, place.cwd, env);
  const threads = path.join(place.dataDir, "threads");
  mkdirSync(threads, { recursive: true, mode: 0o700 });
  const at = (id: string, name: string) => path.join(threads, id, name);
  function readyOf(id: string, reportDamage = false) {
    if (!existsSync(at(id, "out"))) return;
    const lines = readFileSync(at(id, "out"), "utf8").split("\n");
    let damaged = Boolean(lines.pop());
    let ready: Extract<SessionMessage, { kind: "ready" }> | undefined;
    for (const line of lines) {
      if (!reportDamage && !line.includes('"ready"')) continue;
      const message = parse(line, at(id, ""));
      if (message.kind === "ready") ready = message;
      if (message.kind === "damaged") damaged = true;
    }
    if (reportDamage && damaged) events.onMessage({ kind: "damaged" });
    return ready;
  }
  const pidOf = (id: string) => readyOf(id)?.pid;

  if (resume !== undefined) {
    await end(resume, true);
    if (existsSync(at(resume, ""))) for (const name of readdirSync(at(resume, ""))) rmSync(at(resume, name), { force: true });
  }
  const before = new Set(readdirSync(threads));
  let launchError: Error | undefined;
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
  ).catch((error: Error) => {
    if (error instanceof TrustError) throw error;
    launchError = error;
    return error.message;
  });
  const short = /backgrounded\W+([0-9a-f]{8})\b/.exec(said)?.[1];
  let owned = launchError ? undefined : short;
  try {
    if (short === undefined || launchError) {
      // Only a new plugin connection named by this launch can corroborate an unfamiliar banner.
      const [candidate, other] = said.match(/\b[0-9a-f]{8}\b/g) ?? [];
      if (candidate && !other && readdirSync(threads).some(name =>
        name.startsWith(candidate) && (!before.has(name) || name === resume) && pidOf(name) !== undefined)) owned = candidate;
      if (launchError) throw launchError;
      throw new Error(`Claude Code did not say which session it started: ${said.trim()}`);
    }
    if (resume !== undefined && !resume.startsWith(short)) {
      throw new Error("Claude Code opened a copy instead of the thread's session");
    }
    let id: string | undefined;
    const connected = await until(() => {
      id = readdirSync(threads).find(name => name.startsWith(short) && (resume ? name === resume : !before.has(name)));
      return id !== undefined && pidOf(id) !== undefined;
    }, START_MS);
    if (!connected) {
      const version = await claude("--version").catch(() => "of an unknown version");
      throw new Error(`Claude Code ${version.trim()} started, but its session did not connect to bb`);
    }
    if (resume === undefined) {
      mkdirSync(path.dirname(access(id!)), { recursive: true, mode: 0o700 });
      writeFileSync(access(id!), accessOf(place), { flag: "wx", mode: 0o600 });
    }
    return attach(id!);
  } catch (error) {
    const stopped = owned && await claude("stop", owned).then(() => true, () => false);
    if (!stopped) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason} A Claude Code session may still be running. Check Claude Code's background sessions in this profile.`);
    }
    throw error;
  }

  async function end(id: string, resuming = false): Promise<void> {
    // Also when the process is dead: Claude Code restarts a session that was not stopped, and `--resume` then makes a copy.
    await claude("stop", id.slice(0, 8)).catch(() => {});
    const pid = readyOf(id, resuming)?.pid;
    if (!(await until(() => !isClaude(pid), 10_000))) throw new Error("The earlier Claude Code session does not stop");
  }

  function attach(id: string): LiveSession {
    const { pid, version } = readyOf(id)!;
    const pending = new Set<number>();
    let orders = 0;
    function receive(message: SessionMessage) {
      if (message.kind === "ready") {
        for (const line of pending) {
          if (line <= (message.through ?? 0)) receive({ kind: "uncertain", line });
        }
      }
      if (message.kind === "taken" || message.kind === "refused" || message.kind === "uncertain") {
        if (!pending.delete(message.line)) return;
      }
      events.onMessage(message);
    }

    // Only the module writes to out. Shell hooks append short file names to their own stream.
    function stream(fd: number) {
      const decoder = new StringDecoder("utf8");
      let offset = 0;
      let rest = "";
      return () => {
        const size = fstatSync(fd).size;
        if (size <= offset) return false;
        const bytes = Buffer.alloc(size - offset);
        const count = readSync(fd, bytes, 0, bytes.length, offset);
        offset += count;
        const lines = (rest + decoder.write(bytes.subarray(0, count))).split("\n");
        rest = lines.pop()!;
        for (const line of lines) receive(parse(line, at(id, "")));
        return true;
      };
    }
    const out = openSync(at(id, "out"), "r");
    let hooks: number;
    try {
      hooks = openSync(at(id, "hooks"), "a+", 0o600);
    } catch (error) {
      closeSync(out);
      throw error;
    }
    const readOut = stream(out);
    const readHooks = stream(hooks);
    const read = () => {
      const heard = readOut();
      if (!readHooks() && !heard && !alive(pid)) {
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
      closeSync(hooks);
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
      version,
      tell: (order) => {
        appendFileSync(at(id, "in"), `${JSON.stringify(order)}\n`);
        orders++;
        if (order.kind === "say") pending.add(orders);
        return orders;
      },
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
