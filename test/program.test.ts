import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openSession } from "../src/live/session.js";
import { claudeProgram, desktopCodex } from "../src/program.js";

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "programs-")); });
afterEach(() => rmSync(home, { recursive: true }));

function put(file: string, text = ""): string {
  const full = path.join(home, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  chmodSync(full, 0o755);
  return full;
}
/** An app whose program tells its version. */
function desktop(version: string, { complete = true } = {}): void {
  const folder = `Library/Application Support/Claude/claude-code/${version}/0a1b`;
  if (complete) put(`${folder}/.verified`);
  put(`${folder}/claude.app/Contents/MacOS/claude`, `#!/bin/sh\n[ -z "$1" ] || sleep "$1"\necho ${version}\n`);
}

const data = () => path.join(home, "data");
const claude = (env: NodeJS.ProcessEnv = {}) => claudeProgram({ HOME: home, ...env }, data());

it("the trust command keeps the default profile even in a terminal set to another one", async () => {
  const program = put("untrusted", "#!/bin/sh\necho 'not trusted' >&2\nexit 1\n");
  await expect(openSession({
    cwd: home, dataDir: data(), full: false, envVars: { CLAUDE_CONFIG_DIR: "", BB_CLAUDE_CODE_EXECUTABLE: program },
  }, undefined, { onMessage() {}, onExit() {} })).rejects.toThrow("CLAUDE_CONFIG_DIR='' claude");
});

it("Claude is the newest complete one of the desktop app", () => {
  desktop("2.1.99");
  desktop("2.1.1000");
  desktop("2.1.358");
  desktop("2.1.1001", { complete: false });
  expect(execFileSync(claude(), { encoding: "utf8" })).toBe("2.1.1000\n");
});

it("Claude is the one of the terminal only where the desktop app has none", () => {
  expect(claude()).toBe("claude");
  desktop("2.1.358", { complete: false });
  expect(() => claude()).toThrow("no complete copy of Claude Code");
});

it("a program that the person names comes first", () => {
  desktop("2.1.358");
  expect(claude({ BB_CLAUDE_CODE_EXECUTABLE: "/opt/claude" })).toBe("/opt/claude");
});

it("the program of a live thread stays as long as something runs from it", async () => {
  desktop("2.1.1");
  const old = claude();
  const working = spawn(old, ["30"]);
  await once(working, "spawn");
  rmSync(path.join(home, "Library"), { recursive: true });
  desktop("2.1.2");
  const now = claude();
  expect([old, now].map(existsSync)).toEqual([true, true]);
  working.kill();
  await once(working, "exit");
  desktop("2.1.3");
  expect([claude(), old, now].map(existsSync)).toEqual([true, false, false]);
});

it("Codex is the one of the desktop app", () => {
  expect(desktopCodex(home)).toBeUndefined();
  const codex = put("ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  expect(desktopCodex(home)).toBe(codex);
});
