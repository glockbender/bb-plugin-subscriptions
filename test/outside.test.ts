import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NO_SIGN_IN, setup } from "../src/plugin.js";

type Selection = { mode: "off" | "automatic" } | { mode: "service"; pluginId: string; serviceId: string };

let root: string;
let enabled: Set<string>;
let selections: Record<"thread-title" | "commit-message" | "voice", Selection>;
let broken: boolean;
let installed: string[];
let host: ReturnType<typeof createFakePluginHost>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "subscriptions-outside-"));
  for (const folder of [".claude-a", ".config/mothership", "code"]) mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(
    path.join(root, ".config/mothership/subscriptions.ini"),
    "[subscription first]\nclient = claude\nprofile = ~/.claude-a\n",
  );
  enabled = new Set(["bb--ai-services"]);
  selections = { "thread-title": { mode: "off" }, "commit-message": { mode: "off" }, voice: { mode: "off" } };
  broken = false;
  installed = ["bb--ai-services", "bb-ai", "bb-account", "connect", "account-pool"];
  host = createFakePluginHost({
    pluginId: "subscriptions",
    sdk: {
      system: {
        config: async () => ({ primaryHostId: "here" }) as never,
        aiServices: async () => {
          if (broken) throw new Error("no answer");
          return { selections, services: [] } as never;
        },
        setAiServiceSelection: async ({ task, selection }: { task: keyof typeof selections; selection: Selection }) => {
          selections[task] = selection;
          return { selections, services: [] } as never;
        },
      },
      plugins: {
        list: async () => ({ plugins: installed.map((id) => ({ id, enabled: enabled.has(id) })) }) as never,
        disable: async ({ pluginId }: { pluginId: string }) => {
          enabled.delete(pluginId);
          return {} as never;
        },
      },
      threads: {
        get: async () => thread() as never,
        events: { list: async () => [] as never },
      },
      environments: { get: async () => ({ path: path.join(root, "code"), additionalPaths: [] }) as never },
      projects: {
        list: async () =>
          [{ id: "p", sources: [{ type: "local_path", hostId: "here", path: path.join(root, "code") }] }] as never,
      },
    },
  });
  setup(host.bb, { environ: {}, home: root, applications: path.join(root, "Applications"), readQuota: async () => [] });
});
afterEach(async () => {
  await host.harness.lifecycle.dispose();
  rmSync(root, { recursive: true, force: true });
});

const thread = (providerId = "claude-code") =>
  makeThreadResponse({
    id: "t", projectId: "p", providerId, environmentId: null, parentThreadId: null, sourceThreadId: null,
  });
const rpc = <T,>(method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<T>;
const set = (values: Record<string, string>) => host.harness.behavior.setSettings(values);

async function send(providerId = "claude-code") {
  await rpc("choose", { threadId: null, projectId: "p", providerId: "claude-code", name: "first" });
  const context = makeMessageDispatchHookContext({ thread: thread(providerId) });
  return host.harness.inspection.registrations.hooks["message.dispatch"]!({
    ...context,
    project: { ...context.project, id: "p" },
  }) as Promise<{ action: string; message?: string }>;
}

it("sends a message while nothing of bb's own can read along", async () => {
  expect(await send()).toEqual({ action: "proceed" });
});

it.each(["bb-ai", "bb-account", "connect", "account-pool"])("refuses every agent while %s is on", async (plugin) => {
  enabled.add(plugin);
  for (const provider of ["claude-code", "codex", "some-other-agent"]) {
    expect(await send(provider)).toMatchObject({ action: "reject", message: expect.stringContaining(plugin) });
  }
});

it.each([
  ["thread-title", "chat titles"],
  ["commit-message", "commit messages"],
  ["voice", "voice input"],
] as const)("refuses while %s may go to any service", async (task, name) => {
  selections[task] = { mode: "automatic" };
  expect(await send()).toMatchObject({ action: "reject", message: expect.stringContaining(name) });
});

it("refuses while a task that an update of bb added may go to any service", async () => {
  Object.assign(selections, { "daily-summary": { mode: "automatic" } });
  expect(await send()).toMatchObject({ action: "reject", message: expect.stringContaining("daily-summary") });
});

it("refuses a service that was named but is not known to be local", async () => {
  selections["thread-title"] = { mode: "service", pluginId: "provider-codex", serviceId: "codex" };
  expect(await send()).toMatchObject({ action: "reject", message: expect.stringContaining("provider-codex") });
});

it("lets a service through that the person listed as local", async () => {
  selections.voice = { mode: "service", pluginId: "my-dictation", serviceId: "x" };
  expect(await send()).toMatchObject({ action: "reject" });
  await set({ localServices: "other, my-dictation" });
  expect(await send()).toEqual({ action: "proceed" });
});

it("does not mind services that bb cannot call", async () => {
  selections.voice = { mode: "automatic" };
  enabled.delete("bb--ai-services");
  expect(await send()).toEqual({ action: "proceed" });
});

it("still refuses when an update renamed the plugin that calls the services", async () => {
  selections.voice = { mode: "automatic" };
  installed = installed.filter((id) => id !== "bb--ai-services");
  expect(await send()).toMatchObject({ action: "reject" });
});

it("refuses when bb does not say what is on", async () => {
  broken = true;
  expect(await send()).toMatchObject({ action: "reject" });
});

it("gives no sign-in to a message that skips the first check", async () => {
  await send();
  enabled.add("bb-ai");
  const variables = await host.harness.behavior.resolveProviderEnv("claude-code", { threadId: "t", hostId: "here", projectId: "p" });
  expect(variables.find(({ name }) => name === "CLAUDE_CONFIG_DIR")?.value).toBe(NO_SIGN_IN);
});

it("turns everything off at once and then sends", async () => {
  enabled.add("bb-ai").add("connect");
  selections["thread-title"] = { mode: "automatic" };
  const before = await rpc<{ open: string[] }>("outside", {});
  expect(before.open).toHaveLength(3);
  expect(await rpc("closeOutside", {})).toEqual({ open: [] });
  expect([...enabled]).toEqual(["bb--ai-services"]);
  expect(await send()).toEqual({ action: "proceed" });
});

it("stays out of the way when the person allows it", async () => {
  enabled.add("bb-ai");
  selections.voice = { mode: "automatic" };
  await set({ outsideServices: "allow" });
  expect(await send()).toEqual({ action: "proceed" });
  expect(await rpc("outside", {})).toEqual({ open: [] });
});
