import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claudeProgram, desktopCodex } from "../src/program.js";

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "programs-")); });
afterEach(() => rmSync(home, { recursive: true }));

function put(file: string): string {
  const full = path.join(home, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, "");
  chmodSync(full, 0o755);
  return full;
}
function desktop(version: string, { complete = true } = {}): string {
  const folder = `Library/Application Support/Claude/claude-code/${version}/0a1b`;
  if (complete) put(`${folder}/.verified`);
  return put(`${folder}/claude.app/Contents/MacOS/claude`);
}

it("Claude is the newest complete one of the desktop app", () => {
  desktop("2.1.99");
  const newest = desktop("2.1.1000");
  desktop("2.1.358");
  desktop("2.1.1001", { complete: false });
  expect(claudeProgram({ HOME: home })).toBe(newest);
});

it("Claude is the one of the terminal only where the desktop app has none", () => {
  expect(claudeProgram({ HOME: home })).toBe("claude");
  desktop("2.1.358", { complete: false });
  expect(() => claudeProgram({ HOME: home })).toThrow("no complete copy of Claude Code");
});

it("a program that the person names comes first", () => {
  desktop("2.1.358");
  expect(claudeProgram({ HOME: home, BB_CLAUDE_CODE_EXECUTABLE: "/opt/claude" })).toBe("/opt/claude");
});

it("Codex is the one of the desktop app", () => {
  expect(desktopCodex(home)).toBeUndefined();
  const codex = put("ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  expect(desktopCodex(home)).toBe(codex);
});
