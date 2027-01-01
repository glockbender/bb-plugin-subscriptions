import { appendFileSync, existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { sentences, type World } from "./helpers.js";
import { FULL, liveWorld, until } from "./world.js";

let world: World;
afterEach(() => world.dispose());

describe("after bb was closed", () => {
  it("the thread goes on with its history", async () => {
    world = await liveWorld((request) => ({ text: [request.text.includes("remember") ? "I will" : "Blue"] }));
    const thread = await world.start();
    await world.say(thread, "remember blue");
    await world.boundary();
    world.restart();
    expect(await world.resume(thread)).toBe(thread);
    await world.say(thread, "which colour?");
    await world.boundary();
    expect(sentences(world.api.requests.at(-1)!)).toMatch(/remember blue.*I will.*which colour/);
    expect(world.text()).toEqual(["Blue"]);
  });
});

it("an archived thread leaves no process and goes on after it is unarchived", async () => {
  world = await liveWorld((request) => ({ text: [request.text.includes("remember") ? "I will" : "Blue"] }));
  const thread = await world.start();
  await world.say(thread, "remember blue");
  await world.boundary();
  const [pid] = await world.pid();
  await world.request("thread/archive", { threadId: "one", providerThreadId: thread });
  expect(() => process.kill(pid!, 0)).toThrow("ESRCH");
  await world.request("thread/unarchive", { threadId: "one", providerThreadId: thread });
  expect(await world.resume(thread)).toBe(thread);
  await world.say(thread, "which colour?");
  await world.boundary(2);
  expect(sentences(world.api.requests.at(-1)!)).toMatch(/remember blue.*I will.*which colour/);
});

it("after bb was killed at a permission prompt, the thread goes on and the command did not run", async () => {
  world = await liveWorld((request): Reply =>
    request.text.includes("make it") && request.results.length === 0
      ? { tool: "Bash", input: { command: "echo made > made; (exit 0)", description: "Make" } } : { text: ["Here"] });
  const thread = await world.start();
  await world.say(thread, "make it");
  await world.prompt();
  const [before] = await world.pid();
  world.crash();
  expect(await world.resume(thread)).toBe(thread);
  expect(await world.pid(), "one session, and not the old process").toEqual([expect.any(Number)]);
  expect(await world.pid()).not.toEqual([before]);
  await world.say(thread, "are you there?");
  await world.boundary();
  expect(world.text()).toEqual(["Here"]);
  expect(existsSync(world.at("work/made"))).toBe(false);
});

it("refuses changed access and forbidden tools after a restart", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const thread = await world.start("one", { disallowedTools: ["Write"] });
  await world.say(thread, "hello");
  await world.boundary();
  world.restart();
  await expect(world.resume(thread, "one", { ...FULL, disallowedTools: ["Write"] })).rejects.toThrow("Claude keeps the access");
  await expect(world.resume(thread, "one", { disallowedTools: ["Read"] })).rejects.toThrow("Claude keeps the access");
  expect(await world.resume(thread, "one", { disallowedTools: ["Write"] })).toBe(thread);
});

it("reports a damaged event and continues before and after a restart", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const thread = await world.start();
  appendFileSync(world.at(`data/threads/${thread}/out`), 'broken\n');
  await until("the warning", () => world.kinds("provider.warning").find(event => event.summary.includes("damaged")));
  await world.say(thread, "first");
  expect(await world.boundary()).toMatchObject({ status: "completed" });
  world.restart();
  await world.resume(thread);
  await world.say(thread, "second");
  expect(await world.boundary()).toMatchObject({ status: "completed" });
});
