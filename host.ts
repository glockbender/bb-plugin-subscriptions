import { experimental_defineProviderBridge } from "@get-bb/plugin-sdk/provider-bridge";
import { createLiveBridge } from "./src/live/bridge.js";

let bridge: ReturnType<typeof createLiveBridge> | undefined;

export const experimental_providerBridge = experimental_defineProviderBridge({
  start: ({ dataDir }) => {
    bridge = createLiveBridge({ dataDir, write: (line) => process.stdout.write(line.endsWith("\n") ? line : `${line}\n`) });
  },
  handleLine: (line) => bridge!.handleLine(line),
  onClose: () => bridge?.close(),
  onSigterm: () => bridge?.close(),
  onSigint: () => bridge?.close(),
});
