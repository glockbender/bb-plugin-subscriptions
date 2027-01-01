import type { Register } from "claude-code";

// Runs inside a Claude Code session and carries it to and from bb through two files:
// bb adds lines to `in`, this module adds lines to `out`. One line is one JSON message.
// The engine accepts `$` only in functions declared at the top level of the module.

let out: any;
let running: string | undefined;
let waiting = 0;
let stopNext = false;

async function tell($: any, message: object) {
  await $.process.send({ token: out, text: `${JSON.stringify(message)}\n` });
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
    waiting++;
    try {
      // `wait: false` lets the message into the running turn, after the command under way.
      await $.prompt.submit({ text: order.text, asUser: true, wait: order.wait });
      await tell($, { kind: "taken", id: order.id });
    } finally {
      waiting--;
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

  on("turn.start", async ($, e, next) => {
    if (e.agentId !== undefined) return next(e);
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
    const answer = next(e);
    for (;;) {
      const piece = await answer.next();
      if (piece.done) return piece.value;
      if (e.agentId === undefined && piece.value.kind === "text") {
        await tell($, { kind: "text", item: `${e.turnId}:${e.index}:${piece.value.index}`, text: piece.value.text });
      }
      yield piece.value;
    }
  });

  on("tool.call", async ($, e, next) => {
    const { tool, tool_use_id: id, agentId, ...input } = e as any;
    if (agentId !== undefined || id === undefined) return next(e);
    await tell($, { kind: "tool", id, tool, input });
    const answer = await next(e);
    await tell($, {
      kind: "toolEnd", id,
      failed: answer.deny !== undefined || answer.isError === true,
      text: (answer.deny ?? answer.text ?? "").slice(0, 200_000),
    });
    return answer;
  });

  on("turn.complete", async ($, e, next) => {
    const completed = await next(e);
    if (e.agentId === undefined) {
      running = undefined;
      await tell($, { kind: "end", reason: e.reason });
    }
    return completed;
  });
};
