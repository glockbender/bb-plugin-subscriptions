import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { World } from "./helpers.js";
import { liveWorld } from "./world.js";

let world: World;
afterEach(() => world.dispose());
/** What the plugin answers bb with when no subscription may be used. */
const refused = { envVars: { CLAUDE_CONFIG_DIR: "/dev/null/refused" } };

describe("the subscription", () => {
  it("is the one whose folder bb was given, or the thread does not start", async () => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    await expect(world.start("one", refused)).rejects.toThrow();
    expect(world.api.requests).toEqual([]);
    await world.say(await world.start("two"), "hello", { threadId: "two" });
    await world.boundary(1, "two");
    expect(existsSync(world.at("config/projects"))).toBe(true);
  });

  it("has to be named, or the thread does not start", async () => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    await expect(world.start("one", { envVars: undefined })).rejects.toThrow("No subscription");
    await expect(world.start("one", { envVars: { PATH: "/usr/bin" } })).rejects.toThrow("No subscription");
    expect(world.api.requests).toEqual([]);
  });

  it("is never changed under a thread", async () => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    await expect(world.say(await world.start(), "hello", refused)).rejects.toThrow("another subscription");
    expect(world.api.requests).toEqual([]);
  });
});

it("the model, the effort and bb's instructions reach Claude, also when they change", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const more = { model: "claude-sonnet-5-6", reasoningLevel: "low", instructions: "BB SAYS HELLO" };
  const thread = await world.start("one", more);
  await world.say(thread, "one", more);
  await world.boundary();
  await world.say(thread, "two", { ...more, model: "claude-opus-5-6", reasoningLevel: "high" });
  await world.boundary(2);
  const seen = world.api.requests.map(({ body }) => [body.model, (body as { output_config?: { effort?: string } }).output_config?.effort]);
  expect(seen).toEqual([["claude-sonnet-5-6", "low"], ["claude-opus-5-6", "high"]]);
  expect(JSON.stringify(world.api.requests[1]!.body.system)).toContain("BB SAYS HELLO");
});

it("a tool that bb forbids is not there, also after bb was closed", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const thread = await world.start("one", { disallowedTools: ["Write", "WebFetch"] });
  await world.say(thread, "hello");
  await world.boundary();
  world.restart();
  await world.resume(thread, "one", { disallowedTools: ["Write", "WebFetch"] });
  await world.say(thread, "hello again");
  await world.boundary();
  expect(world.api.requests).toHaveLength(2);
  for (const { body } of world.api.requests) {
    const tools = body.tools!.map(({ name }) => name);
    expect(tools).toContain("Bash");
    expect(tools).not.toContain("Write");
  }
});

it("what the requests cost is shown", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const thread = await world.start();
  for (const count of [1, 2]) {
    await world.say(thread, "hello");
    await world.boundary(count);
  }
  expect(world.kinds("usage")).toMatchObject([
    { last: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, total: { totalTokens: 15 } },
    { last: { totalTokens: 15 }, total: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
  ]);
});
