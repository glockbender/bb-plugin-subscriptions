import { homedir } from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerLiveClaude } from "./src/live/provider.js";
import { setup } from "./src/plugin.js";
import { quotaFromMothership } from "./src/quota.js";

export default function plugin(bb: BbPluginApi): void {
  const home = homedir();
  registerLiveClaude(bb);
  setup(bb, { environ: process.env, home, applications: "/Applications", readQuota: quotaFromMothership(home) });
}
