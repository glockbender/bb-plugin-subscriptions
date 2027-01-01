import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import hooks from "../../claude-plugin/hooks/hooks.json" with { type: "json" };
import { afterEach, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { go, started, waiting, type World } from "./helpers.js";
import { liveWorld, until } from "./world.js";

let world: World;
afterEach(() => world.dispose());

it("an error from Anthropic ends the turn as failed and says why", async () => {
  world = await liveWorld(() => ({ status: 400, message: "the plan has run out" }));
  await world.say(await world.start(), "hello");
  expect(await world.boundary()).toMatchObject({ status: "failed", error: { message: expect.stringContaining("the plan has run out") } });
});

it("a session that dies ends the turn as failed, and the next message brings it back", async () => {
  world = await liveWorld((request): Reply => (request.text.includes("again") ? { text: ["Back"] } : waiting()));
  const thread = await world.start();
  await world.say(thread, "first");
  await started(world);
  process.kill((await world.pid())[0]!, "SIGKILL");
  expect(await world.boundary()).toMatchObject({ status: "failed", error: { message: expect.stringContaining("stopped") } });
  // Claude Code restarts a session that was not stopped, which would spend the limit unseen.
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  expect(world.api.requests).toHaveLength(1);
  await world.say(thread, "again");
  expect(await world.boundary(2)).toMatchObject({ status: "completed" });
  expect(world.text()).toEqual(["Back"]);
  expect(JSON.stringify(world.api.requests.at(-1)!.body.messages)).toContain("first");
  expect(await world.pid()).toHaveLength(1);
});

it("a message that a hook of the person blocks is reported, and the thread goes on", async () => {
  world = await liveWorld((request) => (request.text.includes("slowly") && request.results.length === 0 ? waiting() : { text: ["Hello"] }));
  writeFileSync(world.at("config/settings.json"), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "if grep -q forbidden; then echo not this >&2; exit 2; fi" }] }] },
  }));
  const thread = await world.start();
  await world.say(thread, "forbidden");
  expect(await world.boundary()).toMatchObject({ status: "failed" });
  await world.say(thread, "allowed");
  expect(await world.boundary(2)).toMatchObject({ status: "completed" });
  await world.say(thread, "slowly");
  await started(world);
  await world.steer(thread, "forbidden");
  go(world);
  await until("the warning", () => world.kinds("provider.warning").find(({ summary }) => summary === "The message was not sent"));
  expect(await world.boundary(3)).toMatchObject({ status: "completed" });
});

it("a permission prompt that cannot be passed on is refused at once", () => {
  const hook = hooks.hooks.PermissionRequest[0]!.hooks[0]!;
  const said = execFileSync("/bin/sh", ["-c", hook.command], {
    input: "{}", encoding: "utf8", timeout: 5_000, stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", CLAUDE_PLUGIN_ROOT: "/nowhere", CLAUDE_CODE_SESSION_ID: "none" },
  });
  expect(JSON.parse(said).hookSpecificOutput).toMatchObject({ hookEventName: "PermissionRequest", decision: { behavior: "deny" } });
});

it("a folder that is not trusted names the command for the thread's own subscription", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }), { trusted: false });
  await expect(world.start()).rejects.toThrow(`cd '${world.at("work")}' && CLAUDE_CONFIG_DIR='${world.at("config")}' claude`);
  expect(world.api.requests).toEqual([]);
});
