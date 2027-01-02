// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

afterEach(cleanup);

it("shows an unverified Codex sign-in without asking for consent", async () => {
  const app = await loadPluginApp(() => import("../app"));
  const loginWarning = "Could not verify the Codex sign-in.";
  const slot = renderSlot(app.composerCustomizations[0]!.banners!.find(({ id }) => id === "warning") as never, {} as never, {
    rpc: { state: () => ({ warning: [], refusal: null, loginWarning }) },
    context: { projectId: "p", threadId: "t" },
    composer: { selection: { providerId: "codex" } },
  } as never);
  await slot.findByText(loginWarning);
  expect(slot.queryByText("Continue anyway")).toBeNull();
});
