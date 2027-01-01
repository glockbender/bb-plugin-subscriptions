import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import { go, waiting, type World } from "./helpers.js";
import { liveWorld, until } from "./world.js";

let world: World;
afterEach(() => world.dispose());

describe("a command", () => {
  it("is shown while it runs, then with its result", async () => {
    world = await liveWorld((request): Reply => (request.results.length === 0 ? waiting() : { text: ["Done"] }));
    await world.say(await world.start(), "run it");
    const open = await until("the command", () => world.kinds("item.open")[0]);
    expect(open.item).toMatchObject({ type: "command", command: expect.stringContaining("echo finished"), cwd: world.at("work") });
    expect(world.kinds("item.close")).toEqual([]);
    go(world);
    await world.boundary();
    expect(world.kinds("item.close")).toMatchObject([{ key: open.key, status: "completed", aggregatedOutput: expect.stringContaining("finished") }]);
    expect(world.text()).toEqual(["Done"]);
  });

  it("is shown as failed when it fails", async () => {
    world = await liveWorld((request): Reply =>
      request.results.length === 0 ? { tool: "Bash", input: { command: "echo broken; false", description: "Fail" } } : { text: ["Sad"] });
    await world.say(await world.start(), "run it");
    await world.boundary();
    expect(world.kinds("item.close")).toMatchObject([{ status: "failed", aggregatedOutput: expect.stringContaining("broken") }]);
  });
});
