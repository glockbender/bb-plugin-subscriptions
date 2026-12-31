import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { isFile, isFolder, present, sameFolder, upwards } from "./paths.js";
import { fnmatchcase } from "./python-text.js";

const GIT_MILLISECONDS = 10_000;
const FILES_AT_ONCE = 64;
const REPOSITORIES_AT_ONCE = 12;
const WALK_DEPTH = 3;
const WALK_FOLDERS = 50_000;
// With these set, `git -C` reads another repository than the one it is sent into.
const GIT_ELSEWHERE = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_CONFIG",
];

/** Whose code a repository is cannot be told from its remotes. */
export class RemoteError extends Error {}

type Address = { host: string; path: string[] };

/** An address for a message, without what stands before an @: that can be a token. */
const shown = (address: string) => address.replace(/[^/@\s]*@/g, "");

/** Host and path in lower case, or null for a path on this machine. */
export function reduceAddress(address: string): Address | null {
  let text = address.trim();
  text = text.replace(/^[A-Za-z0-9][A-Za-z0-9+.-]*::/, "");
  let authority: string;
  let rest: string;
  const url = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)\/?([^]*)$/.exec(text);
  if (url !== null) {
    if (url[1]!.toLowerCase() === "file") return null;
    authority = url[2]!;
    rest = url[3]!;
  } else if (text.split("/", 1)[0]!.includes(":")) {
    // Git's rule for user@host:path
    const bracketed = text.slice(text.lastIndexOf("@") + 1).startsWith("[");
    const mark = bracketed ? "]:" : ":";
    const at = text.indexOf(mark);
    authority = at < 0 ? text : text.slice(0, at);
    rest = at < 0 ? "" : text.slice(at + mark.length);
  } else return null;
  let host = authority.slice(authority.lastIndexOf("@") + 1);
  host = host.startsWith("[")
    ? host.slice(1).split("]", 1)[0]!
    : host.split(":", 1)[0]!;
  if (host === "") {
    throw new RemoteError(`the remote address ${shown(address)} names no host`);
  }
  rest = rest.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return {
    host: host.toLowerCase(),
    path: rest.split("/").filter(Boolean).map((part) => part.toLowerCase()),
  };
}

export function remoteMatch(entries: string[], address: Address): string | null {
  for (const entry of entries) {
    const [host, ...below] = entry.toLowerCase().split("/");
    if (
      fnmatchcase(address.host, host!) &&
      below.length <= address.path.length &&
      below.every((name, index) => fnmatchcase(address.path[index]!, name))
    ) {
      return entry;
    }
  }
  return null;
}

type GitResult = { code: number; stdout: string; stderr: string };

/** One read of a repository's configuration. Nothing here reaches the network. */
function git(top: string, ...args: string[]): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const name of GIT_ELSEWHERE) delete env[name];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", top, ...args],
      { env, timeout: GIT_MILLISECONDS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === "number") {
          resolve({ code: error.code, stdout, stderr });
        } else if (error.killed) {
          reject(new RemoteError(`git did not answer in 10 seconds in ${top}`));
        } else reject(new RemoteError(`git did not start in ${top}: ${error.code}`));
      },
    ).stdin?.end();
  });
}

const failed = (top: string, result: GitResult) =>
  new RemoteError(
    `git cannot read the remotes of ${top} ` +
      `(${shown(result.stderr.trim().split("\n")[0] || "no message")})`,
  );

type Remote = { name: string; address: string };

/**
 * Every address of every remote: as the configuration spells it and as Git
 * resolves it, so an `insteadOf` rewrite counts both. Null when Git finds no
 * repository there: a `.git` that is not one.
 */
async function addresses(top: string): Promise<Remote[] | null> {
  const own = path.join(top, ".git");
  const pointer = await isFile(own);
  const found = await git(top, "rev-parse", "--absolute-git-dir");
  if (found.code !== 0) {
    if (found.stderr.includes("not a git repository") && !pointer) return null;
    throw failed(top, found);
  }
  // Past a `.git` folder that is no repository Git goes on to the one above,
  // whose remotes say nothing about this folder.
  const gitDir = found.stdout.trim();
  if (!pointer && !(await sameFolder(gitDir, own)) && !(await sameFolder(gitDir, top))) {
    return null;
  }
  const listed = await git(
    top, "config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$",
  );
  if (listed.code > 1) throw failed(top, listed); // 1: no such key, so no remote
  const spelled = listed.stdout.split("\0").flatMap((item) => {
    const line = item.indexOf("\n");
    const key = line < 0 ? item : item.slice(0, line);
    const dot = key.lastIndexOf(".");
    const name = key.slice("remote.".length, dot);
    return name === "" || dot < "remote.".length
      ? []
      : [{ name, kind: key.slice(dot + 1), address: line < 0 ? "" : item.slice(line + 1) }];
  });
  const result: Remote[] = spelled.map(({ name, address }) => ({ name, address }));
  for (const name of new Set(spelled.map((remote) => remote.name))) {
    // Without a url of its own Git gives the remote's name as its fetch address.
    const fetched = spelled.some((other) => other.name === name && other.kind === "url");
    for (const flags of fetched ? [[], ["--push"]] : [["--push"]]) {
      const answer = await git(top, "remote", "get-url", "--all", ...flags, "--", name);
      if (answer.code !== 0) throw failed(top, answer);
      for (const line of answer.stdout.split("\n")) {
        if (line !== "") result.push({ name, address: line });
      }
    }
  }
  return result;
}

type Hosted = Address & { name: string };

async function reduced(
  top: string,
): Promise<{ hosted: Hosted[]; local: { name: string; source: string }[] } | null> {
  const found = await addresses(top);
  if (found === null) return null;
  const hosted: Hosted[] = [];
  const local: { name: string; source: string }[] = [];
  for (const { name, address } of found) {
    const parts = reduceAddress(address);
    if (parts !== null) hosted.push({ name, ...parts });
    else {
      const place = address.replace(/^file:\/\//i, "");
      local.push({ name, source: path.resolve(top, place) });
    }
  }
  return { hosted, local };
}

type Verdict = { kind: "denied"; why: string } | { kind: "cleared" | "none" };

/**
 * A remote that is a path on this machine is followed once: a clone of a local
 * clone is judged by the remotes of the repository it came from.
 */
async function remoteVerdict(top: string, entries: string[]): Promise<Verdict> {
  const own = await reduced(top);
  if (own === null) return { kind: "none" };
  const hosted = [...own.hosted];
  for (const { name, source } of own.local) {
    const origin = (await isFolder(source)) ? await reduced(source) : null;
    if (origin === null) {
      throw new RemoteError(
        `the remote ${name} of ${top} leads to ${source}, which is not a repository that can be read`,
      );
    }
    for (const remote of origin.hosted) {
      hosted.push({ ...remote, name: `${name} (from ${source})` });
    }
  }
  for (const remote of hosted) {
    const entry = remoteMatch(entries, remote);
    if (entry !== null) {
      const where = [remote.host, ...remote.path].join("/");
      return {
        kind: "denied",
        why: `the remote ${remote.name} (${where}), which deny_remote denies (${entry})`,
      };
    }
  }
  return { kind: hosted.length > 0 ? "cleared" : "none" };
}

/** A `.git` entry, or the files of a bare repository: a mirror has no `.git`. */
async function holdsRepository(folder: string): Promise<boolean> {
  if (await present(path.join(folder, ".git"))) return true;
  return (
    (await isFile(path.join(folder, "HEAD"))) &&
    (await isFolder(path.join(folder, "objects"))) &&
    (await isFolder(path.join(folder, "refs")))
  );
}

export async function enclosing(place: string): Promise<string[]> {
  const found: string[] = [];
  for (const current of upwards(place)) {
    if (await holdsRepository(current)) found.push(current);
  }
  return found;
}

/**
 * Runs a few at a time and hands the results over in order, so the first refusal
 * or error is the same one as when they run singly. One by one, a folder with a
 * hundred repositories takes longer than bb waits.
 */
async function* inOrder<In, Out>(
  items: readonly In[],
  size: number,
  work: (item: In) => Promise<Out>,
): AsyncGenerator<[In, Out]> {
  for (let start = 0; start < items.length; start += size) {
    const part = items.slice(start, start + size);
    const done = await Promise.allSettled(part.map(work));
    for (const [index, outcome] of done.entries()) {
      if (outcome.status === "rejected") throw outcome.reason;
      yield [part[index]!, outcome.value];
    }
  }
}

/** The agent may read everything below its folder. Links are not followed. */
async function repositoriesBelow(folder: string): Promise<string[]> {
  const found: string[] = [];
  let met = 0;
  let level = [folder];
  for (let depth = 0; depth < WALK_DEPTH; depth += 1) {
    const deeper: string[] = [];
    // The agent runs as the same user and cannot read an unreadable folder either.
    const list = (folder: string) => readdir(folder, { withFileTypes: true }).catch(() => []);
    for await (const [current, entries] of inOrder(level, FILES_AT_ONCE, list)) {
      for (const entry of entries) {
        if (entry.name === ".git" || !entry.isDirectory()) continue;
        met += 1;
        deeper.push(path.join(current, entry.name));
      }
      if (met > WALK_FOLDERS) {
        throw new RemoteError(
          `${folder} holds more than ${WALK_FOLDERS} folders in its first ${WALK_DEPTH} levels, ` +
            "too many to look through for repositories: open a repository, not a folder of them",
        );
      }
    }
    for await (const [place, holds] of inOrder(deeper, FILES_AT_ONCE, holdsRepository)) {
      if (holds) found.push(place);
    }
    level = deeper;
  }
  return found.sort();
}

export type RemoteFindings = {
  refusal: string;
  /** Repositories with remotes on a host, none of them denied. */
  cleared: string[];
  /** Repositories without a remote. */
  bare: { what: string; place: string }[];
};

export async function judgeRemotes(
  entries: string[],
  place: string,
  repositories: string[],
): Promise<RemoteFindings> {
  const touched = [
    ...(await enclosing(place)).map((top) => ({
      what: top === place ? "it" : `the repository it is in (${top})`,
      top,
    })),
    ...repositories.map((top) => ({ what: "its repository", top })),
    ...(await repositoriesBelow(place)).map((top) => ({
      what: `the repository below it (${top})`,
      top,
    })),
  ];
  const findings: RemoteFindings = { refusal: "", cleared: [], bare: [] };
  const first = touched.filter(
    ({ top }, index) => touched.findIndex((other) => other.top === top) === index,
  );
  for await (const [{ what, top }, verdict] of inOrder(first, REPOSITORIES_AT_ONCE, ({ top }) =>
    remoteVerdict(top, entries),
  )) {
    if (verdict.kind === "denied") {
      return { ...findings, refusal: `${what} has ${verdict.why}` };
    }
    if (verdict.kind === "cleared") findings.cleared.push(top);
    else findings.bare.push({ what, place: top });
  }
  return findings;
}
