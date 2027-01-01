import { readFile, readlink, stat } from "node:fs/promises";
import path from "node:path";
import { IniError, parseIni, type IniSection } from "./ini.js";
import { errorCode, expandHome, sameFolder, tidy, upwards } from "./paths.js";
import { strip, words } from "./python-text.js";

export type Client = "claude" | "codex";
export const CLIENTS: readonly Client[] = ["claude", "codex"];

export type Subscription = {
  name: string;
  client: Client;
  /** Absolute; empty means the client's own default folder. */
  profile: string;
  purpose: string;
  allow: string[];
  deny: string[];
  denyRemote: string[];
  /** Percent of quota left below which a launch needs the user. */
  stop: number;
};

export class BookError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file}: ${problems.join("; ")}`);
  }
}

const DEFAULT_LEVEL = 20;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SERVER_NAME = /^[A-Za-z0-9]+(?:(?:-+|_)[A-Za-z0-9]+)*$/;
const SUBSCRIPTION_KEYS = [
  "client", "profile", "purpose", "allow", "deny", "deny_remote", "mcp",
  "quota_threshold", "quota_stop", "order",
];
const POLICY_KEYS = [
  "may_change", "quota_threshold", "quota_stop", "when_low", "keep_events",
];
// Only mothership launches workers. We check these section names but ignore
// their contents, including references to missing worker bundles.
const OTHER_KINDS = ["rule", "worker", "worker-defaults", "worker-skills"];

export function settingsFile(environ: NodeJS.ProcessEnv, home: string): string {
  const root = environ.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(root, "mothership", "subscriptions.ini");
}

export function folderOf(subscription: Subscription, home: string): string {
  return subscription.profile || path.join(home, `.${subscription.client}`);
}

const parts = (value: string) =>
  value.split(/[,\n]/).map(strip).filter((part) => part !== "");

type Levels = { threshold: number | null; stop: number | null };

class Reader {
  readonly problems: string[] = [];
  private readonly unread = new Set<string>();

  constructor(private readonly home: string) {}

  unknownKeys(section: IniSection, known: string[]): void {
    for (const key of section.values.keys()) {
      if (!known.includes(key)) {
        this.problems.push(
          `[${section.name}] ${key}: unknown key; known: ${known.join(", ")}`,
        );
      }
    }
  }

  folders(section: IniSection, key: string): string[] {
    const found: string[] = [];
    for (const part of parts(section.values.get(key) ?? "")) {
      const place = expandHome(part, this.home);
      if (place.startsWith("/")) found.push(tidy(place));
      else this.problems.push(`[${section.name}] ${key}: ${part} is not an absolute path`);
    }
    return found;
  }

  remotes(section: IniSection): string[] {
    const found: string[] = [];
    for (const part of parts(section.values.get("deny_remote") ?? "")) {
      const entry = part.replace(/\/+$/, "");
      const host = entry.split("/", 1)[0]!;
      const whole =
        entry.includes("://") || /[@:]/.test(host) || /\.git$/i.test(entry);
      const named = host !== "" && !/^[~.]/.test(host) && !entry.includes("\\");
      if (whole || !named || entry.includes("//") || words(entry).length !== 1) {
        this.problems.push(
          `[${section.name}] deny_remote: ${part}: write the host, or the host and a path ` +
            "(git.example.com, github.com/owner), without a scheme, a user, a port or .git",
        );
      } else found.push(entry);
    }
    return found;
  }

  /**
   * The plugin starts no MCP servers, but the form is checked: an indented
   * `deny = …` below this line would become part of it and be lost.
   */
  mcp(section: IniSection): void {
    const value = section.values.get("mcp");
    if (value === undefined) return;
    const names = parts(value);
    const alone = names.length === 1;
    if (
      names.length === 0 ||
      (!alone && names.some((name) => name.toLowerCase() === "none")) ||
      names.some((name) => name.toLowerCase() !== "none" && !SERVER_NAME.test(name))
    ) {
      this.problems.push(
        `[${section.name}] mcp: expected none, or names of servers separated by commas`,
      );
    }
  }

  percent(section: IniSection, key: string): number | null {
    const text = strip(section.values.get(key) ?? "");
    if (text === "") return null;
    const value = /^[0-9]{1,3}$/.test(text) ? Number(text) : 0;
    if (value >= 1 && value <= 100) return value;
    this.problems.push(
      `[${section.name}] ${key}: expected a whole number from 1 to 100`,
    );
    this.unread.add(section.name);
    return null;
  }

  order(section: IniSection): number {
    const text = strip(section.values.get("order") ?? "");
    if (text === "") return Number.POSITIVE_INFINITY;
    if (/^[0-9]{1,6}$/.test(text)) return Number(text);
    this.problems.push(`[${section.name}] order: expected a whole number`);
    return Number.POSITIVE_INFINITY;
  }

  /** An indented `deny = …` below `purpose` would become part of it and be lost. */
  purpose(section: IniSection): string {
    const value = section.values.get("purpose") ?? "";
    const swallowed = value.split("\n")[1];
    if (swallowed !== undefined) {
      this.problems.push(
        `[${section.name}] purpose: must be one line; the indented line below it ` +
          `(${strip(swallowed)}) was read as part of it: remove the spaces before it`,
      );
    }
    return words(value).join(" ");
  }

  policy(section: IniSection | undefined): { threshold: number; stop: number } {
    if (section === undefined) return { threshold: DEFAULT_LEVEL, stop: DEFAULT_LEVEL };
    this.unknownKeys(section, POLICY_KEYS);
    for (const part of (section.values.get("may_change") ?? "").split(",").map(strip)) {
      if (part !== "" && !["effort", "model", "subscription"].includes(part)) {
        this.problems.push(
          `[${section.name}] may_change: ${part} is not one of effort, model, subscription`,
        );
      }
    }
    const whenLow = strip(section.values.get("when_low") ?? "") || "ask";
    if (!["ask", "defer", "continue"].includes(whenLow)) {
      this.problems.push(
        `[${section.name}] when_low: expected one of ask, defer, continue`,
      );
    }
    const days = strip(section.values.get("keep_events") ?? "");
    if (days !== "" && !(/^[0-9]{1,3}$/.test(days) && +days >= 1 && +days <= 365)) {
      this.problems.push(
        `[${section.name}] keep_events: expected a whole number of days from 1 to 365`,
      );
    }
    const stop = this.percent(section, "quota_stop") ?? DEFAULT_LEVEL;
    const threshold =
      this.percent(section, "quota_threshold") ?? Math.max(DEFAULT_LEVEL, stop);
    if (threshold < stop && !this.unread.has(section.name)) {
      this.problems.push(
        `[${section.name}] quota_stop: ${stop} is above quota_threshold, ${threshold}`,
      );
    }
    return { threshold, stop };
  }

  levels(
    section: IniSection,
    own: Levels,
    policy: { threshold: number; stop: number },
    policyUnread: boolean,
  ): number {
    const threshold = own.threshold ?? policy.threshold;
    const stop = own.stop ?? policy.stop;
    const inherits = own.threshold === null || own.stop === null;
    const judged = own.threshold !== null || own.stop !== null;
    if (
      judged && threshold < stop && !this.unread.has(section.name) &&
      !(inherits && policyUnread)
    ) {
      this.problems.push(
        `[${section.name}] quota_stop: ${stop} is above quota_threshold, ${threshold}`,
      );
    }
    return stop;
  }

  isUnread(section: IniSection | undefined): boolean {
    return section !== undefined && this.unread.has(section.name);
  }
}

async function brokenLink(file: string): Promise<string | null> {
  for (const place of upwards(file)) {
    if (await stat(place).then(() => true, () => false)) return null;
    if (await readlink(place).then(() => true, () => false)) return place;
  }
  return null;
}

/** The subscriptions in order of preference, or null when there is no file. */
export async function loadBook(file: string, home: string): Promise<Subscription[] | null> {
  let data: Buffer;
  try {
    data = await readFile(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw new BookError(file, [`cannot read: ${errorCode(error)}`]);
    }
    // Someone who linked the file here has rules; without them nothing is denied.
    const link = await brokenLink(file);
    if (link === null) return null;
    throw new BookError(file, [`${link} is a link to something that is not there`]);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new BookError(file, ["not UTF-8 text"]);
  }
  if (text.includes("\0")) {
    throw new BookError(file, ["not plain text: it has a NUL character"]);
  }
  let sections: IniSection[];
  try {
    sections = parseIni(text);
  } catch (error) {
    if (error instanceof IniError) throw new BookError(file, [error.message]);
    throw error;
  }
  return readSections(file, sections, home);
}

async function readSections(
  file: string,
  sections: IniSection[],
  home: string,
): Promise<Subscription[]> {
  const reader = new Reader(home);
  const kindOf = (section: IniSection) => {
    const space = section.name.indexOf(" ");
    return space < 0
      ? { kind: section.name, name: "" }
      : { kind: section.name.slice(0, space), name: strip(section.name.slice(space)) };
  };
  const policies = sections.filter((section) => {
    const { kind, name } = kindOf(section);
    return kind === "policy" && name === "";
  });
  const policySection = policies.at(-1);
  const policy = reader.policy(policySection);
  const found: { subscription: Subscription; order: number }[] = [];
  for (const section of sections) {
    const { kind, name } = kindOf(section);
    if (kind === "policy" && name === "") continue;
    if (kind !== "subscription" && !OTHER_KINDS.includes(kind)) {
      reader.problems.push(
        `[${section.name}]: unknown section; expected [subscription NAME] or [policy]`,
      );
      continue;
    }
    if (["worker-defaults", "worker-skills"].includes(kind) && name === "") continue;
    if (!NAME.test(name) || kind.startsWith("worker-")) {
      reader.problems.push(
        `[${section.name}]: the name must be letters, digits, dot, underscore or dash`,
      );
      continue;
    }
    if (kind !== "subscription") continue;
    reader.unknownKeys(section, SUBSCRIPTION_KEYS);
    reader.mcp(section);
    const client = strip(section.values.get("client") ?? "");
    if (!CLIENTS.includes(client as Client)) {
      reader.problems.push(`[${section.name}] client: expected claude or codex`);
    }
    const profile = reader.folders(section, "profile");
    if (profile.length > 1) {
      reader.problems.push(`[${section.name}] profile: expected one folder`);
    }
    if (found.some((other) => other.subscription.name === name)) {
      reader.problems.push(`[subscription ${name}]: defined twice`);
    }
    const own: Levels = {
      threshold: reader.percent(section, "quota_threshold"),
      stop: reader.percent(section, "quota_stop"),
    };
    found.push({
      order: reader.order(section),
      subscription: {
        name,
        client: client as Client,
        profile: profile[0] ?? "",
        purpose: reader.purpose(section),
        allow: reader.folders(section, "allow"),
        deny: reader.folders(section, "deny"),
        denyRemote: reader.remotes(section),
        stop: reader.levels(section, own, policy, reader.isUnread(policySection)),
      },
    });
  }
  for (const [index, { subscription }] of found.entries()) {
    for (const { subscription: other } of found.slice(0, index)) {
      if (
        other.client === subscription.client &&
        CLIENTS.includes(other.client) &&
        (await sameFolder(folderOf(other, home), folderOf(subscription, home)))
      ) {
        reader.problems.push(
          `[subscription ${subscription.name}] profile: the same folder as ` +
            `[subscription ${other.name}]; one subscription per profile folder`,
        );
      }
    }
  }
  if (reader.problems.length > 0) throw new BookError(file, reader.problems);
  // Stable: without a number the position in the file decides, after the numbered ones.
  return found
    .sort((a, b) => (a.order === b.order ? 0 : a.order - b.order))
    .map(({ subscription }) => subscription);
}
