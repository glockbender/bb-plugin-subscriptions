import { interactionRequestPayloadSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { afterEach, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import type { World } from "./helpers.js";
import { liveWorld } from "./world.js";

let world: World;
afterEach(() => world.dispose());

it("a question of Claude is shown in bb and the answer reaches Claude", async () => {
  const option = (label: string) => ({ label, description: `Take ${label}` });
  world = await liveWorld((request): Reply =>
    request.results.length > 0
      ? { text: ["Thanks"] }
      : { tool: "AskUserQuestion", input: { questions: [
          { question: "Which colour?", header: "Colour", multiSelect: false, options: [option("Red"), option("Blue")] },
          { question: "Which sizes?", header: "Sizes", multiSelect: true, options: [option("S"), option("M"), option("L")] },
        ] } });
  await world.say(await world.start(), "ask me");
  const { id, params } = await world.prompt();
  const payload = interactionRequestPayloadSchema.parse(params.payload);
  expect(payload).toMatchObject({ kind: "user_question", questions: [
    { prompt: "Which colour?", shortLabel: "Colour", multiSelect: false, allowFreeText: true },
    { prompt: "Which sizes?", multiSelect: true, options: [{ label: "S" }, { label: "M" }, { label: "L" }] },
  ] });
  const [colour, sizes] = params.payload.questions;
  world.send({ id, result: { kind: "user_answer", answers: {
    [colour.id]: { selected: [colour.options[1].value] },
    [sizes.id]: { selected: [sizes.options[0].value, sizes.options[2].value], freeText: "and XL" },
  } } });
  await world.boundary();
  const told = JSON.stringify(world.api.requests[1]!.results);
  expect(told).toMatch(/Which colour\?.*Blue/);
  expect(told).toMatch(/Which sizes\?.*S, L.*and XL/);
  expect(world.text()).toEqual(["Thanks"]);
});
