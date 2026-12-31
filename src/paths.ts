import { realpathSync, statSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fnmatchcase } from "./python-text.js";

export const errorCode = (error: unknown): string =>
  error instanceof Error && "code" in error ? String(error.code) : "";

export const isPattern = (folder: string): boolean => /[*?[]/.test(folder);

/** `os.path.realpath`: what does not exist stays as written below the part that does. */
export async function resolved(place: string): Promise<string> {
  let rest = "";
  let current = path.resolve(place);
  for (;;) {
    try {
      return path.join(await realpath(current), rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, rest);
      rest = path.join(path.basename(current), rest);
      current = parent;
    }
  }
}

/** Compared as files where both exist, so a link or another case names the same folder. */
export async function sameFolder(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  try {
    const [first, second] = await Promise.all([
      stat(a, { bigint: true }),
      stat(b, { bigint: true }),
    ]);
    return first.ino === second.ino && first.dev === second.dev;
  } catch {
    return (await resolved(a)) === (await resolved(b));
  }
}

/** The place and every folder above it, the nearest first. */
export function* upwards(place: string): Generator<string> {
  let current = place;
  for (;;) {
    yield current;
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export async function inside(place: string, folder: string): Promise<boolean> {
  for (const current of upwards(place)) {
    if (await sameFolder(current, folder)) return true;
  }
  return false;
}

/** What is wrong with a recorded folder that is not there; empty when it is. */
export async function absence(folder: string): Promise<string> {
  try {
    return (await stat(folder)).isDirectory() ? "" : "is not a folder";
  } catch (error) {
    return ["EACCES", "EPERM"].includes(errorCode(error))
      ? "cannot be read"
      : "does not exist";
  }
}

export async function isFile(place: string): Promise<boolean> {
  return stat(place).then((info) => info.isFile(), () => false);
}

export async function isFolder(place: string): Promise<boolean> {
  return (await absence(place)) === "";
}

export async function present(place: string): Promise<boolean> {
  return lstat(place).then(() => true, () => false);
}

export function expandHome(entry: string, home: string): string {
  if (entry === "~") return home;
  if (entry.startsWith("~/")) return `${home.replace(/\/$/, "")}/${entry.slice(2)}`;
  return entry;
}

/**
 * Without doubled slashes and a slash at the end. The part up to the last `..`
 * is resolved on disk, because after a link `..` is the parent of the link's
 * target. While it leads nowhere the path stays as written and counts as missing.
 */
export function tidy(entry: string): string {
  const parts = entry.split("/");
  const last = parts.lastIndexOf("..");
  if (last >= 0) {
    const start = parts.slice(0, last + 1).join("/");
    try {
      statSync(start);
      entry = [realpathSync(start), ...parts.slice(last + 1)].join("/");
    } catch {
      return entry;
    }
  }
  const normal = path.posix.normalize(entry);
  return normal.length > 1 ? normal.replace(/\/$/, "") : normal;
}

const swapCase = (name: string) =>
  [...name]
    .map((char) =>
      char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase(),
    )
    .join("");

/** The entries that one path segment matches; a leading dot too, since for a denied folder more is safer. */
async function named(folder: string, pattern: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    const exact = fnmatchcase(name, pattern);
    const other = swapCase(name);
    // On a disk that ignores case, another case names the same folder.
    if (
      exact ||
      (fnmatchcase(name.toLowerCase(), pattern.toLowerCase()) &&
        name !== other &&
        (await present(path.join(folder, other))) &&
        (await sameFolder(path.join(folder, name), path.join(folder, other))))
    ) {
      found.push(path.join(folder, name));
    }
  }
  return found;
}

export type Expansion = { folders: string[]; problem: string };

/** The folders an allow or deny entry names now, and what is wrong when that cannot be told. */
export async function expand(entry: string): Promise<Expansion> {
  if (!isPattern(entry)) return { folders: [entry], problem: await absence(entry) };
  const parts = entry.split("/");
  const first = parts.findIndex(isPattern);
  const start = parts.slice(0, first).join("/") || "/";
  const missing = await absence(start);
  if (missing) return { folders: [], problem: `${start} ${missing}` };
  let found = [start];
  for (const part of parts.slice(first)) {
    const step: string[] = [];
    for (const place of found) {
      if (!isPattern(part)) {
        step.push(path.join(place, part));
        continue;
      }
      try {
        step.push(...(await named(place, part)));
      } catch {
        return { folders: [], problem: `${place} cannot be read` };
      }
    }
    found = [];
    for (const place of step) {
      const issue = await absence(place);
      if (issue === "cannot be read") {
        return { folders: [], problem: `${place} ${issue}` };
      }
      if (issue === "") found.push(place);
    }
  }
  // A folder whose own name holds such a character still means itself.
  if (!found.includes(entry) && (await isFolder(entry))) found.push(entry);
  return { folders: found, problem: "" };
}

export async function firstLine(file: string): Promise<string> {
  const handle = await open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]!.trim();
  } finally {
    await handle.close();
  }
}
