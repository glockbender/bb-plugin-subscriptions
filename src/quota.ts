import { execFile } from "node:child_process";
import path from "node:path";
import { z } from "zod";

export type Quota = { left: number; resetsAt: string | null };
export type ReadQuota = (subscription: string) => Promise<Quota | null>;

const limitsSchema = z.object({
  FiveHour: z.number().nullish(),
  FiveReset: z.string().nullish(),
  Weekly: z.number().nullish(),
  WeekReset: z.string().nullish(),
});

export function parseLimits(text: string): Quota | null {
  const limits = limitsSchema.parse(JSON.parse(text));
  const windows = [
    { left: limits.FiveHour, resetsAt: limits.FiveReset ?? null },
    { left: limits.Weekly, resetsAt: limits.WeekReset ?? null },
  ].filter((window): window is Quota => typeof window.left === "number");
  return windows.sort((a, b) => a.left - b.left)[0] ?? null;
}

/** `mothership agent limits` asks the vendor's own client; no token passes through here. */
export function quotaFromMothership(home: string): ReadQuota {
  // A server started from the desktop has a short PATH.
  const PATH = [process.env.PATH, path.join(home, ".local/bin")]
    .filter(Boolean)
    .join(path.delimiter);
  return (subscription) =>
    new Promise((resolve, reject) => {
      execFile(
        "mothership",
        ["agent", "limits", "--subscription", subscription],
        { env: { ...process.env, PATH }, timeout: 20_000 },
        (error, stdout) => {
          if (error) {
            reject(new Error(`mothership agent limits failed: ${error.code ?? "timeout"}`));
            return;
          }
          try {
            resolve(parseLimits(stdout));
          } catch {
            reject(new Error("mothership agent limits printed something unexpected"));
          }
        },
      );
    });
}

const FRESH_MILLISECONDS = 2 * 60_000;

/** Remembers an answer for two minutes; a caller that cannot wait gets null and the answer lands later. */
export function cachedQuota(
  read: ReadQuota,
  onError: (message: string) => void,
  now: () => number = Date.now,
) {
  const known = new Map<string, { at: number; quota: Quota | null }>();
  const running = new Map<string, Promise<Quota | null>>();
  const fresh = (name: string) => {
    const entry = known.get(name);
    return entry !== undefined && now() - entry.at < FRESH_MILLISECONDS ? entry : undefined;
  };
  const start = (name: string) => {
    const current = running.get(name);
    if (current !== undefined) return current;
    const reading = read(name)
      .catch((error: unknown) => {
        onError(error instanceof Error ? error.message : String(error));
        return null;
      })
      .then((quota) => {
        known.set(name, { at: now(), quota });
        running.delete(name);
        return quota;
      });
    running.set(name, reading);
    return reading;
  };
  return {
    peek: (name: string): Quota | null => fresh(name)?.quota ?? null,
    async get(name: string, waitMilliseconds: number): Promise<Quota | null> {
      const entry = fresh(name);
      if (entry !== undefined) return entry.quota;
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMilliseconds);
      });
      try {
        return await Promise.race([start(name), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
