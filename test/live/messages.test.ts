import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { go, sentences, waiting, type World } from "./helpers.js";
import { door, liveWorld, until } from "./world.js";

let world: World;
afterEach(() => world.dispose());

describe("a message sent while Claude works", () => {
  it("joins the turn after the command under way", async () => {
    world = await liveWorld((request): Reply => (request.results.length === 0 ? waiting() : { text: ["Both done"] }));
    const thread = await world.start();
    await world.say(thread, "run it");
    await until("the command", () => world.kinds("item.open")[0]);
    await world.steer(thread, "and be brief");
    go(world);
    await world.boundary();
    expect(world.api.requests).toHaveLength(2);
    expect(sentences(world.api.requests[1]!)).toContain("and be brief");
    expect(world.kinds("turn.open")).toHaveLength(1);
    expect(world.kinds("input.accepted")).toHaveLength(2);
  });

  it("waits for the end of an answer that is being written", async () => {
    const rest = door();
    world = await liveWorld((request): Reply =>
      request.body.messages.length > 2 && request.text.includes("second") ? { text: ["Two"] } : { text: ["One", "."], hold: rest.passed });
    const thread = await world.start();
    await world.say(thread, "first");
    await until("the answer", () => world.text()[0]);
    await world.steer(thread, "second");
    rest.open();
    await until("the second answer", () => world.text().includes("Two"));
    await until("both messages", () => world.kinds("input.accepted").length === 2);
  });
});
