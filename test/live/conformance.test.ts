import {
  experimental_formatConformanceReport as format,
  experimental_runBridgeConformance as conformance,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { expect, it } from "vitest";
import { liveWorld } from "./world.js";

it("keeps bb's provider contract", async () => {
  const world = await liveWorld(() => ({ text: ["Hello"] }));
  try {
    const report = await conformance({
      providerId: "claude-live",
      timeoutMs: 20_000,
      transport: { send: world.sendLine, takeMessages: world.takeMessages },
      session: { cwd: world.at("work"), promptInput: [{ type: "text", text: "greet me", mentions: [] }], options: world.options() } as never,
    });
    expect(report.results.filter((result) => result.status === "fail"), format(report)).toEqual([]);
    expect(report.results.filter((result) => result.status === "skipped").map((result) => result.id)).toEqual([]);
  } finally {
    await world.dispose();
  }
});
