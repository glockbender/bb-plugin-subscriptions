import { execFile } from "node:child_process";
import path from "node:path";
import { z } from "zod";

export type Quota = { left: number; resetsAt: string | null };
export type ReadQuota = (subscription: string) => Promise<Quota[]>;

const limitsSchema = z.object({
  FiveHour: z.number().nullish(),
  FiveReset: z.string().nullish(),
  Weekly: z.number().nullish(),
  WeekReset: z.string().nullish(),
});

/** Every limit the vendor reported; the smallest one that is not reset yet decides. */
export function parseLimits(text: string): Quota[] {
  const limits = limitsSchema.parse(JSON.parse(text));
  return [
    { left: limits.FiveHour, resetsAt: limits.FiveReset ?? null },
    { left: limits.Weekly, resetsAt: limits.WeekReset ?? null },
  ].filter((window): window is Quota => typeof window.left === "number");
}

export function lowest(windows: Quota[], now: number): Quota | null {
  return (
    windows
      .filter(({ resetsAt }) => resetsAt === null || !(Date.parse(resetsAt) <= now))
      .sort((a, b) => a.left - b.left)[0] ?? null
  );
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
/** Soon again after a failure: until then a low quota would hold nobody. */
const RETRY_MILLISECONDS = 10_000;

/**
 * Asks again after two minutes. Until the new answer is there, or when it fails,
 * the last one counts: before a reset the quota only shrinks, so an old answer is
 * never too strict.
 */
export function cachedQuota(
  read: ReadQuota,
  onError: (message: string) => void,
  now: () => number = Date.now,
) {
  const known = new Map<string, { until: number; windows: Quota[] }>();
  const running = new Map<string, Promise<Quota | null>>();
  const fresh = (name: string) => {
    const entry = known.get(name);
    return entry !== undefined && now() < entry.until ? entry : undefined;
  };
  const last = (name: string) => lowest(known.get(name)?.windows ?? [], now());
  const start = (name: string) => {
    const current = running.get(name);
    if (current !== undefined) return current;
    const reading = read(name)
      .then((windows) => ({ until: now() + FRESH_MILLISECONDS, windows }))
      .catch((error: unknown) => {
        onError(error instanceof Error ? error.message : String(error));
        return { until: now() + RETRY_MILLISECONDS, windows: known.get(name)?.windows ?? [] };
      })
      .then((entry) => {
        known.set(name, entry);
        running.delete(name);
        return last(name);
      });
    running.set(name, reading);
    return reading;
  };
  return {
    peek: last,
    async get(name: string, waitMilliseconds: number): Promise<Quota | null> {
      if (fresh(name) !== undefined) return last(name);
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<Quota | null>((resolve) => {
        timer = setTimeout(() => resolve(last(name)), waitMilliseconds);
      });
      try {
        return await Promise.race([start(name), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
