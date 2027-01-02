import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  BookError, folderOf, loadBook, settingsFile, type Client, type Subscription,
} from "./book.js";
import { CLAUDE_PROGRAM, desktopClaude, desktopCodex } from "./program.js";
import { CHANGED, clientOf, LIVE_CLAUDE, rpcContract, type State } from "./contract.js";
import { folderRefusal, hasFolderRules } from "./folders.js";
import { copyHistory, HistoryError } from "./history.js";
import { codexLogin } from "./login.js";
import { closeOutside, openOutside } from "./outside.js";
import { absence, resolved, sameFolder } from "./paths.js";
import { cachedQuota, type ReadQuota } from "./quota.js";

type Kind = "folder" | "quota";
type Issue = { kind: Kind; text: string };
type ThreadRecord = {
  subscription: string;
  client: Client;
  /** Where the thread's history is. A file edited later must not lead it elsewhere. */
  folder: string;
  /** Older records only saved the folder. Empty selects the client's default sign-in. */
  profile?: string;
  /** Set once an agent may have written history there. */
  locked: boolean;
  /** The history began on another account, and the user agreed to continue it here. */
  moved: boolean;
  /** Warnings the user waved through; they stay so for the life of the thread. */
  ignored: Kind[];
  warning: Issue[];
  /** The warning came with a refused turn: no message waits, and nobody has seen it yet. */
  refused: boolean;
};

export type Dependencies = {
  environ: NodeJS.ProcessEnv;
  home: string;
  /** Where the desktop apps are. */
  applications: string;
  readQuota: ReadQuota;
};

/** A reason to refuse that the user is meant to read. */
class Refusal extends Error {}

// The first answer about a Claude subscription takes six to seven seconds, and bb
// gives the checkpoint ten. Folder rules are judged at the same time.
const QUOTA_WAIT_MILLISECONDS = 8_000;
// bb 0.52 drops an answer that takes five seconds and starts the client on the
// default sign-in, so the second check answers for itself before that.
const ENVIRONMENT_DEADLINE_MILLISECONDS = 4_000;
const ENVIRONMENT_QUOTA_WAIT_MILLISECONDS = 1_500;
/**
 * The profile folder of a refused turn. bb 0.52 treats an error from the plugin
 * as "nothing to add" and would use the default sign-in; in a folder that cannot
 * exist both clients say that nobody is signed in.
 */
export const NO_SIGN_IN = "/dev/null/refused";
const DETAILS_WAIT_MILLISECONDS = 20_000;
const REASON_LENGTH = 200;

const threadKey = (id: string) => `thread:${id}`;
const refusalKey = (id: string) => `refusal:${id}`;
const choiceKey = (projectId: string | null, client: Client) =>
  `choice:${projectId ?? "none"}:${client}`;

type ThreadFacts = {
  id: string;
  projectId: string;
  parentThreadId: string | null;
  sourceThreadId: string | null;
};
type Folders = { path: string | null; additionalPaths: { path: string }[] };

const PROFILE_VARIABLE = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" } as const;
/** An edit prepares its turn this long at most; normally the end of the turn comes first. */
const STARTING_MILLISECONDS = 60_000;

export function setup(bb: BbPluginApi, { environ, home, applications, readQuota }: Dependencies): void {
  const kv = bb.storage.kv;
  const quotas = cachedQuota(readQuota, (message) => bb.log.warn(message));
  const login = codexLogin(applications, home, environ.PATH);
  const keyRefusal = (name: string) => `${name} uses an API key. Sign in to Codex with ChatGPT.`;
  const unverified = "Could not verify the Codex sign-in. API charges may apply.";
  const settings = bb.settings.define({
    folderLimit: {
      type: "select",
      label: "Folder rules",
      description:
        "What happens when the settings file keeps a subscription away from the project's folder.",
      options: ["hard", "soft"],
      experimental_optionLabels: { hard: "Refuse", soft: "Warn, and let me continue" },
      default: "hard",
    },
    quotaLimit: {
      type: "select",
      label: "Low quota",
      description: "What happens when less is left than the subscription's quota_stop.",
      options: ["hard", "soft"],
      experimental_optionLabels: { hard: "Refuse", soft: "Warn, and let me continue" },
      default: "soft",
    },
    outsideServices: {
      type: "select",
      label: "Services outside your subscriptions",
      description:
        "What happens while bb's cloud, remote access, account pool, or a service for titles, commit messages or voice can receive text of your chats.",
      options: ["refuse", "allow"],
      experimental_optionLabels: { refuse: "Refuse every message", allow: "Allow them" },
      default: "refuse",
    },
    localServices: {
      type: "string",
      label: "Services on this computer",
      description: "IDs of plugins whose titles, commit messages or voice input stay on this computer, separated by commas.",
      default: "",
    },
  });

  /** What can read along now. Null when the person allows it. */
  async function outside() {
    const { outsideServices, localServices } = await settings.get();
    if (outsideServices === "allow") return null;
    const local = localServices.split(",").map((id) => id.trim());
    return { local, ...(await openOutside(bb.sdk, local)) };
  }

  async function requireNothingOutside() {
    const texts = (await outside())?.texts ?? [];
    if (texts.length === 0) return;
    bb.realtime.publish(CHANGED, { threadId: null });
    throw new Refusal(
      `Text of this chat could leave your subscriptions: ${texts.join("; ")}. ` +
      "Turn this off above the message box, or allow it in the settings of the Subscriptions plugin.",
    );
  }

  async function isHard(kind: Kind): Promise<boolean> {
    const { folderLimit, quotaLimit } = await settings.get();
    // Anything but an explicit "soft" refuses.
    return (kind === "folder" ? folderLimit : quotaLimit) !== "soft";
  }

  async function book(client: Client): Promise<Subscription[]> {
    const file = settingsFile(environ, home);
    let found: Subscription[] | null;
    try {
      found = await loadBook(file, home);
    } catch (error) {
      if (!(error instanceof BookError)) throw error;
      throw new Refusal(`The subscriptions file cannot be used. ${error.message}`);
    }
    if (found === null) throw new Refusal(`There is no subscriptions file at ${file}.`);
    const own = found.filter((subscription) => subscription.client === client);
    if (own.length === 0) throw new Refusal(`${file} has no ${client} subscription.`);
    return own;
  }

  const turns = new Map<string, Promise<unknown>>();
  /**
   * Changes a thread's record as it is now, one change at a time. A check takes
   * seconds, and what it read at its start may be old: writing that back could
   * unlock a thread that has begun, or undo a choice.
   */
  function change<T>(
    threadId: string,
    step: (current: ThreadRecord | null) => Promise<{ next: ThreadRecord | null; result: T }>,
  ): Promise<T> {
    const run = async () => {
      const current = (await kv.get<ThreadRecord>(threadKey(threadId))) ?? null;
      const { next, result } = await step(current);
      if (next !== null) {
        await kv.set(threadKey(threadId), next);
        bb.realtime.publish(CHANGED, { threadId });
      }
      return result;
    };
    const mine = (turns.get(threadId) ?? Promise.resolve()).then(run, run);
    turns.set(threadId, mine);
    const clean = () => {
      if (turns.get(threadId) === mine) turns.delete(threadId);
    };
    mine.then(clean, clean);
    return mine;
  }

  /** The record to build on: the current one, if it is still for the checked subscription. */
  function stillFor(checked: ThreadRecord, current: ThreadRecord | null): ThreadRecord {
    if (current === null || current.client !== checked.client) return checked;
    if (current.subscription !== checked.subscription ||
        (current.profile !== undefined &&
          (current.profile !== checked.profile || current.folder !== checked.folder))) {
      throw new Refusal("The subscription changed during the check. Send the message again.");
    }
    return { ...current, profile: checked.profile, folder: checked.folder };
  }

  async function setRefusal(threadId: string, text: string | null): Promise<void> {
    const before = (await kv.get<string>(refusalKey(threadId))) ?? null;
    if (before === text) return;
    if (text === null) await kv.delete(refusalKey(threadId));
    else await kv.set(refusalKey(threadId), text);
    bb.realtime.publish(CHANGED, { threadId });
  }

  const newRecord = async (subscription: Subscription): Promise<ThreadRecord> => ({
    subscription: subscription.name,
    client: subscription.client,
    folder: await resolved(folderOf(subscription, home)),
    profile: subscription.profile,
    locked: false,
    moved: false,
    ignored: [],
    warning: [],
    refused: false,
  });

  /**
   * bb asks for the environment before it shows the thread as active, and for an
   * edit some time before. Until then only the plugin knows that a turn begins.
   */
  const admitted = new Map<string, { at: number; first: boolean }>();
  const isStarting = (threadId: string) =>
    Date.now() - (admitted.get(threadId)?.at ?? -Infinity) < STARTING_MILLISECONDS;

  /** The Claude or Codex session bb would continue; after "clear context" it begins a new one. */
  async function sessionOf(threadId: string): Promise<{ id: string | null; cleared: boolean }> {
    if (threadId === "") return { id: null, cleared: false };
    const latest = { threadId, order: "desc" } as const;
    const [[identity], operations] = await Promise.all([
      bb.sdk.threads.events.list({ ...latest, types: ["thread/identity"], limit: 1 }),
      bb.sdk.threads.events.list({ ...latest, types: ["system/operation"], limit: 100 }),
    ]);
    const clear = operations.find(
      (event) =>
        event.type === "system/operation" &&
        event.data.operation === "context_clear" &&
        event.data.status === "completed",
    );
    const cleared = clear !== undefined && clear.seq > (identity?.seq ?? 0);
    return {
      id: identity?.type === "thread/identity" && !cleared ? identity.data.providerThreadId : null,
      cleared,
    };
  }
  const hasRun = async (threadId: string) => (await sessionOf(threadId)).id !== null;

  /** The thread's own record, or the one it would get now; null when somebody has to choose. */
  async function recordFor(
    thread: ThreadFacts,
    client: Client,
    all: Subscription[],
  ): Promise<ThreadRecord | null> {
    const own = await kv.get<ThreadRecord>(threadKey(thread.id));
    if (own !== undefined && own !== null && own.client === client) {
      if (isStarting(thread.id)) return own;
      const session = await sessionOf(thread.id);
      if (session.cleared) return { ...own, locked: false, moved: false };
      // An identity can arrive after bb reports a failed start.
      return session.id === null ? own : { ...own, locked: true };
    }
    // A fork continues the history of its source, which lies in that folder.
    if (thread.sourceThreadId !== null) {
      const source = await kv.get<ThreadRecord>(threadKey(thread.sourceThreadId));
      if (source?.client === client) {
        return { ...source, locked: true, ignored: [], warning: [], refused: false };
      }
    }
    // The history lies in a folder the plugin does not know, so the project's
    // choice would be a guess that hides it.
    if (thread.sourceThreadId !== null || (await hasRun(thread.id))) return null;
    if (thread.parentThreadId !== null) {
      const parent = await kv.get<ThreadRecord>(threadKey(thread.parentThreadId));
      if (parent?.client === client) {
        // The same quota, so one answer is enough; the folder may be another one.
        const ignored = parent.ignored.filter((kind) => kind === "quota");
        return { ...parent, locked: false, moved: false, ignored, warning: [], refused: false };
      }
    }
    const name = await kv.get<string>(choiceKey(thread.projectId, client));
    const chosen = all.find((subscription) => subscription.name === name);
    return chosen === undefined ? null : newRecord(chosen);
  }

  async function subscriptionOf(
    record: ThreadRecord | null,
    client: Client,
    all: Subscription[],
  ): Promise<Subscription> {
    if (record === null) {
      throw new Refusal(
        `No ${client} subscription is chosen. Choose one below the message box; ` +
          "a thread that has run before needs the one that holds its history.",
      );
    }
    const found = all.find((subscription) => subscription.name === record.subscription);
    if (found === undefined) {
      throw new Refusal(
        `This thread runs on ${record.subscription}, which the subscriptions file no longer has.`,
      );
    }
    const folder = folderOf(found, home);
    const destination = await resolved(folder);
    // Resolving both paths again would follow a replacement link twice.
    const unchanged = record.profile === undefined
      ? await sameFolder(folder, record.folder)
      : record.profile === found.profile && record.folder === destination;
    if (!unchanged) {
      throw new Refusal(
        `The profile folder of ${found.name} changed after this thread chose it, ` +
          "and the thread's history is in the old one.",
      );
    }
    const missing = await absence(folder);
    if (missing) throw new Refusal(`The profile folder of ${found.name} ${missing}.`);
    if (record.profile === undefined) {
      // The first successful check is the earliest we can pin a legacy sign-in.
      record.profile = found.profile;
      record.folder = destination;
    }
    return found;
  }

  async function primaryHost(): Promise<string | null> {
    return (await bb.sdk.system.config()).primaryHostId;
  }

  function requireThisMachine(hostId: string, primary: string | null): void {
    if (hostId === primary) return;
    throw new Refusal(
      "Subscriptions are folders on the machine that runs the bb server, and this thread runs on another one.",
    );
  }

  /** Every folder the thread works in, or will work in while it has no environment yet. */
  async function placesOf(
    environment: Folders | null,
    projectId: string | null,
    primary: string | null,
  ): Promise<string[]> {
    if (environment !== null && environment.path !== null) {
      return [environment.path, ...environment.additionalPaths.map(({ path }) => path)];
    }
    if (projectId === null) return [];
    const project = (await bb.sdk.projects.list({ includePersonal: true })).find(
      ({ id }) => id === projectId,
    );
    return (project?.sources ?? [])
      .filter((source) => source.type === "local_path" && source.hostId === primary)
      .map((source) => source.path);
  }

  async function issuesOf(
    subscription: Subscription,
    places: string[],
    waitMilliseconds: number,
  ): Promise<Issue[]> {
    const quota = quotas.get(subscription.name, waitMilliseconds);
    const issues: Issue[] = [];
    if (hasFolderRules(subscription)) {
      for (const place of places) {
        const reason = await folderRefusal(subscription, place);
        if (reason !== null) {
          issues.push({
            kind: "folder",
            text: `${subscription.name} is kept away from ${place}: ${reason}`,
          });
          break;
        }
      }
    }
    const left = (await quota)?.left;
    if (left !== undefined && left < subscription.stop) {
      issues.push({
        kind: "quota",
        text: `${subscription.name} has ${left}% of its quota left, below ${subscription.stop}%`,
      });
    }
    return issues;
  }

  /** Throws for a hard limit; returns what the user has yet to answer. */
  async function unanswered(
    threadId: string,
    record: ThreadRecord,
    issues: Issue[],
  ): Promise<Issue[]> {
    const open: Issue[] = [];
    for (const issue of issues) {
      if (await isHard(issue.kind)) {
        // A warning from before the limit became hard would offer to continue.
        if (record.warning.length > 0) {
          await change(threadId, async (current) => ({
            next: current && { ...current, warning: [] },
            result: null,
          }));
        }
        throw new Refusal(`${issue.text}.`);
      }
      if (!record.ignored.includes(issue.kind)) open.push(issue);
    }
    return open;
  }

  async function turnIssues(subscription: Subscription, places: string[], wait: number) {
    const [issues, method] = await Promise.all([
      issuesOf(subscription, places, wait),
      subscription.client === "codex" ? login(folderOf(subscription, home)) : null,
    ]);
    if (method === "key") throw new Refusal(keyRefusal(subscription.name));
    return issues;
  }

  const describe = (error: unknown, outcome = "so the message was not sent") => {
    if (error instanceof Refusal || error instanceof HistoryError) return error.message;
    bb.log.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    return `The Subscriptions plugin failed, ${outcome}. See its log.`;
  };

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const client = clientOf(ctx.thread.providerId);
    try {
      await requireNothingOutside();
      if (client === null) return { action: "proceed" };
      const all = await book(client);
      const record = await recordFor(ctx.thread, client, all);
      const subscription = await subscriptionOf(record, client, all);
      const primary = await primaryHost();
      if (ctx.host !== null) requireThisMachine(ctx.host.id, primary);
      const places = await placesOf(ctx.environment, ctx.project.id, primary);
      const found = await unanswered(
        ctx.thread.id,
        record!,
        await turnIssues(subscription, places, QUOTA_WAIT_MILLISECONDS),
      );
      const open = await change(ctx.thread.id, async (current) => {
        const now = stillFor(record!, current);
        // The user may have answered while the check ran.
        const open = found.filter(({ kind }) => !now.ignored.includes(kind));
        return { next: { ...now, warning: open, refused: false }, result: open };
      });
      await setRefusal(ctx.thread.id, null);
      if (open.length === 0) return { action: "proceed" };
      const reason = open.map(({ text }) => text).join("; ");
      return {
        action: "wait",
        reason:
          reason.length > REASON_LENGTH ? `${reason.slice(0, REASON_LENGTH - 1)}…` : reason,
      };
    } catch (error) {
      return { action: "reject", message: describe(error) };
    }
  });

  /**
   * The second check. "Send now" on a waiting message, an edited message and a
   * compaction skip the checkpoint above, and bb asks for the folder in each case.
   */
  async function admit(
    client: Client,
    ctx: { threadId: string; hostId: string },
    expired: () => boolean,
  ): Promise<{ subscription: Subscription; moved: boolean }> {
    const all = await book(client);
    const thread = await bb.sdk.threads.get({ threadId: ctx.threadId });
    const record = await recordFor(thread, client, all);
    const subscription = await subscriptionOf(record, client, all);
    requireThisMachine(ctx.hostId, await primaryHost());
    const environment =
      thread.environmentId === null
        ? null
        : await bb.sdk.environments.get({ environmentId: thread.environmentId });
    const places = await placesOf(environment, thread.projectId, ctx.hostId);
    if (places.length === 0 && hasFolderRules(subscription)) {
      throw new Refusal(
        `${subscription.name} has folder rules, and the thread's folder is not known.`,
      );
    }
    const open = await unanswered(
      thread.id,
      record!,
      await turnIssues(subscription, places, ENVIRONMENT_QUOTA_WAIT_MILLISECONDS),
    );
    const { unseen, moved } = await change(thread.id, async (current) => {
      // The turn was already refused for time; it must leave no trace of having run.
      if (expired()) return { next: null, result: { unseen: [], moved: false } };
      const now = stillFor(record!, current);
      // bb cannot distinguish "Send now" from an edit or compaction. Consume
      // the held warning once. Only ignoreWarning can remember an answer.
      const seen = now.refused ? [] : now.warning.map(({ kind }) => kind);
      const unseen = open.filter(
        ({ kind }) => !seen.includes(kind) && !now.ignored.includes(kind),
      );
      if (unseen.length > 0) {
        return { next: { ...now, warning: open, refused: true }, result: { unseen, moved: false } };
      }
      // A session that begins after "clear context" belongs to this account.
      const moved = now.moved === true && !(await sessionOf(thread.id)).cleared;
      // Repeated requests for the environment can belong to the same start.
      const first = admitted.get(thread.id)?.first ?? !record!.locked;
      admitted.set(thread.id, { at: Date.now(), first });
      return {
        next: { ...now, locked: true, moved, warning: [] },
        result: { unseen: [], moved },
      };
    });
    if (unseen.length > 0) throw new Refusal(`${unseen.map(({ text }) => text).join("; ")}.`);
    if (!expired()) await setRefusal(thread.id, null);
    return { subscription, moved };
  }

  async function admitInTime(client: Client, ctx: { threadId: string; hostId: string }) {
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Refusal("Checking the subscription took too long. Send the message again."));
      }, ENVIRONMENT_DEADLINE_MILLISECONDS);
    });
    try {
      return await Promise.race([admit(client, ctx, () => expired), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Without a thread bb lists models or probes the client; no conversation goes
   * along. Any sign-in will do, and the default one may be closed on purpose.
   */
  async function probeEnvironment(client: Client, hostId: string) {
    try {
      requireThisMachine(hostId, await primaryHost());
      for (const subscription of await book(client)) {
        const folder = folderOf(subscription, home);
        if ((await absence(folder)) !== "") continue;
        const blocked = client === "codex" && await login(folder) === "key";
        return [{
          name: PROFILE_VARIABLE[client],
          value: blocked ? NO_SIGN_IN : subscription.profile,
          reason: blocked ? keyRefusal(subscription.name) : `bb asks about the client on the first subscription, ${subscription.name}`,
          recordValue: true,
        }];
      }
    } catch (error) {
      describe(error);
    }
    return [];
  }

  /** bb would take the program of the terminal, which is updated apart from the desktop app. */
  function desktopProgram(providerId: string) {
    const reason = "bb runs the same program as the desktop app";
    const named = (name: string, value: string) => ({ name, value, reason, recordValue: true });
    try {
      const program = providerId === "claude-code" ? desktopClaude(home) : providerId === "codex" ? desktopCodex(applications) : undefined;
      if (program === undefined) return [];
      if (providerId === "claude-code") return [named(CLAUDE_PROGRAM, program)];
      return [named("BB_CODEX_BRIDGE_APP_SERVER_COMMAND", program), named("BB_CODEX_BRIDGE_APP_SERVER_ARGS", '["app-server"]')];
    } catch (error) {
      describe(error);
      return [];
    }
  }

  async function environmentFor(
    client: Client,
    ctx: { threadId: string | null; hostId: string },
  ) {
    if (ctx.threadId === null) return probeEnvironment(client, ctx.hostId);
    let folder: string;
    let reason: string;
    let moved = false;
    try {
      await requireNothingOutside();
      const { subscription, moved: agreed } = await admitInTime(client, { ...ctx, threadId: ctx.threadId });
      // Empty is the default folder. Naming ~/.claude is another sign-in for Claude Code.
      folder = subscription.profile;
      moved = agreed;
      reason = `The thread runs on the subscription ${subscription.name}`;
    } catch (error) {
      folder = NO_SIGN_IN;
      reason = describe(error);
      try {
        await setRefusal(ctx.threadId, reason);
      } catch (failure) {
        // The refusal itself matters more than showing why.
        describe(failure);
      }
    }
    return [
      {
        name: PROFILE_VARIABLE[client],
        value: folder,
        reason,
        recordValue: true,
      },
      ...(moved
        ? [{
            // Without it Claude Code refuses to continue a session of another account.
            name: "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG",
            value: "1",
            reason: "The user moved this thread here from another subscription",
            recordValue: true,
          }]
        : []),
    ];
  }

  for (const [providerId, client] of [
    ["claude-code", "claude"],
    [LIVE_CLAUDE, "claude"],
    ["codex", "codex"],
  ] as const) {
    const keys = client === "claude"
      ? ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]
      : ["CODEX_API_KEY", "OPENAI_API_KEY"];
    bb.providers.experimental_contributeEnv(providerId, async (ctx) => {
      const environment = await environmentFor(client, ctx);
      return [
        ...environment,
        ...keys.map((name) => ({
          name, value: "", reason: "A key in the environment could bill the API instead of the subscription",
        })),
        ...(environment.length === 0 ? [] : desktopProgram(providerId)),
      ];
    });
  }

  async function threadFacts(threadId: string | null, projectId: string | null) {
    if (threadId === null) {
      return {
        thread: { id: "", projectId: projectId ?? "none", parentThreadId: null, sourceThreadId: null },
        environment: null,
      };
    }
    const thread = await bb.sdk.threads.get({ threadId });
    const environment =
      thread.environmentId === null
        ? null
        : await bb.sdk.environments.get({ environmentId: thread.environmentId });
    return { thread, environment };
  }

  async function requireIdle(threadId: string): Promise<void> {
    const { status } = await bb.sdk.threads.get({ threadId });
    if (isStarting(threadId) || (status !== "idle" && status !== "error")) {
      throw new Refusal("The thread is working. Move it when it is idle.");
    }
    // They write to the history when they end.
    const running = await bb.sdk.threads.experimental_backgroundTasks.list({ threadId });
    if (running.backgroundTasks.length > 0) {
      throw new Refusal("The thread has background tasks. Move it when they have ended.");
    }
  }

  /**
   * Continues a thread on another Claude subscription, from a copy of its history.
   * Only ever on the user's word: the whole conversation goes to another account.
   */
  async function move(threadId: string, name: string): Promise<void> {
    const { thread, environment } = await threadFacts(threadId, null);
    if (!("providerId" in thread) || clientOf(thread.providerId) !== "claude") {
      throw new Refusal("Only a Claude thread can move to another subscription.");
    }
    if (thread.providerId === LIVE_CLAUDE) throw new Refusal("A live session cannot move to another subscription yet.");
    const all = await book("claude");
    const record = await recordFor(thread, "claude", all);
    const source = await subscriptionOf(record, "claude", all);
    if (!record!.locked) throw new Refusal("Nothing has run in this thread yet. Just choose.");
    if (name === source.name) throw new Refusal(`The thread already runs on ${name}.`);
    const target = all.find((subscription) => subscription.name === name);
    if (target === undefined) throw new Refusal(`There is no subscription ${name}.`);
    const next = { ...await newRecord(target), locked: true, moved: true };
    await subscriptionOf(next, "claude", all);

    const primary = await primaryHost();
    if (environment !== null) requireThisMachine(environment.hostId, primary);
    const places = await placesOf(environment, thread.projectId, primary);
    if (places.length === 0 && hasFolderRules(target)) {
      throw new Refusal(`${name} has folder rules, and the thread's folder is not known.`);
    }
    // Hard limits stop the move here. A soft one asks at the next message, as always.
    await unanswered(threadId, next, await issuesOf(target, places, DETAILS_WAIT_MILLISECONDS));

    const { id: session } = await sessionOf(threadId);
    if (session === null) {
      throw new Refusal("This thread has no history of its own yet. Send a message first.");
    }
    // Inside the thread's turn: the second check of a new message waits for it, and
    // then sees another subscription and refuses.
    let installing = false;
    try {
      await change(threadId, async (current) => {
        stillFor(record!, current);
        await requireIdle(threadId);
        await copyHistory(record!.folder, next.folder, session, async () => {
          await requireIdle(threadId);
          installing = true;
        });
        return { next, result: null };
      });
    } catch (error) {
      if (!installing) throw error;
      describe(error);
      throw new Refusal(
        `The move could not be confirmed. Some or all of the history may be in ${name} (${next.folder}). ` +
        `The original is still in ${source.name}. Check the selected subscription before sending again.`,
      );
    }
    try {
      await setRefusal(threadId, null);
      await bb.experimental_hooks.recheck("message.dispatch");
    } catch (error) {
      // The thread has moved; saying otherwise would be wrong.
      describe(error);
    }
  }

  bb.rpc.register(rpcContract, {
    async outside() {
      return { open: (await outside())?.texts ?? [] };
    },

    async closeOutside() {
      const found = await outside();
      if (found !== null) await closeOutside(bb.sdk, found.local);
      bb.realtime.publish(CHANGED, { threadId: null });
      return { open: (await outside())?.texts ?? [] };
    },

    async state({ threadId, projectId, providerId, details }): Promise<State> {
      const state: State = {
        fatal: null, subscriptions: [], chosen: null, locked: false, movable: false, warning: [], refused: false, refusal: null,
      };
      const client = clientOf(providerId);
      if (client === null) return state;
      let all: Subscription[];
      try {
        all = await book(client);
      } catch (error) {
        return { ...state, fatal: describe(error) };
      }
      const { thread, environment } = await threadFacts(threadId, projectId);
      const record = await recordFor(thread, client, all);
      const primary = await primaryHost();
      const places = details ? await placesOf(environment, thread.projectId, primary) : [];
      const hard = { folder: await isHard("folder"), quota: await isHard("quota") };
      const subscriptions = await Promise.all(
        all.map(async (subscription) => {
          const chosen = subscription.name === record?.subscription;
          const [issues, method] = await Promise.all([
            details ? issuesOf(subscription, places, DETAILS_WAIT_MILLISECONDS) : [],
            client === "codex" && (details || chosen) ? login(folderOf(subscription, home)) : null,
          ]);
          if (chosen && method === "unknown") state.loginWarning = unverified;
          const problems = issues.map(({ text }) => text);
          if (method === "key") problems.push(keyRefusal(subscription.name));
          if (method === "unknown") problems.push(unverified);
          const quota = quotas.peek(subscription.name);
          return {
            name: subscription.name,
            purpose: subscription.purpose,
            left: quota?.left ?? null,
            resetsAt: quota?.resetsAt ?? null,
            problems,
            folderRules: hasFolderRules(subscription),
            selectable: method !== "key" && !issues.some(({ kind }) => hard[kind]),
          };
        }),
      );
      return {
        ...state,
        subscriptions,
        chosen: record?.subscription ?? null,
        locked: record?.locked ?? false,
        // A fork that has not run has no history of its own yet, only its source's.
        movable: providerId === "claude-code" && record?.locked === true && (await hasRun(thread.id)),
        warning: record?.warning.map(({ text }) => text) ?? [],
        refused: record?.refused ?? false,
        refusal: threadId === null ? null : ((await kv.get<string>(refusalKey(threadId))) ?? null),
      };
    },

    async choose({ threadId, projectId, providerId, name }) {
      const client = clientOf(providerId);
      if (client === null) throw new Error("This provider has no subscriptions.");
      const all = await book(client);
      const subscription = all.find((candidate) => candidate.name === name);
      if (subscription === undefined) throw new Error(`There is no subscription ${name}.`);
      if (threadId === null) {
        await kv.set(choiceKey(projectId, client), name);
        bb.realtime.publish(CHANGED, { threadId: null });
        return { ok: true as const };
      }
      const { thread } = await threadFacts(threadId, projectId);
      await change(threadId, async () => {
        if ((await recordFor(thread, client, all))?.locked) {
          throw new Error(
            "This thread already has history on its subscription. " +
              (providerId === "claude-code" ? "Move it instead." : "Start a new thread to use another one."),
          );
        }
        return { next: await newRecord(subscription), result: null };
      });
      await setRefusal(threadId, null);
      bb.experimental_hooks.recheck("message.dispatch");
      return { ok: true as const };
    },

    async move({ threadId, name }) {
      try {
        await move(threadId, name);
      } catch (error) {
        throw new Error(describe(error, "so the thread stays where it was"));
      }
      return { ok: true as const };
    },

    async ignoreWarning({ threadId }) {
      const answered = await change(threadId, async (current) => {
        if (current === null || current.warning.length === 0) return { next: null, result: false };
        const ignored = [...new Set([...current.ignored, ...current.warning.map(({ kind }) => kind)])];
        return { next: { ...current, ignored, warning: [] }, result: true };
      });
      if (answered) {
        await setRefusal(threadId, null);
        bb.experimental_hooks.recheck("message.dispatch");
      }
      return { ok: true as const };
    },
  });

  bb.events.on("thread.idle", ({ thread }) => void admitted.delete(thread.id));

  bb.events.on("thread.failed", async ({ thread }) => {
    const start = admitted.get(thread.id);
    admitted.delete(thread.id);
    // Forks already have their source's history before their first identity.
    if (!start?.first || thread.sourceThreadId !== null) return;
    await change(thread.id, async (current) => {
      if (!current?.locked || current.moved || isStarting(thread.id) || await hasRun(thread.id)) {
        return { next: null, result: null };
      }
      return { next: { ...current, locked: false }, result: null };
    });
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    // The record stays: a fork that has not run yet still needs it.
    await kv.delete(refusalKey(thread.id));
  });
}
