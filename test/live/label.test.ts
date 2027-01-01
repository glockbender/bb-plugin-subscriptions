import { afterEach, expect, it } from "vitest";
import type { World } from "./helpers.js";
import { liveWorld } from "./world.js";

let world: World;
afterEach(() => world.dispose());

it("Anthropic sees an ordinary Claude Code session whose requests share their beginning", async () => {
  // bb may itself be started from a Claude session, and these would pass its label on.
  world = await liveWorld(() => ({ text: ["Hello"] }), { env: {
    CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_CODE_SESSION_ID: "11111111-1111-4111-8111-111111111111", CLAUDE_CODE_CHILD_SESSION: "1",
  } });
  const thread = await world.start();
  await world.say(thread, "one");
  await world.boundary();
  await world.say(thread, "two");
  await world.boundary(2);
  expect(world.api.requests.map(({ entrypoint }) => entrypoint)).toEqual(["cli", "cli"]);
  const [first, second] = world.api.requests.map(({ body }) => body);
  expect(second!.tools).toEqual(first!.tools);
  // Only the billing line of the system prompt may differ: it is not part of the cached beginning.
  const system = (body: typeof first) => (body!.system as { text: string }[]).filter(({ text }) => !text.startsWith("x-anthropic-billing-header"));
  expect(system(second)).toEqual(system(first));
  const plain = (body: typeof first) => body!.messages.map(({ role, content }) => [role, typeof content === "string" ? content : content.map(({ text }) => text)].flat(2));
  expect(plain(second).slice(0, first!.messages.length)).toEqual(plain(first));
});
