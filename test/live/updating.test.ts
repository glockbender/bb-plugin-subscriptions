import { execFileSync } from "node:child_process";
import { chmodSync, constants, cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import checked from "../../src/live/checked.json" with { type: "json" };
import type { Reply } from "./fake-anthropic.js";
import { go, sentences, started, waiting, type World } from "./helpers.js";
import { liveWorld, program } from "./world.js";

let world: World;
afterEach(() => world.dispose());

const versionOf = (program: string) => execFileSync(program, ["--version"], { encoding: "utf8" }).split(" ")[0]!;
const askedBy = () => world.api.requests.map(({ headers }) => /claude-cli\/(\S+)/.exec(String(headers["user-agent"]))?.[1]);

/** Updates the desktop app in the home folder of the test: the new version comes, the old one is deleted. */
function updateApp(program: string) {
  const versions = world.at("home/Library/Application Support/Claude/claude-code");
  rmSync(versions, { recursive: true, force: true });
  const build = path.join(versions, versionOf(program), "0a1b");
  const real = realpathSync(program);
  const bundle = /^.*\.app(?=\/Contents\/MacOS\/claude$)/.exec(real)?.[0];
  const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
  const to = path.join(build, "claude.app");
  if (bundle !== undefined) cpSync(bundle, to, copy);
  else {
    // The one from npm is a single file, which macOS does not run as the main program of an app.
    cpSync(real, path.join(to, "Contents/Resources/claude"), copy);
    const main = path.join(to, "Contents/MacOS/claude");
    mkdirSync(path.dirname(main), { recursive: true });
    writeFileSync(main, '#!/bin/sh\nexec "${0%/MacOS/claude}/Resources/claude" "$@"\n', { mode: 0o755 });
  }
  writeFileSync(path.join(build, ".verified"), "");
}
const inApp = { app: true };

// Names the program of an older version.
const before = process.env.CLAUDE_BEFORE;
describe.skipIf(!before)("the desktop app updates Claude Code under a thread", () => {
  it("the thread goes on in the new version with its history, mode and forbidden tools", async () => {
    world = await liveWorld((request) => ({ text: [request.text.includes("remember") ? "I will" : "Blue"] }), inApp);
    const [then, now] = [versionOf(before!), versionOf(program)];
    expect(then, "CLAUDE_BEFORE has to be another version").not.toBe(now);
    updateApp(before!);
    const thread = await world.start("one", { disallowedTools: ["Write"] });
    await world.say(thread, "remember blue");
    await world.boundary();
    updateApp(program);
    world.restart();
    expect(await world.resume(thread, "one", { disallowedTools: ["Write"] })).toBe(thread);
    await world.say(thread, "which colour?");
    await world.boundary();
    expect(askedBy()).toEqual([then, now]);
    const last = world.api.requests.at(-1)!;
    expect(sentences(last)).toMatch(/remember blue.*I will.*which colour/);
    expect(last.body.tools!.map(({ name }) => name)).not.toContain("Write");
  });

  it("a thread that works meanwhile is not disturbed by one that starts in the new version", async () => {
    world = await liveWorld((request): Reply =>
      request.text.includes("slowly") && request.results.length === 0 ? waiting() : { text: ["Done"] }, inApp);
    updateApp(before!);
    const one = await world.start();
    await world.say(one, "slowly");
    await started(world);
    updateApp(program);
    const two = await world.start("two");
    await world.say(two, "hello", { threadId: "two" });
    expect(await world.boundary(1, "two")).toMatchObject({ status: "completed" });
    go(world);
    expect(await world.boundary()).toMatchObject({ status: "completed" });
    expect(world.text()).toEqual(["Done"]);
  });
});

describe("a Claude Code that changed", () => {
  /** Stands in for a later version, and says `banner` when it starts a session. */
  function changed(banner: string) {
    const file = world.at("changed");
    writeFileSync(file, `#!/bin/sh
case "$1" in
  --version) echo "9.9.9 (Claude Code)";;
  --bg) echo '${banner}';;
esac
`);
    chmodSync(file, 0o755);
    world.use(file);
  }

  it.each([
    ["names its session differently", "started session 0a1b2c3d", "did not say which session it started: started session 0a1b2c3d"],
    ["does not load the plugin", "backgrounded 0a1b2c3d", "Claude Code 9.9.9 (Claude Code) started, but its session did not connect"],
  ])("is named in the error when it %s", async (_, banner, error) => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    changed(banner);
    await expect(world.start()).rejects.toThrow(error);
  });
});

it("a version that was not checked is named once", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const now = versionOf(world.at("bin/claude"));
  const known = checked.claudeCode.splice(0);
  try {
    await world.start("one");
    await world.start("two");
  } finally {
    checked.claudeCode.push(...known);
  }
  expect([...world.kinds("provider.warning", "one"), ...world.kinds("provider.warning", "two")].map(({ summary }) => summary))
    .toEqual([`Live threads were not checked with Claude Code ${now} yet`]);
});

it("the plugin fits the types of the Claude Code that loads it", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  await world.start();
  const plugin = world.at("data/claude-plugin");
  // Claude Code lays the types of its own version beside the plugin, with the settings they need.
  const project = path.join(plugin, "check.json");
  writeFileSync(project, JSON.stringify({ extends: "./.claude-plugin/types/tsconfig.json", include: [".claude-plugin/types", "hooks"] }));
  const tsc = path.resolve("node_modules/typescript/bin/tsc");
  let said = "";
  try { execFileSync(process.execPath, [tsc, "-p", project], { encoding: "utf8" }); } catch (error) { said = (error as { stdout: string }).stdout; }
  expect(said).toBe("");
});
