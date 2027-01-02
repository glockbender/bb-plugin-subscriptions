import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Sdk = BbPluginApi["sdk"];

/** They send chats to getbb.app, open bb to the internet, or run agents on accounts of a pool. */
const PLUGINS = ["bb-ai", "bb-account", "connect", "account-pool"];

const TASKS: Record<string, string> = {
  "thread-title": "chat titles",
  "commit-message": "commit messages",
  voice: "voice input",
};

/**
 * What in bb can pass text of a chat to someone other than the chosen
 * subscription. "Automatic" counts even with no cloud plugin on: bb then takes
 * any service it finds, such as its own use of the default ChatGPT sign-in.
 */
export async function openOutside(sdk: Sdk, local: readonly string[]) {
  const [{ plugins }, { selections }] = await Promise.all([sdk.plugins.list(), sdk.system.aiServices()]);
  const on = PLUGINS.filter((id) => plugins.some((plugin) => plugin.id === id && plugin.enabled));
  // Without its dispatcher bb reports every task as automatic, but calls no service.
  const idle = plugins.some(({ id, enabled }) => id === "bb--ai-services" && !enabled);
  // Every task bb names, so that one added by an update is not missed.
  const loose = (idle ? [] : Object.keys(selections) as (keyof typeof selections)[]).flatMap((task) => {
    const selection = selections[task];
    if (selection.mode === "off") return [];
    if (selection.mode === "service" && local.includes(selection.pluginId)) return [];
    return [{ task, service: selection.mode === "service" ? selection.pluginId : "any service" }];
  });
  return {
    plugins: on,
    tasks: loose.map(({ task }) => task),
    texts: [
      ...on.map((id) => `the plugin ${id} is on`),
      ...loose.map(({ task, service }) => `${TASKS[task] ?? task} may use ${service}`),
    ],
  };
}

export async function closeOutside(sdk: Sdk, local: readonly string[]) {
  const open = await openOutside(sdk, local);
  for (const task of open.tasks) await sdk.system.setAiServiceSelection({ task, selection: { mode: "off" } });
  for (const pluginId of open.plugins) await sdk.plugins.disable({ pluginId });
}
