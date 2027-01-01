import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** bb's build reads `with { type: "text" }`; vite needs to be told. */
const sessionPluginAsText = {
  name: "session-plugin-as-text",
  enforce: "pre" as const,
  transform: (code: string, id: string) =>
    /claude-plugin\/hooks\/register\.ts$/.test(id) ? `export default ${JSON.stringify(code)}` : undefined,
};

const live = "test/live/**/*.test.ts";

export default defineConfig({
  plugins: [sessionPluginAsText],
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    include: ["test/**/*.test.{ts,tsx}"],
    // These start the real Claude Code, so they run on their own: `npm run test:live`.
    exclude: process.env.LIVE ? ["test/*.test.{ts,tsx}"] : [live],
    ...(process.env.LIVE ? { testTimeout: process.env.CI ? 90_000 : 45_000, hookTimeout: 30_000, maxWorkers: process.env.CI ? 2 : 4 } : {}),
  },
});
