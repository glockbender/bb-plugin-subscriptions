import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { go, started, sentences, waiting, type World } from "./helpers.js";
import { door, liveWorld, until } from "./world.js";

let world: World;
afterEach(() => world.dispose());

describe("stopping", () => {
  it("ends an answer that is being written and keeps the session", async () => {
    const rest = door();
    world = await liveWorld((request): Reply => (request.text.includes("again") ? { text: ["Back"] } : { text: ["One", "."], hold: rest.passed }));
    const thread = await world.start();
    await world.say(thread, "first");
    await until("the answer", () => world.text()[0]);
    const before = await world.pid();
    await world.stop(thread);
    expect(world.kinds("turn.boundary")).toMatchObject([{ status: "interrupted" }]);
    rest.open();
    expect(await world.resume(thread)).toBe(thread);
    await world.say(thread, "again");
    expect(await world.boundary(2)).toMatchObject({ status: "completed" });
    expect(world.text().at(-1)).toBe("Back");
    expect(await world.pid()).toEqual(before);
  });

  it("leaves a command working, and Claude picks up its result", async () => {
    world = await liveWorld((request): Reply =>
      sentences(request).includes("task-notification") ? { text: ["It ended"] } : waiting("touch ended; echo finished"));
    const thread = await world.start();
    await world.say(thread, "run it");
    await started(world);
    await world.stop(thread);
    expect(world.kinds("turn.boundary")).toMatchObject([{ status: "interrupted" }]);
    expect(existsSync(world.at("work/ended"))).toBe(false);
    go(world);
    await until("the end of the command", () => existsSync(world.at("work/ended")));
    expect(await world.boundary(2)).toMatchObject({ status: "completed" });
    expect(world.text()).toEqual(["It ended"]);
  });

  it("leaves a helper working, and Claude picks up its result", async () => {
    const rest = door();
    world = await liveWorld((request): Reply => {
      if (sentences(request).includes("task-notification")) return { text: ["It ended"] };
      if (request.text.includes("HELP ME")) return waiting("touch ended; echo finished");
      if (request.results.length === 0) return { tool: "Agent", input: { description: "Help", prompt: "HELP ME", subagent_type: "general-purpose" } };
      return request.results.some(({ content }) => JSON.stringify(content).includes("launched")) ? { text: ["Meanwhile", "."], hold: rest.passed } : { text: ["Helped"] };
    });
    const thread = await world.start();
    await world.say(thread, "delegate it");
    await started(world);
    await until("the answer", () => world.text()[0]);
    await world.stop(thread);
    rest.open();
    expect(world.kinds("turn.boundary")).toMatchObject([{ status: "interrupted" }]);
    go(world);
    expect(await world.boundary(2)).toMatchObject({ status: "completed" });
    expect(existsSync(world.at("work/ended"))).toBe(true);
    expect(world.text().at(-1)).toBe("It ended");
  });

  it("says nothing of an interruption when nothing works", async () => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    const thread = await world.start();
    await world.say(thread, "greet me");
    await world.boundary();
    await world.stop(thread);
    expect(world.kinds("turn.boundary")).toHaveLength(1);
  });
});
