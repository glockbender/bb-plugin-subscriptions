import { afterEach, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { started, waiting, type World } from "./helpers.js";
import { liveWorld } from "./world.js";

let world: World;
afterEach(() => world.dispose());

it.todo("the reason of an error from Anthropic is shown");

it("an error from Anthropic ends the turn as failed", async () => {
  world = await liveWorld(() => ({ status: 400, message: "the plan has run out" }));
  await world.say(await world.start(), "hello");
  expect(await world.boundary()).toMatchObject({ status: "failed", error: { message: expect.any(String) } });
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
