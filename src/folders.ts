import { realpath } from "node:fs/promises";
import path from "node:path";
import type { Subscription } from "./book.js";
import {
  errorCode, expand, firstLine, inside, isFile, isFolder, isPattern, resolved,
  sameFolder, upwards,
} from "./paths.js";
import { enclosing, judgeRemotes, RemoteError, type RemoteFindings } from "./remotes.js";

class UntracedError extends Error {}

/** The repository of the linked worktree whose `.git` file is `pointer`; null for a submodule. */
async function repositoryOf(pointer: string): Promise<string | null> {
  const lost = new UntracedError(
    `the repository that ${pointer} leads to cannot be found`,
  );
  try {
    const first = await firstLine(pointer);
    const gitDir = path.resolve(
      path.dirname(pointer),
      first.slice("gitdir:".length).trim(),
    );
    if (!first.startsWith("gitdir:") || !(await isFolder(gitDir))) throw lost;
    let common: string;
    try {
      common = await firstLine(path.join(gitDir, "commondir"));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null; // only a linked worktree has it
      throw error;
    }
    const target = await resolved(path.resolve(gitDir, common));
    return path.basename(target) === ".git" ? path.dirname(target) : target;
  } catch {
    throw lost;
  }
}

/**
 * The repositories of every linked worktree the folder is in. A worktree may sit
 * anywhere, and the rules for its repository still apply to it.
 */
async function repositoriesOf(folder: string): Promise<string[]> {
  const places = [folder];
  for (const place of places) {
    for (const current of upwards(place)) {
      const pointer = path.join(current, ".git");
      const repository = (await isFile(pointer)) ? await repositoryOf(pointer) : null;
      if (repository !== null && !places.includes(repository)) places.push(repository);
    }
  }
  return places.slice(1);
}

type Judged = { what: string; place: string };

/** Whether clean remotes lift a place's being inside a denied folder. */
async function lifts(
  remotes: RemoteFindings,
  place: string,
  folder: string,
): Promise<boolean> {
  const nearest = remotes.cleared.includes(place)
    ? place
    : (await enclosing(place))[0];
  return (
    nearest !== undefined &&
    remotes.cleared.includes(nearest) &&
    (await inside(nearest, folder))
  );
}

async function deniedBy(
  entry: string,
  judged: Judged[],
  remotes: RemoteFindings,
): Promise<string | null> {
  const { folders, problem } = await expand(entry);
  if (problem) {
    return isPattern(entry)
      ? `the denied folder pattern ${entry} cannot be matched: ${problem}, so what it protects is unknown`
      : `the denied folder ${entry} ${problem}, so what it protects is unknown`;
  }
  for (const folder of folders) {
    const spelled = [folder, await resolved(folder)];
    for (const { what, place } of judged) {
      if ((await inside(place, folder)) && !(await lifts(remotes, place, folder))) {
        return `${what} is inside the denied folder ${folder}`;
      }
      if (await sameFolder(place, folder)) continue;
      for (const spelling of spelled) {
        if (await inside(spelling, place)) {
          return `${what} contains the denied folder ${folder}`;
        }
      }
    }
    // A repository without a remote is judged by where it lies.
    for (const { what, place } of remotes.bare) {
      if (await inside(place, folder)) {
        return `${what} has no remote and is inside the denied folder ${folder}`;
      }
    }
  }
  return null;
}

export const hasFolderRules = (subscription: Subscription): boolean =>
  subscription.allow.length + subscription.deny.length + subscription.denyRemote.length > 0;

/**
 * Why this subscription must not work in the folder, or null when it may. The
 * rules are those of `mothership`: a denied folder wins over an allowed one, a
 * linked worktree is judged by its repository, and what cannot be told is refused.
 */
export async function folderRefusal(
  subscription: Subscription,
  directory: string,
): Promise<string | null> {
  if (!hasFolderRules(subscription)) return null;
  const place = await realpath(directory).catch(() => resolved(directory));
  let repositories: string[];
  try {
    repositories = await repositoriesOf(place);
  } catch (error) {
    if (!(error instanceof UntracedError)) throw error;
    return `${error.message}, so whose code it is is unknown`;
  }
  let remotes: RemoteFindings = { refusal: "", cleared: [], bare: [] };
  if (subscription.denyRemote.length > 0) {
    try {
      remotes = await judgeRemotes(subscription.denyRemote, place, repositories);
    } catch (error) {
      if (!(error instanceof RemoteError)) throw error;
      return `${error.message}, so whose code it is could not be told`;
    }
    if (remotes.refusal) return remotes.refusal;
  }
  const judged: Judged[] = [
    { what: "it", place },
    ...repositories.map((repository) => ({ what: "its repository", place: repository })),
  ];
  for (const entry of subscription.deny) {
    const reason = await deniedBy(entry, judged, remotes);
    if (reason !== null) return reason;
  }
  if (subscription.allow.length === 0) return null;
  const allowed: string[] = [];
  for (const entry of subscription.allow) {
    for (const folder of (await expand(entry)).folders) {
      // A missing allowed folder allows nothing.
      if (await isFolder(folder)) allowed.push(folder);
    }
  }
  for (const { what, place: own } of repositories.length > 0 ? judged.slice(1) : judged) {
    let within = false;
    for (const folder of allowed) within ||= await inside(own, folder);
    if (!within) {
      return `${what} is outside the allowed folders (${subscription.allow.join(", ")})`;
    }
  }
  return null;
}
