import { execFileSync } from "node:child_process";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** An older Claude Code in a folder of its own, so that the test can delete it as the desktop app does. */
function older(program: string): { program: string; remove(): void } {
  const real = realpathSync(program);
  const bundle = /^.*\.app(?=\/Contents\/)/.exec(real)?.[0];
  const copy = world.at(bundle === undefined ? "older" : "older.app");
  execFileSync("cp", ["-R", ...(process.platform === "darwin" ? ["-c"] : []), bundle ?? real, copy]);
  return { program: bundle === undefined ? copy : copy + real.slice(bundle.length), remove: () => rmSync(copy, { recursive: true }) };
}

// Names the program of an older version.
const before = process.env.CLAUDE_BEFORE;
describe.skipIf(!before)("Claude Code is updated under a thread", () => {
  it("the thread goes on in the new version with its history, mode and forbidden tools", async () => {
    world = await liveWorld((request) => ({ text: [request.text.includes("remember") ? "I will" : "Blue"] }));
    const now = versionOf(world.at("bin/claude"));
    const old = older(before!);
    const then = versionOf(old.program);
    expect(then, "CLAUDE_BEFORE has to be another version").not.toBe(now);
    world.use(old.program);
    const thread = await world.start("one", { disallowedTools: ["Write"] });
    await world.say(thread, "remember blue");
    await world.boundary();
    old.remove();
    world.use(program);
    world.restart();
    expect(await world.resume(thread)).toBe(thread);
    await world.say(thread, "which colour?");
    await world.boundary();
    expect(askedBy()).toEqual([then, now]);
    const last = world.api.requests.at(-1)!;
    expect(sentences(last)).toMatch(/remember blue.*I will.*which colour/);
    expect(last.body.tools!.map(({ name }) => name)).not.toContain("Write");
  });

  it("a thread that works meanwhile is not disturbed by one that starts in the new version", async () => {
    world = await liveWorld((request): Reply =>
      request.text.includes("slowly") && request.results.length === 0 ? waiting() : { text: ["Done"] });
    const old = older(before!);
    world.use(old.program);
    const one = await world.start();
    await world.say(one, "slowly");
    await started(world);
    old.remove();
    world.use(program);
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
