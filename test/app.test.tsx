// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { State } from "../src/contract";

const STATE: State = {
  fatal: null, chosen: "first", locked: false, warning: [], refused: false, refusal: null,
  subscriptions: [
    { name: "first", purpose: "trial", left: 40, resetsAt: null, problems: [], selectable: true },
    { name: "second", purpose: "", left: null, resetsAt: null, problems: ["kept away"], selectable: false },
    { name: "third", purpose: "", left: 9, resetsAt: null, problems: [], selectable: true },
  ],
};

async function render(region: "actions" | "banners", state: State, threadId: string | null = "t") {
  const app = await loadPluginApp(() => import("../app"));
  const calls: [string, unknown][] = [];
  const answer = (method: string, result: unknown) => (input: unknown) => {
    calls.push([method, input]);
    return result;
  };
  const slot = renderSlot(app.composerCustomizations[0]![region]![0] as never, {} as never, {
    rpc: {
      state: () => state,
      choose: answer("choose", { ok: true }),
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
