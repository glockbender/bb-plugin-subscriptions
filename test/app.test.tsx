// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { State } from "../src/contract";

const STATE: State = {
  fatal: null, chosen: "first", locked: false, movable: false, warning: [], refused: false, refusal: null,
  subscriptions: [
    { name: "first", purpose: "trial", left: 40, resetsAt: null, problems: [], folderRules: true, selectable: true },
    { name: "second", purpose: "", left: null, resetsAt: null, problems: ["kept away"], folderRules: true, selectable: false },
    { name: "third", purpose: "", left: 9, resetsAt: null, problems: [], folderRules: true, selectable: true },
  ],
};

async function render(region: "actions" | "banners", state: State, threadId: string | null = "t") {
  const app = await loadPluginApp(() => import("../app"));
  const calls: [string, unknown][] = [];
  const answer = (method: string, result: unknown) => (input: unknown) => {
    calls.push([method, input]);
    return result;
  };
  const slot = renderSlot(app.composerCustomizations[0]![region]!.find(({ id }) => id !== "outside") as never, {} as never, {
    rpc: {
      state: () => state,
      choose: answer("choose", { ok: true }),
      move: answer("move", { ok: true }),
      ignoreWarning: answer("ignoreWarning", { ok: true }),
    },
    context: { projectId: "p", threadId },
    composer: { selection: { providerId: "claude-code" } as never },
  } as never);
  return { slot, calls };
}
afterEach(cleanup);

it("shows the subscription and its quota, and chooses another one", async () => {
  const { slot, calls } = await render("actions", STATE);
  fireEvent.click(await slot.findByText(/first · 40%/));
  const third = (await slot.findByText("third")).closest("button")!;
  expect(slot.getByText("second").closest("button")!.disabled).toBe(true);
  fireEvent.click(third);
  await waitFor(() =>
    expect(calls).toEqual([
      ["choose", { threadId: "t", projectId: "p", providerId: "claude-code", name: "third" }],
    ]),
  );
});

it("lets nobody change a thread that already ran", async () => {
  const { slot } = await render("actions", { ...STATE, locked: true });
  fireEvent.click(await slot.findByText(/first · 40%/));
  expect((await slot.findByText("third")).closest("button")!.disabled).toBe(true);
});

it("moves a thread only after a second, explicit yes", async () => {
  const { slot, calls } = await render("actions", { ...STATE, locked: true, movable: true });
  fireEvent.click(await slot.findByText(/first · 40%/));
  const third = (await slot.findByText("third")).closest("button")!;
  expect(slot.getByText("first").closest("button")!.disabled).toBe(true);
  fireEvent.click(third);
  await slot.findByText("Move this thread to third?");
  await slot.findByText(/whole conversation.*account of third.*copy stays with first/);
  await slot.findByText(/9% left/);
  expect(calls).toEqual([]);
  fireEvent.click(slot.getByText("Move the thread"));
  await waitFor(() => expect(calls).toEqual([["move", { threadId: "t", name: "third" }]]));
});

it("says before a move which rule it breaks, or that there is none to break", async () => {
  const [first, second, third] = STATE.subscriptions;
  const { slot } = await render("actions", {
    ...STATE, locked: true, movable: true,
    subscriptions: [first!, { ...second!, selectable: true }, { ...third!, folderRules: false }],
  });
  fireEvent.click(await slot.findByText(/first · 40%/));
  fireEvent.click((await slot.findByText("second")).closest("button")!);
  await slot.findByText("Move this thread to second?");
  await slot.findByText("kept away");
  expect(slot.queryByText(/no folder rules/)).toBeNull();
  fireEvent.click(slot.getByText("Back"));
  fireEvent.click((await slot.findByText("third")).closest("button")!);
  await slot.findByText(/no folder rules for third/);
});

it("opens the warning by itself and sends the answer", async () => {
  const { slot, calls } = await render("banners", { ...STATE, warning: ["4% left"] });
  fireEvent.click(await slot.findByText("Continue anyway"));
  await waitFor(() => expect(calls).toEqual([["ignoreWarning", { threadId: "t" }]]));
});

it("does not say that a refused message is waiting", async () => {
  const { slot } = await render("banners", { ...STATE, warning: ["4% left"], refused: true });
  await slot.findByText("The message was not sent");
  await slot.findByText(/then send it again/);
  expect(slot.queryByText(/is waiting/)).toBeNull();
});

it("says why a turn was given no sign-in", async () => {
  const { slot } = await render("banners", { ...STATE, refusal: "the file is broken." });
  await slot.findByText(/Not started: the file is broken/);
});

async function renderOutside(answers: { open: string[] }[], closing?: () => { open: string[] }) {
  const app = await loadPluginApp(() => import("../app"));
  let closed = 0;
  const slot = renderSlot(app.composerCustomizations[0]!.banners!.find(({ id }) => id === "outside") as never, {} as never, {
    rpc: {
      outside: () => answers.length > 1 ? answers.shift() : answers[0],
      closeOutside: () => (closed++, closing?.() ?? { open: [] }),
    },
    context: { projectId: "p", threadId: null },
    composer: { selection: { providerId: "an-agent-without-subscriptions" } as never },
  } as never);
  return { slot, closed: () => closed };
}

it("names what can read along, for every agent, and turns it off on request", async () => {
  const { slot, closed } = await renderOutside([{ open: ["the plugin bb-ai is on", "chat titles may use any service"] }]);
  await slot.findByText(/bb-ai is on/);
  slot.getByText(/chat titles may use any service/);
  expect(closed()).toBe(0);
  fireEvent.click(slot.getByText("Turn them off"));
  await waitFor(() => expect(slot.queryByRole("alert")).toBeNull());
  expect(closed()).toBe(1);
});

it("shows nothing while nothing can read along", async () => {
  const { slot } = await renderOutside([{ open: [] }]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slot.queryByRole("alert")).toBeNull();
});

it("keeps the warning and says why when turning it off fails", async () => {
  const { slot } = await renderOutside([{ open: ["the plugin connect is on"] }], () => {
    throw new Error("bb did not answer");
  });
  fireEvent.click(await slot.findByText("Turn them off"));
  await slot.findByText(/bb did not answer/);
  slot.getByText(/connect is on/);
});
