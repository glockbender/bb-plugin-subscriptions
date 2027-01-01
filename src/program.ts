import { accessSync, constants, existsSync, readdirSync } from "node:fs";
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

/** What a live thread starts: the named program, else that of the desktop app, else the `claude` of the terminal. */
export const claudeProgram = (env: NodeJS.ProcessEnv): string =>
  env[CLAUDE_PROGRAM]?.trim() || desktopClaude(env.HOME ?? homedir()) || "claude";
