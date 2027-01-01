import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openSession, type SessionMessage, type SessionPlace } from "../src/live/session.js";
import hooks from "../claude-plugin/hooks/hooks.json" with { type: "json" };

const id = "abc12345-1234-1234-1234-123456789012";
let root: string;
const at = (name: string) => path.join(root, name);
const thread = (name: string) => at(`threads/${id}/${name}`);
const calls = () => readFileSync(at("calls"), "utf8").trim().split("\n");
const messages: SessionMessage[] = [];
const start = (resume?: string, more: Partial<SessionPlace> = {}) => openSession({
  cwd: root, dataDir: root, full: false, envVars: { BB_CLAUDE_CODE_EXECUTABLE: at("fake") }, ...more,
}, resume, { onMessage: message => messages.push(message), onExit: vi.fn() });

function fake(banner = "backgrounded abc12345", extra = "") {
  writeFileSync(at("fake"), `#!/bin/sh
echo "$*" >> calls
[ "$1" = --bg ] || exit 0
d=threads/${id}
mkdir -p "$d"
echo '{"kind":"ready","pid":99999999,"version":"test","through":0}' >> "$d/out"
${extra}
echo '${banner}'
`, { mode: 0o700 });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "live-session-"));
  messages.length = 0;
  fake();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it.each([{ full: false, forbidden: ["Write"] }, { full: true, forbidden: ["Read"] }])(
  "checks the original access before calling Claude, even after a resume (%j)", async change => {
    const initial = { full: true, forbidden: ["Write"] };
    await (await start(undefined, initial)).stop();
    await (await start(id, initial)).stop();
    const before = calls();
    await expect(start(id, change)).rejects.toThrow("Claude keeps the access");
    expect(calls()).toEqual(before);
  },
);

it("does not assume an old session was restricted", async () => {
  await expect(start(id)).rejects.toThrow("Start a new thread");
  expect(existsSync(at("calls"))).toBe(false);
});

async function poll(write: (tell: Awaited<ReturnType<typeof start>>["tell"]) => void) {
  const timers = vi.spyOn(globalThis, "setInterval");
  const session = await start();
  try {
    write(session.tell);
    const read = timers.mock.calls.at(-1)![0] as () => void;
    read();
  } finally {
    await session.stop();
  }
}

it("reports damage while polling and continues the thread after a restart", async () => {
  await poll(() => appendFileSync(thread("out"), 'broken\nnull\n{"kind":"turn"}\n'));
  expect(messages.map(m => m.kind)).toEqual(["ready", "damaged", "damaged", "turn"]);
  await (await start(id)).stop();
});

it("reports only pending messages that the previous module may have submitted", async () => {
  await poll(tell => {
    for (const id of ["one", "two", "three"]) tell({ kind: "say", id, text: id, wait: false });
    appendFileSync(thread("out"), '{"kind":"taken","line":2,"id":"two"}\n' +
      '{"kind":"ready","pid":99999999,"version":"test","through":2}\n'.repeat(2));
  });
  expect(messages.filter(m => m.kind === "uncertain")).toEqual([{ kind: "uncertain", line: 1 }]);
});

it("keeps a shell hook out of a long line while the module writes it", async () => {
  const text = "a".repeat(200_000);
  await poll(() => {
    appendFileSync(thread("out"), '{"kind":"text","item":"one","text":"' + text);
    execFileSync("/bin/sh", ["-c", hooks.hooks.StopFailure[0]!.hooks[0]!.command], {
      env: { CLAUDE_PLUGIN_ROOT: at("claude-plugin"), CLAUDE_CODE_SESSION_ID: id }, input: '{"error":"failed"}',
    });
    appendFileSync(thread("out"), '"}\n');
  });
  expect(messages.find(m => m.kind === "text")?.text.length).toBe(text.length);
  expect(messages).toContainEqual({ kind: "failure", about: { error: "failed" } });
});

it("cleans up a new session identified in a changed banner", async () => {
  fake("started session abc12345");
  await expect(start()).rejects.toThrow("did not say which session");
  expect(calls().at(-1)).toBe("stop abc12345");
});

it("warns when it cannot identify the session to stop", async () => {
  fake("started");
  await expect(start()).rejects.toThrow("may still be running");
  expect(calls().some(call => call.startsWith("stop "))).toBe(false);
});

it("stops a known session if attaching fails", async () => {
  fake(undefined, 'mv "$d/out" "$d/other" && mkdir "$d/out"');
  await expect(start()).rejects.toThrow();
  expect(calls().at(-1)).toBe("stop abc12345");
});

it("reports malformed event fields and reads the following event", async () => {
  await poll(() => appendFileSync(thread("out"), '{"kind":"usage"}\n{"kind":"failure","about":null}\n{"kind":"turn"}\n'));
  expect(messages.map(m => m.kind)).toEqual(["ready", "damaged", "damaged", "turn"]);
});

it("checks for a session even when the launcher exits with an error", async () => {
  fake(undefined, 'echo "backgrounded abc12345" >&2; exit 1');
  await expect(start()).rejects.toThrow("backgrounded abc12345");
  expect(calls().at(-1)).toBe("stop abc12345");
});

it("reports damage that arrived after polling stopped when resuming", async () => {
  await (await start()).stop();
  appendFileSync(thread("out"), "broken\n");
  await (await start(id)).stop();
  expect(messages).toContainEqual({ kind: "damaged" });
});

it("reports possible background work when the launcher fails before any connection", async () => {
  writeFileSync(at("fake"), '#!/bin/sh\necho "started but disconnected" >&2\nexit 1\n');
  await expect(start()).rejects.toThrow("may still be running");
});
