import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { BookError, loadBook } from "../src/book.js";
import { folderRefusal } from "../src/folders.js";
import { fnmatchcase } from "../src/python-text.js";
import { cachedQuota, lowest, parseLimits } from "../src/quota.js";
import { makeWorld } from "./world.js";

// These answers are written down, so they hold without a copy of mothership;
// parity.test.ts compares many more with the original.
let world: ReturnType<typeof makeWorld>;
beforeAll(() => {
  world = makeWorld();
});
afterAll(() => world.dispose());

it.each(["?", "[😀]", "[😀-🙏]", "[!😃]", "[\ue000-😀]"])("matches one Unicode character with %s", (pattern) => {
  expect(fnmatchcase("😀", pattern)).toBe(true);
  expect(fnmatchcase("😀a", pattern)).toBe(false);
  expect(fnmatchcase("😀", "[😀-\ue000]")).toBe(false);
  expect(fnmatchcase("😀", "[🙏-😀]")).toBe(false);
});

it("uses the negation left after Python drops a backwards Unicode range", () => {
  expect(fnmatchcase("a", "[😀--!]")).toBe(true);
});

async function read(rules: string) {
  const file = world.at("subscriptions.ini");
  writeFileSync(file, `[subscription one]\nclient = claude\n${rules}\n`);
  return (await loadBook(file, world.root))![0]!;
}

it.each([
  ["no rules", "", "work/app", false],
  ["a denied folder", "deny = ~/work", "work/app", true],
  ["a folder beside the denied one", "deny = ~/work", "code/own", false],
  ["outside every allowed folder", "allow = ~/code", "work/app", true],
  ["inside an allowed folder", "allow = ~/code", "code/own", false],
])("%s", async (_name, rules, place, refused) => {
  expect((await folderRefusal(await read(rules), world.at(place))) !== null).toBe(refused);
});

it.each(["client = other", "deni = ~/work", "deny = work", "quota_stop = 120", "mcp = none\n  deny = ~/work"])(
  "refuses a file with %j",
  async (line) => {
    await expect(read(line)).rejects.toBeInstanceOf(BookError);
  },
);

it("takes the smaller of the two limits, and none when both are missing", () => {
  const windows = parseLimits(
    '{"FiveHour":1,"FiveReset":"2027-01-01T05:00:00Z","Weekly":8,"WeekReset":"2027-01-06T00:00:00Z"}',
  );
  expect(lowest(windows, Date.parse("2027-01-01T04:00:00Z"))?.left).toBe(1);
  // The five-hour limit is back; the weekly one still holds.
  expect(lowest(windows, Date.parse("2027-01-01T06:00:00Z"))?.left).toBe(8);
  expect(lowest(parseLimits('{"FiveHour":null}'), 0)).toBeNull();
});

it("asks once at a time, remembers the answer, and does not wait for a slow one", async () => {
  let calls = 0;
  let clock = 0;
  let release = () => {};
  const quotas = cachedQuota(
    () => {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve([{ left: 50, resetsAt: null }]);
      });
    },
    () => {},
    () => clock,
  );
  expect(await Promise.all([quotas.get("one", 10), quotas.get("one", 10)])).toEqual([null, null]);
  release();
  expect(await quotas.get("one", 1_000)).toEqual({ left: 50, resetsAt: null });
  expect(calls).toBe(1);
  clock = 121_000;
  // The new answer is late, so the last one counts.
  expect(await quotas.get("one", 10)).toEqual({ left: 50, resetsAt: null });
  expect(calls).toBe(2);
});

it("keeps the last quota when a reading fails, until its reset", async () => {
  let clock = 0;
  const answers = [{ left: 1, resetsAt: new Date(500_000).toISOString() }];
  const quotas = cachedQuota(
    async () => {
      const answer = answers.pop();
      if (answer === undefined) throw new Error("offline");
      return [answer];
    },
    () => {},
    () => clock,
  );
  expect((await quotas.get("one", 100))?.left).toBe(1);
  clock = 200_000;
  expect((await quotas.get("one", 100))?.left).toBe(1);
  clock = 500_000;
  expect(await quotas.get("one", 100)).toBeNull();
  expect(quotas.peek("one")).toBeNull();
});

it("asks for the quota again soon after a failure", async () => {
  let now = 0;
  let fails = true;
  const quotas = cachedQuota(
    async () => {
      if (fails) throw new Error("no answer");
      return [{ left: 3, resetsAt: null }];
    },
    () => undefined,
    () => now,
  );
  expect(await quotas.get("a", 1000)).toBeNull();
  fails = false;
  now = 11_000;
  expect((await quotas.get("a", 1000))?.left).toBe(3);
});
