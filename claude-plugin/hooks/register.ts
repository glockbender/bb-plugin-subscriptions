import type { EngineInterface, Register } from "claude-code";

// Runs inside a Claude Code session and carries it to and from bb through two files:
// bb adds lines to `in`, this module adds lines to `out`. One line is one JSON message.
// The engine accepts `$` only in functions declared at the top level of the module.

let out: any;
let folder: string;
let knownIdle = false;
let running: string | undefined;
let waiting = 0;
let stopNext = false;
/** What the person changed in bb since the session was started. */
let changed: { model?: string; effort?: string } = {};
/** Helpers the person stopped in bb, by id, until Claude Code reports their end. */
const stopped = new Map<string, string>();
/** The next turn only tells Claude of such an end, and then the id of that turn. */
let hush = false;
let hushed: string | undefined;

async function tell($: EngineInterface, message: object) {
  await $.process.send({ token: out, text: `${JSON.stringify(message)}\n` });
}

/**
 * The engine does not let a plugin pass on the input of a call that is not allowed yet.
 * Then bb has only the id, which went out as the call began, and gets the input with the permission prompt.
 */
async function tellCall($: EngineInterface, { id, tool, json }: { id: string; tool: string; json: string }) {
  await tell($, { kind: "tool", id, tool, input: JSON.parse(json || "{}") }).catch(() => {});
}

/** The engine also refuses a text that repeats a call the person did not allow. The turn goes on, so bb gets a note instead. */
async function tellText($: EngineInterface, item: string, text: string) {
  await tell($, { kind: "text", item, text }).catch(() =>
    tell($, { kind: "text", item, text: "[A part that repeats a call you did not allow is not shown here.]" }));
}

async function connect($: EngineInterface) {
  const env = await $.process.hookEnv();
  folder = `${env.CLAUDE_PLUGIN_ROOT}/../threads/${env.CLAUDE_CODE_SESSION_ID}`;
  // Older modules had no claims. Any order in their input may already have run.
  const { stdout } = await $.process.run([
    "/bin/sh", "-c",
    `set -e; umask 077; mkdir -p "$0"; cd "$0"; : >> in; : >> out
      if [ ! -f base ]; then
        if [ -s out ]; then wc -l < in > base; else echo 0 > base; fi
      fi
      if [ -n "$(tail -c 1 out)" ]; then echo >> out; fi
      echo $(($(cat owner 2>/dev/null || echo 0) + 1)) > owner
      n=$(cat base)
      while [ -f "order.$((n+1))" ]; do n=$((n+1)); done
      echo "$n"; cat owner
      grep -E '^[{]"kind":"(turn","id|end","reason)":"[^"]*"[}]$' out | tail -n 1`,
    folder,
  ]);
  const [count, owner, last] = stdout.trim().split("\n");
  const through = Number(count);
  if (!Number.isSafeInteger(through) || !count || !owner) throw new Error("Could not read the orders already handled");
  // bb reads the same lines, so the two cannot disagree on whether a turn runs.
  const turn = last && JSON.parse(last);
  knownIdle = turn?.kind !== "turn";
  running = knownIdle ? undefined : turn.id;
  out = (await $.process.open({ argv: ["/bin/sh", "-c", 'exec cat >> "$0"', `${folder}/out`] })).token;
  await tell($, { kind: "ready", pid: Number(env.CLAUDE_PID), version: (await $.session.version()).version, through });
  void listen($, `${folder}/in`, through + 1, owner);
}

async function listen($: EngineInterface, file: string, from: number, owner: string) {
  let rest = "";
  for await (const { stream, text } of $.process.spawn({ argv: ["tail", "-n", `+${from}`, "-F", file] })) {
    if (stream !== "stdout") continue;
    const lines = (rest + text).split("\n");
    rest = lines.pop()!;
    for (const text of lines) {
      const line = from++;
      // The listener of an earlier module can outlive a reload, and it does not know of the turns since.
      // The claim comes before the order is carried out, so that no order is carried out twice.
      const { stdout } = await $.process.run([
        "/bin/sh", "-c",
        `cd "$0" && [ "$(cat owner)" = "$1" ] || { echo retired; exit; }
          (set -C; : > "order.$2") 2>/dev/null && echo claimed; true`,
        folder, owner, String(line),
      ]);
      if (stdout.trim() === "retired") return;
      if (stdout.trim() !== "claimed") continue;
      const order = JSON.parse(text);
      if (order.kind === "sync") await tell($, { kind: "got", line, file: order.file });
      // bb reports an order that nobody confirms.
      void obey($, order, line).catch(() => {});
    }
  }
}

async function obey($: EngineInterface, order: any, line: number) {
  if (order.kind === "say") {
    changed = { ...(order.model && { model: order.model }), ...(order.effort && { effort: order.effort }) };
    waiting++;
    try {
      // `wait: false` lets the message into the running turn, after the command under way.
      const answer = await $.prompt.submit({ text: order.text, asUser: true, wait: order.wait });
      await tell($, answer.drop === undefined ? { kind: "taken", line, id: order.id } : { kind: "refused", line, why: answer.drop });
    } catch {
      // A broken receipt pipe does not mean that Claude refused the message.
      await tell($, { kind: "uncertain", line }).catch(() => {});
    } finally {
      waiting--;
    }
  }
  // Claude Code's own tool for it, so the helper ends as if Claude had stopped it.
  if (order.kind === "stopHelper") {
    stopped.set(order.id, order.about);
    const answer = await $.agent.call({ tool: "TaskStop", input: { task_id: order.id } });
    // Then it had ended by itself, and Claude has to hear of its result.
    if (answer.deny !== undefined || answer.isError) stopped.delete(order.id);
  }
  if (order.kind === "stop") {
    if (running !== undefined) {
      try {
        await $.turn.abort({ turnId: running });
      } catch (error) {
        // The turn is over, and a reload kept its end from bb. Any other error leaves the stop unconfirmed.
        if (!/no turn is running/.test(String(error))) throw error;
        running = undefined;
        knownIdle = true;
        await tell($, { kind: "idle" });
      }
    }
    else if (waiting > 0) stopNext = true;
    // bb may still wait for an end that did not reach it.
    else if (knownIdle) await tell($, { kind: "idle" });
  }
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    await connect($);
    return started;
  });

  // Claude Code says that Claude stopped the helper, and starts a turn for it, which can start the helper again.
  // The report itself has to stay: without it a resumed session takes the helper for an interrupted one and runs it again.
  on("prompt.submit", async ($, e, next) => {
    const ended = e.text.includes("<status>killed</status>") ? [...stopped].find(([id]) => e.text.includes(`<task-id>${id}</task-id>`)) : undefined;
    if (ended === undefined) return next(e);
    stopped.delete(ended[0]);
    hush = running === undefined;
    const note = `The user stopped the helper "${ended[1]}". Do not start it or its work again unless they ask.`;
    return next({ ...e, context: [...(e.context ?? []), note] });
  });

  on("turn.start", async ($, e, next) => {
    if (e.agentId !== undefined) {
      const helper = (await $.agent.list()).find(({ id }: { id: string }) => id === e.agentId);
      await tell($, { kind: "helper", id: e.agentId, about: helper?.description ?? "" });
      return next(e);
    }
    const quiet = hush && waiting === 0;
    hush = false;
    if (quiet) {
      hushed = e.turnId;
      const started = await next(e);
      await $.turn.abort({ turnId: e.turnId });
      return started;
    }
    running = e.turnId;
    knownIdle = false;
    await tell($, { kind: "turn", id: e.turnId });
    const started = await next(e);
    if (stopNext) {
      stopNext = false;
      await $.turn.abort({ turnId: e.turnId });
    }
    return started;
  });

  on("turn.step", async function* ($, e, next) {
    const answer = next(e.agentId === undefined ? ({ ...e, ...changed } as typeof e) : e);
    let call: { id: string; tool: string; json: string } | undefined;
    for (;;) {
      const piece = await answer.next();
      if (piece.done) {
        if (call !== undefined) await tellCall($, call);
        if (e.agentId === undefined && piece.value.usage) await tell($, { kind: "usage", usage: piece.value.usage });
        return piece.value;
      }
      const part = piece.value;
      if (e.agentId === undefined) {
        if (call !== undefined && part.kind !== "input" && part.kind !== "engine") {
          await tellCall($, call);
          call = undefined;
        }
        if (part.kind === "text") await tellText($, `${e.turnId}:${e.index}:${part.index}`, part.text);
        else if (part.kind === "tool") {
          call = { id: part.id, tool: part.name, json: "" };
          // Before the call can run or ask, so that bb knows which call a permission prompt is about.
          await tell($, { kind: "tool", id: part.id, tool: part.name });
        }
        else if (part.kind === "input" && call !== undefined) call.json += part.json;
      }
      yield part;
    }
  });

  on("tool.call", async ($, e, next) => {
    const { tool_use_id: id, agentId } = e as any;
    const answer = await next(e);
    if (agentId !== undefined || id === undefined) return answer;
    const text = (answer.deny ?? answer.text ?? "").slice(0, 200_000);
    const end = { kind: "toolEnd", id, failed: answer.deny !== undefined || answer.isError === true };
    await tell($, { ...end, text }).catch(() => tell($, { ...end, text: "" }));
    return answer;
  });

  on("turn.complete", async ($, e, next) => {
    const completed = await next(e);
    if (e.turnId === hushed) hushed = undefined;
    else if (e.agentId === undefined) {
      running = undefined;
      knownIdle = true;
      // First of all: a plugin file changed during the turn is reloaded now, and this hook may not get further.
      // Without the answer: the engine may refuse to pass it on, and then bb would wait for this end forever.
      await tell($, { kind: "end", reason: e.reason });
    } else await tell($, { kind: "helperEnd", id: e.agentId, reason: e.reason });
    return completed;
  });
};
