import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, cp, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isFile, isFolder, sameFolder } from "./paths.js";

/** A reason that the user is meant to read. */
export class HistoryError extends Error {}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Claude keeps a session as projects/<folder it ran in>/<id>.jsonl. */
async function sessionFile(profile: string, id: string): Promise<string | null> {
  const projects = path.join(profile, "projects");
  const found: { file: string; changed: number }[] = [];
  for (const name of await readdir(projects).catch(() => [])) {
    const file = path.join(projects, name, `${id}.jsonl`);
    if (await isFile(file)) found.push({ file, changed: (await stat(file)).mtimeMs });
  }
  return found.sort((a, b) => b.changed - a.changed)[0]?.file ?? null;
}

/** Whether `longer` begins with all of `shorter`: then it holds nothing that would be lost. */
async function continues(longer: string, shorter: string): Promise<boolean> {
  const [a, b] = [await open(longer), await open(shorter)];
  try {
    const size = (await b.stat()).size;
    if ((await a.stat()).size < size) return false;
    const [left, right] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (let at = 0; at < size; ) {
      const want = Math.min(left.length, size - at);
      const [x, y] = await Promise.all([a.read(left, 0, want, at), b.read(right, 0, want, at)]);
      const got = Math.min(x.bytesRead, y.bytesRead);
      if (got === 0 || left.compare(right, 0, got, 0, got) !== 0) return false;
      at += got;
    }
    return true;
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}

/**
 * Copies a session, with its subagents and stored tool results, from one profile
 * folder to another. The original stays where it is.
 */
export async function copyHistory(from: string, to: string, id: string): Promise<void> {
  // The id becomes part of a path.
  if (!SESSION_ID.test(id)) throw new HistoryError("This thread has no Claude session to move.");
  const source = await sessionFile(from, id);
  if (source === null) throw new HistoryError(`The history of this thread is not in ${from}.`);
  const folder = path.join(to, "projects", path.basename(path.dirname(source)));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Two profiles may share their history through a link.
  if (await sameFolder(path.dirname(source), folder)) return;

  const target = path.join(folder, `${id}.jsonl`);
  const temporary = `${target}.${randomUUID()}.moving`;
  const before = await stat(source);
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    const after = await stat(source);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new HistoryError("The thread is still writing its history. Try again when it is idle.");
    }
    const extras = path.join(path.dirname(source), id);
    if (await isFolder(extras)) await cp(extras, path.join(folder, id), { recursive: true });
    // An earlier move left a copy here. Normally it is the beginning of this one.
    if ((await isFile(target)) && !(await continues(temporary, target))) {
      await rename(target, `${target}.before-move-${Date.now()}`);
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}
