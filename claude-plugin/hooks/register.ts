import type { Register } from "claude-code";

// Runs inside a Claude Code session and carries it to and from bb through two files:
// bb adds lines to `in`, this module adds lines to `out`. One line is one JSON message.
// The engine accepts `$` only in functions declared at the top level of the module.

let out: any;
let running: string | undefined;
let waiting = 0;
let stopNext = false;
/** What the person changed in bb since the session was started. */
let changed: { model?: string; effort?: string } = {};
/** Helpers the person stopped in bb, until Claude Code reports their end. */
const stopped = new Set<string>();
/** What Claude has to know of them and should not be woken for, by the helper's id. */
const notes = new Map<string, string>();

async function tell($: any, message: object) {
  await $.process.send({ token: out, text: `${JSON.stringify(message)}\n` });
}

/**
 * The engine does not let a plugin pass on the input of a call that is not allowed yet.
 * Then bb has only the id, which went out as the call began, and gets the input with the permission prompt.
 */
async function tellCall($: any, { id, tool, json }: { id: string; tool: string; json: string }) {
  await tell($, { kind: "tool", id, tool, input: JSON.parse(json || "{}") }).catch(() => {});
}

async function connect($: any) {
  const env = await $.process.hookEnv();
  const folder = `${env.CLAUDE_PLUGIN_ROOT}/../threads/${env.CLAUDE_CODE_SESSION_ID}`;
  // Each order gets one `got`, so after a reload of this module the orders already carried out are not repeated.
  const { stdout } = await $.process.run([
    "/bin/sh", "-c",
    `umask 077; mkdir -p "$0" && : >> "$0/in" && : >> "$0/out" && grep -c '^{"kind":"got"' "$0/out"`,
    folder,
  ]);
  out = (await $.process.open({ argv: ["/bin/sh", "-c", 'exec cat >> "$0"', `${folder}/out`] })).token;
  void listen($, `${folder}/in`, Number(stdout) + 1);
  await tell($, { kind: "ready", pid: Number(env.CLAUDE_PID) });
}

async function listen($: any, file: string, from: number) {
  let rest = "";
  for await (const { stream, text } of $.process.spawn({ argv: ["tail", "-n", `+${from}`, "-F", file] })) {
    if (stream !== "stdout") continue;
    const lines = (rest + text).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      await tell($, { kind: "got" });
      void obey($, JSON.parse(line));
    }
  }
}

async function obey($: any, order: any) {
  if (order.kind === "say") {
    changed = { ...(order.model && { model: order.model }), ...(order.effort && { effort: order.effort }) };
    waiting++;
    // The hooks of this module do not see its own prompt, so the notes go into the text. A command takes none.
    let text = order.text;
    if (!text.startsWith("/")) {
      for (const note of notes.values()) text += `\n\n(${note})`;
      notes.clear();
    }
    try {
      // `wait: false` lets the message into the running turn, after the command under way.
      await $.prompt.submit({ text, asUser: true, wait: order.wait });
      await tell($, { kind: "taken", id: order.id });
    } finally {
      waiting--;
    }
  }
  // Claude Code's own tool for it, so the helper ends as if Claude had stopped it.
  if (order.kind === "stopHelper") {
    stopped.add(order.id);
    notes.set(order.id, `The user stopped the helper "${order.about}". Do not start it or its work again unless they ask.`);
    const answer = await $.agent.call({ tool: "TaskStop", input: { task_id: order.id } });
    if (answer.deny !== undefined || answer.isError) {
      // It had ended by itself.
      stopped.delete(order.id);
      notes.delete(order.id);
    }
  }
  if (order.kind === "stop") {
    if (running !== undefined) await $.turn.abort({ turnId: running });
    else if (waiting > 0) stopNext = true;
  }
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    await connect($);
    return started;
  });

  // Claude Code would say that Claude stopped the helper and start a turn for it, which can start the helper again.
  on("prompt.submit", async ($, e, next) => {
    const id = e.text.includes("<status>killed</status>") ? [...stopped].find((id) => e.text.includes(`<task-id>${id}</task-id>`)) : undefined;
    if (id !== undefined) {
      stopped.delete(id);
      const note = notes.get(id);
      if (running === undefined || note === undefined) return { drop: "The user stopped this helper" };
      notes.delete(id);
      return next({ ...e, context: [...(e.context ?? []), note] });
    }
    return next(e);
  });

  on("turn.start", async ($, e, next) => {
    if (e.agentId !== undefined) {
      const helper = (await $.agent.list()).find(({ id }: { id: string }) => id === e.agentId);
      await tell($, { kind: "helper", id: e.agentId, about: helper?.description ?? "" });
      return next(e);
    }
    running = e.turnId;
    await tell($, { kind: "turn" });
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
        if (part.kind === "text") await tell($, { kind: "text", item: `${e.turnId}:${e.index}:${part.index}`, text: part.text });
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
    await tell($, { kind: "toolEnd", id, failed: answer.deny !== undefined || answer.isError === true, text }).catch(() => {});
    return answer;
  });

  on("turn.complete", async ($, e, next) => {
    const completed = await next(e);
    if (e.agentId === undefined) {
      running = undefined;
      await tell($, { kind: "end", reason: e.reason, text: e.answer ?? "" });
    } else await tell($, { kind: "helperEnd", id: e.agentId, reason: e.reason });
    return completed;
  });
};
