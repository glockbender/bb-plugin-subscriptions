import { constants } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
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

/** Whether a folder holds a file, or the end of one, that the other folder does not. */
async function holdsMore(folder: string, other: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const same = path.join(other, path.relative(folder, file));
    if (!(await isFile(same)) || !(await continues(same, file))) return true;
  }
  return false;
}

/**
 * Copies a session, with its subagents and stored tool results, from one profile
 * folder to another. The original stays where it is.
 */
export async function copyHistory(
  from: string, to: string, id: string, beforeInstall: () => Promise<void> = async () => {},
): Promise<void> {
  // The id becomes part of a path.
  if (!SESSION_ID.test(id)) throw new HistoryError("This thread has no Claude session to move.");
  const source = await sessionFile(from, id);
  if (source === null) throw new HistoryError(`The history of this thread is not in ${from}.`);
  const folder = path.join(to, "projects", path.basename(path.dirname(source)));
  // Two profiles may share their history through a link.
  if (await sameFolder(path.dirname(source), folder)) return beforeInstall();

  const target = path.join(folder, `${id}.jsonl`);
  const extras = path.join(path.dirname(source), id);
  const extrasTarget = path.join(folder, id);
  const kept = `before-move-${Date.now()}`;
  const before = await stat(source);
  // Even a temporary copy in the destination would disclose the conversation.
  const stage = await mkdtemp(path.join(path.dirname(source), ".moving-"));
  let local = stage;
  try {
    await copyFile(source, path.join(stage, "history"), constants.COPYFILE_EXCL);
    const hasExtras = await isFolder(extras);
    if (hasExtras) await cp(extras, path.join(stage, "extras"), { recursive: true });
    const after = await stat(source);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new HistoryError("The thread is still writing its history. Try again when it is idle.");
    }
    await beforeInstall();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if ((await stat(folder)).dev !== before.dev) {
      // rename cannot cross filesystems.
      local = await mkdtemp(path.join(folder, ".moving-"));
      await cp(stage, local, { recursive: true });
    }
    const temporary = path.join(local, "history");
    const extrasTemporary = path.join(local, "extras");
    if (hasExtras) {
      if (await isFolder(extrasTarget)) {
        if (await holdsMore(extrasTarget, extrasTemporary)) {
          await rename(extrasTarget, `${extrasTarget}.${kept}`);
        } else await rm(extrasTarget, { recursive: true });
      }
      await rename(extrasTemporary, extrasTarget);
    }
    // An earlier move left a copy here. Normally it is the beginning of this one.
    if ((await isFile(target)) && !(await continues(temporary, target))) {
      await rename(target, `${target}.${kept}`);
    }
    await rename(temporary, target);
  } finally {
    if (local !== stage) await rm(local, { recursive: true, force: true });
    await rm(stage, { recursive: true, force: true });
  }
}
