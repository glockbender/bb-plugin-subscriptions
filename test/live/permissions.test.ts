import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "./fake-anthropic.js";
import type { World } from "./helpers.js";
import { DENY, FULL, liveWorld } from "./world.js";

let world: World;
afterEach(() => world.dispose());

/** Claude Code asks before this command in every mode but full access: it cannot check a group in parentheses. */
const command = "echo made > made; (exit 0)";
const wantsCommand = () =>
  liveWorld((request): Reply =>
    request.results.length === 0 ? { tool: "Bash", input: { command, description: "Make" } } : { text: ["Done"] });
const made = () => existsSync(world.at("work/made"));
const settings = (change: object) => {
  const file = world.at("config/settings.json");
  writeFileSync(file, JSON.stringify({ ...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}), ...change }));
};

describe("a command that needs permission", () => {
  it("waits for the person and runs after a yes", async () => {
    world = await wantsCommand();
    const thread = await world.start();
    await world.say(thread, "make it");
    const { id, params } = await world.prompt();
    // The whole form, as bb's own schema is not in the SDK: pendingInteractionPayloadSchema in packages/domain of bb 0.52.1.
    expect(params).toEqual({
      threadId: "one", providerThreadId: thread, turnId: null,
      payload: {
        kind: "approval", reason: null, availableDecisions: ["allow_once", "deny"],
        subject: {
          kind: "command", itemId: world.kinds("item.open")[0]!.key.providerItemId, command, cwd: world.at("work"),
          actions: [{ type: "unknown", command }], sessionGrant: null,
        },
      },
    });
    expect(made()).toBe(false);
    world.send({ id, result: { decision: "allow_once" } });
    await world.boundary();
    expect(made()).toBe(true);
    expect(world.text()).toEqual(["Done"]);
    expect(world.kinds("item.open").filter(({ item }) => item.type === "command")).toHaveLength(1);
  });

  it("is asked about under its own id, also when Claude's answer goes on after the call", async () => {
    world = await liveWorld((request): Reply =>
      request.results.length === 0
        ? { tool: "Bash", input: { command, description: "Make" }, hold: new Promise((resolve) => setTimeout(resolve, 4_000)) }
        : { text: ["Done"] });
    await world.say(await world.start(), "make it");
    const { id, params } = await world.prompt();
    expect(params.payload.subject.itemId).toMatch(/^toolu_/);
    world.send({ id, result: { decision: "allow_once" } });
    await world.boundary();
    expect(world.kinds("item.open").filter(({ item }) => item.type === "command")).toHaveLength(1);
  });

  it("does not run after a no, and Claude goes on", async () => {
    world = await wantsCommand();
    await world.say(await world.start(), "make it");
    world.send({ id: (await world.prompt()).id, result: { decision: "deny" } });
    await world.boundary();
    expect(made()).toBe(false);
    expect(world.text()).toEqual(["Done"]);
  });

  // Claude Code passes such a text on in CI and refuses it on a Mac that an organization manages.
  it.each([
    ["in pieces", ["I did not run ", "echo made", " > made; ", "(exit 0)", "."]],
    ["in one piece", [`I did not run ${command}.`]],
  ])("ends the turn after a no when Claude's answer repeats the command %s", async (_how, text) => {
    world = await liveWorld((request): Reply =>
      request.text.includes("again") ? { text: ["Back"] }
      : request.results.length === 0 ? { tool: "Bash", input: { command, description: "Make" } } : { text });
    const thread = await world.start();
    await world.say(thread, "make it");
    world.send({ id: (await world.prompt()).id, result: { decision: "deny" } });
    expect(await world.boundary()).toMatchObject({ status: "completed" });
    expect(made()).toBe(false);
    expect([`I did not run ${command}.`, "[A part that repeats a call you did not allow is not shown here.]"]).toContain(world.text().join(""));
    await world.say(thread, "again");
    expect(await world.boundary(2)).toMatchObject({ status: "completed" });
    expect(world.text().at(-1)).toBe("Back");
  });

  it("does not run when bb cannot ask", async () => {
    world = await wantsCommand();
    await world.say(await world.start("one", DENY), "make it", DENY);
    await world.boundary();
    expect(made()).toBe(false);
    expect(world.messages.filter(({ method }) => method === "interaction/request")).toEqual([]);
  });

  it("does not run when the turn is stopped instead", async () => {
    world = await wantsCommand();
    const thread = await world.start();
    await world.say(thread, "make it");
    await world.prompt();
    await world.stop(thread);
    expect(world.kinds("turn.boundary")).toMatchObject([{ status: "interrupted" }]);
    expect(made()).toBe(false);
  });
});

describe("full access", () => {
  it("runs the command without asking", async () => {
    world = await wantsCommand();
    settings({ skipDangerousModePermissionPrompt: true });
    await world.say(await world.start("one", FULL), "make it", FULL);
    await world.boundary();
    expect(made()).toBe(true);
  });

  it("does not lift a deny rule", async () => {
    world = await wantsCommand();
    settings({ skipDangerousModePermissionPrompt: true, permissions: { deny: ["Bash"] } });
    await world.say(await world.start("one", FULL), "make it", FULL);
    await world.boundary();
    expect(made()).toBe(false);
  });

  it("is not given to a thread that was started without it", async () => {
    world = await wantsCommand();
    const thread = await world.start();
    await expect(world.say(thread, "make it", FULL)).rejects.toThrow("Start a new thread");
  });
});
