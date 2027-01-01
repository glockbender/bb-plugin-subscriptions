import { execFileSync } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** bb's own name for it, which its Claude Code threads read too. */
export const CLAUDE_PROGRAM = "BB_CLAUDE_CODE_EXECUTABLE";

function runs(program: string): boolean {
  try {
    accessSync(program, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The Claude Code of the Claude desktop app, if the app is there. It deletes an old version also while it runs, so ask each time. */
export function desktopClaude(home: string): string | undefined {
  const root = path.join(home, "Library/Application Support/Claude/claude-code");
  const versions = existsSync(root) ? readdirSync(root).filter((name) => /^\d+(\.\d+)+$/.test(name)) : [];
  if (versions.length === 0) return undefined;
  for (const version of versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
    for (const build of readdirSync(path.join(root, version))) {
      const folder = path.join(root, version, build);
      const program = path.join(folder, "claude.app/Contents/MacOS/claude");
      // A folder without this mark may be a download that is not complete.
      if (existsSync(path.join(folder, ".verified")) && runs(program)) return program;
    }
  }
  throw new Error("The Claude desktop app has no complete copy of Claude Code. Open the app, wait for its update and try again.");
}

/** The Codex of the ChatGPT desktop app, if the app is there. */
export function desktopCodex(applications: string): string | undefined {
  const program = path.join(applications, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  return runs(program) ? program : undefined;
}

/**
 * A copy of that program for live threads. Their sessions belong to a background service of Claude Code, which ends when
 * its program is deleted, and its sessions may end with it. Copies that no process runs from are removed.
 */
function keep(program: string, folder: string): string {
  const [version, build] = program.split("/").slice(-6, -4);
  const copy = path.join(folder, `${version}-${build}`);
  const kept = path.join(copy, "claude.app/Contents/MacOS/claude");
  if (runs(kept)) return kept;
  const draft = `${copy}.${process.pid}`;
  mkdirSync(draft, { recursive: true });
  // On APFS a clone: it takes no space until the app deletes its own.
  cpSync(path.resolve(program, "../../.."), path.join(draft, "claude.app"), {
    recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
  });
  const running = execFileSync("ps", ["-axo", "command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  for (const name of readdirSync(folder)) {
    const other = path.join(folder, name);
    if (other !== draft && !running.includes(`${other}/`)) rmSync(other, { recursive: true, force: true });
  }
  renameSync(draft, copy);
  return kept;
}

/** What a live thread starts: the named program, else that of the desktop app, else the `claude` of the terminal. */
export function claudeProgram(env: NodeJS.ProcessEnv, dataDir: string): string {
  const named = env[CLAUDE_PROGRAM]?.trim();
  if (named) return named;
  const program = desktopClaude(env.HOME ?? homedir());
  return program === undefined ? "claude" : keep(program, path.join(dataDir, "claude-code"));
}
