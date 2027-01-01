import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { LIVE_CLAUDE } from "../contract.js";
import { EFFORTS, MODELS } from "./models.js";

/** Tells bb of the agent whose threads are live Claude Code sessions. The bridge itself is in host.ts. */
export function registerLiveClaude(bb: BbPluginApi): void {
  bb.providers.register({
    id: LIVE_CLAUDE,
    displayName: "Claude (live session)",
    icon: "Zap",
    strings: {
      signInHint: "Run `claude` on the machine to sign in.",
      expiredHint: "Your Claude session expired. Run `claude`, then try again.",
      installUrl: "https://claude.com/claude-code",
      brandPrefix: "Claude ",
      planModeCopy: "Plan mode is not supported here.",
      iconTint: { light: "#D97757", dark: "#D97757" },
    },
    maintenance: { health: false, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: EFFORTS.map(({ id }) => id),
    },
    reasoningLevels: [...EFFORTS],
    composerActions: [],
    models: { fallback: MODELS },
  });
}
