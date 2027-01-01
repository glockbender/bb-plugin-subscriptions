import { afterEach, expect, it } from "vitest";
import { door, liveWorld } from "./world.js";

let world: Awaited<ReturnType<typeof liveWorld>> | undefined;
afterEach(async () => {
  await world?.dispose();
  world = undefined;
});

it("shows the answer part by part while it is written", async () => {
  const rest = door();
  world = await liveWorld(() => ({ text: ["Hello", ", world"], hold: rest.passed }));
  const thread = await world.start();
  await world.say(thread, "greet me");
  await expect.poll(() => world!.text(), { timeout: 25_000 }).toEqual(["Hello"]);
  rest.open();
  expect(await world.boundary()).toMatchObject({ status: "completed" });
  expect(world.text()).toEqual(["Hello", ", world"]);
  expect(world.api.requests.map((request) => request.text.trim().split("\n").at(-1)?.trim())).toEqual(["greet me"]);
});
