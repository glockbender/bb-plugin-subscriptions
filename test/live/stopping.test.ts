import { appendFileSync, existsSync, readFileSync } from "node:fs";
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

  it("ends a turn in bb whose end got lost on the way", async () => {
    world = await liveWorld(() => ({ text: ["Hello"] }));
    const thread = await world.start();
    await world.say(thread, "first");
    await world.boundary();
    appendFileSync(world.at(`data/threads/${thread}/out`), '{"kind":"turn"}\n');
    await until("the turn", () => world.kinds("turn.open")[1]);
    await world.stop(thread);
    expect(await world.boundary(2)).toMatchObject({ status: "interrupted" });
    await world.say(thread, "second");
    expect(await world.boundary(3)).toMatchObject({ status: "completed" });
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

  it("stops one helper from bb's list of background tasks, and Claude learns of it with the next message", async () => {
    world = await liveWorld((request): Reply => {
      if (request.text.includes("HELP ME")) return request.results.length === 0 ? waiting("touch ended; echo finished") : { text: ["Helped"] };
      if (request.text.includes("go on")) return { text: ["Going on"] };
      if (request.results.length === 0) return { tool: "Agent", input: { description: "Help", prompt: "HELP ME", subagent_type: "general-purpose" } };
      return { text: ["Meanwhile"] };
    });
    const thread = await world.start();
    await world.say(thread, "delegate it");
    await started(world);
    await world.boundary();
    const tasks = () => world.deltas().flatMap((delta) => ("item" in delta && delta.item?.type === "backgroundTask" ? [delta.item] : []));
    expect(tasks()).toMatchObject([{ description: "Help", taskType: "local_agent", taskStatus: "running", stoppable: true }]);
    await world.request("thread/backgroundTask/stop", { threadId: "one", providerThreadId: thread, familyId: tasks()[0]!.familyId });
    await until("the end of the helper", () => tasks()[1]);
    expect(tasks()[1]).toMatchObject({ status: "interrupted", taskStatus: "stopped" });
    const before = world.api.requests.length;
    go(world);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(world.api.requests.length, "stopping a helper costs no request").toBe(before);
    expect(world.kinds("turn.open"), "nor is it a turn in bb").toHaveLength(1);
    world.restart();
    await world.resume(thread);
    await world.say(thread, "go on");
    await world.boundary();
    expect(world.api.requests.length, "the helper does not come back with the session").toBe(before + 1);
    expect(sentences(world.api.requests.at(-1)!)).toContain(JSON.stringify('The user stopped the helper "Help"').slice(1, -1));
  });

  it("never takes a message of the person with the report of a stopped helper", async () => {
    world = await liveWorld((request): Reply => {
      if (request.text.includes("HELP ME")) return waiting();
      if (request.text.includes("question")) return { text: ["Answer"] };
      return request.results.length === 0 ? { tool: "Agent", input: { description: "Help", prompt: "HELP ME", subagent_type: "general-purpose" } } : { text: ["Meanwhile"] };
    });
    const thread = await world.start();
    await world.say(thread, "delegate it");
    await started(world);
    await world.boundary();
    const familyId = world.deltas().find((delta) => delta.item?.type === "backgroundTask")!.item.familyId;
    await Promise.all([world.request("thread/backgroundTask/stop", { threadId: "one", providerThreadId: thread, familyId }), world.say(thread, "question")]);
    await until("the answer", () => world.text().includes("Answer"));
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

// Claude Code puts off a reload to the end of the turn, just when the module has to tell bb about that end.
it.each(["completed", "interrupted"])("bb learns that a turn was %s when the module reloads at its end", async (status) => {
  const rest = door();
  world = await liveWorld(() => ({ text: ["One", "Two"], hold: rest.passed }));
  const thread = await world.start();
  await world.say(thread, "first");
  await until("the first part", () => world.text()[0]);
  const ready = () => readFileSync(world.at(`data/threads/${thread}/out`), "utf8").match(/"kind":"ready"/g)?.length ?? 0;
  const before = ready();
  appendFileSync(world.at("data/claude-plugin/hooks/register.ts"), "\n// Changed during an answer.\n");
  if (status === "interrupted") await world.stop(thread);
  rest.open();
  expect(await world.boundary()).toMatchObject({ status });
  await until("the module to reconnect", () => ready() > before);
  await world.say(thread, "second");
  expect(await world.boundary(2)).toMatchObject({ status: "completed" });
  expect(world.api.requests).toHaveLength(2);
});

it("Stop ends a turn whose end was lost in a reload", async () => {
  world = await liveWorld(() => ({ text: ["Hello"] }));
  const thread = await world.start();
  await world.say(thread, "first");
  await world.boundary();
  const out = world.at(`data/threads/${thread}/out`);
  appendFileSync(out, '{"kind":"turn","id":"over"}\n');
  const ready = () => readFileSync(out, "utf8").match(/"kind":"ready"/g)?.length ?? 0;
  const before = ready();
  appendFileSync(world.at("data/claude-plugin/hooks/register.ts"), "\n// Changed.\n");
  await until("the module to reconnect", () => ready() > before);
  await world.stop(thread);
  expect(await world.boundary(2)).toMatchObject({ status: "interrupted" });
});
