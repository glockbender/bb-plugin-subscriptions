import { afterEach, describe, expect, it } from "vitest";
import { sentences, type World } from "./helpers.js";
import { liveWorld } from "./world.js";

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
