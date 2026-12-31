import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BookError, loadBook } from "../src/book.js";
import { folderRefusal } from "../src/folders.js";
import { fnmatchcase } from "../src/python-text.js";
import { reduceAddress, RemoteError } from "../src/remotes.js";
import { fileWith, makeWorld, RULES } from "./world.js";

const SCRIPTS =
  process.env.MOTHERSHIP_SCRIPTS ??
  path.join(homedir(), "PersonalProjects/mothership/plugins/mothership/scripts");

/** Repeatable: a failure names a seed that fails again. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    pick: <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!,
    upTo: (limit: number) => Math.floor(next() * limit),
  };
}

const LINES = [
  "[subscription a]", "[subscription b]", " [subscription c]", "[subscription  d ] tail",
  "[policy]", "[other]", "[subscription]", "[subscription bad name]", "[]", "[subscription e",
  "client = claude", "client: codex", "client = gemini", "CLIENT = claude", "client", "= x",
  "profile = ~/.claude-a", "profile = ~/.claude-b", "profile = relative", "profile = ~/a, ~/b",
  "profile = ~/.claude-a/../.claude-b/", "profile =", "purpose = one two", "purpose = x # not a comment",
  "deny = ~/work", "  deny = ~/work", "\tdeny = ~/plain", "deny =", "  ~/work,", "  ~/plain", "deny = ~//work//app/",
  "allow = ~/code, ~/plain", "deny_remote = git.example.com", "deny_remote = https://x.y/z",
  "deny_remote = github.com/owner/", "deny_remote = a@b", "deny_remote = ~/work", "deny_remote = x.git",
  "quota_stop = 5", "quota_stop = 30", "quota_stop = 0", "quota_threshold = 10", "quota_threshold = 25",
  "quota_threshold = many", "order = 1", "order = 2", "order = -1", "order = 0000001", "when_low = ask",
  "when_low = never", "may_change = effort, model", "may_change = all", "keep_events = 7", "keep_events = 400",
  "", "   ", "# comment", "  ; comment", "unknown = 1", "\u00a0client = claude", "\ufeff", "order = 3\r",
];

const GOOD_LINES = [
  "[subscription b]\nclient = codex", "[policy]\nquota_stop = 5", "[policy]\nquota_threshold = 40",
  "profile = ~/.claude-a", "purpose = one   two", "PURPOSE: x # not a comment", "deny = ~/work",
  "deny =\n  ~/work,\n\t~//plain/", "allow = ~/code, ~/plain/../code", "deny_remote = git.example.com/",
  "quota_stop = 7", "quota_threshold = 60", "order = 3", "order = 0000001", "", "# comment", "  ; comment",
  "order = 2\r", "when_low = defer", "\u00a0purpose = y", "mcp = none",
  "mcp = none\n  deny = ~/work", "mcp = one, none", "mcp = bad name", "mcp =",
];

function randomFile(seed: number): string {
  const { pick, upTo } = random(seed);
  if (seed % 2 === 0) {
    const lines = Array.from({ length: upTo(5) + 1 }, () => pick(GOOD_LINES));
    return ["[subscription z]", "client = claude", ...new Set(lines)].join("\n");
  }
  // Most files start well, so that they get past the first line.
  const lines = seed % 5 === 0 ? [] : ["[subscription z]", "client = claude"];
  for (let count = upTo(9) + 1; count > 0; count -= 1) lines.push(pick(LINES));
  return lines.join("\n");
}

const ADDRESSES = [
  "https://git.x.example/team/app.git", "https://GIT.X.example:8443/Team/App.git/",
  "https://reader:t0ken@git.x.example/team/app.git", "ssh://git@git.x.example:22/a", "git@h:a/b.git",
  "h:a", "user@[::1]:a/b", "ssh://git@[2001:db8::1]:22/a", "file:///a/b", "FILE:///a", "/a/b", "../a",
  "./a:b", "a/b:c", "ext::ssh -x h:a", "https:///nohost", ":x", "@:x", "https://h", "https://h//a//b.GIT",
  "hg::https://h/a", "", "u@v@h:a", "[h]:a", "https://h:80", "git+ssh://h/a?b#c",
];

describe.skipIf(!existsSync(SCRIPTS))("the same answers as mothership", () => {
  const world = makeWorld();
  afterAll(world.dispose);
  const files: string[] = [];
  const write = (text: string) => {
    const file = path.join(world.root, "settings", `${files.length}.ini`);
    writeFileSync(file, text);
    files.push(file);
    return file;
  };
  const names: [string, string][] = [];
  const places: [string, string][] = [];
  let answer: {
    books: unknown[];
    refusals: (string | null)[];
    names: boolean[];
    addresses: unknown[];
  };

  beforeAll(() => {
    mkdirSync(path.join(world.root, "settings"));
    for (const rules of Object.values(RULES)) {
      const file = write(fileWith(rules));
      for (const place of world.places) places.push([file, place]);
    }
    for (let seed = 1; seed <= 3000; seed += 1) write(randomFile(seed));
    for (let seed = 1; seed <= 4000; seed += 1) {
      const { pick, upTo } = random(seed * 7919);
      const text = (from: string) =>
        Array.from({ length: upTo(6) + 1 }, () => pick([...from])).join("");
      names.push([text("abcz-]!^\\."), text("abz*?[]!-^\\.")]);
    }
    const said = execFileSync(
      "python3",
      [fileURLToPath(new URL("mothership_bridge.py", import.meta.url)), SCRIPTS],
      {
        input: JSON.stringify({ home: world.root, files, places, names, addresses: ADDRESSES }),
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, HOME: world.root, PYTHONDONTWRITEBYTECODE: "1" },
      },
    );
    answer = JSON.parse(said.toString());
  }, 60_000);

  it("reads settings files", async () => {
    let read = 0;
    for (const [index, file] of files.entries()) {
      const own = await loadBook(file, world.root).catch((error) => {
        if (error instanceof BookError) return "refused";
        throw error;
      });
      if (Array.isArray(own)) read += 1;
      expect(own, `file ${index}`).toEqual(answer.books[index]);
    }
    // Without files that both accept, agreement would only mean "both refuse".
    expect(read).toBeGreaterThan(500);
    expect(files.length - read).toBeGreaterThan(200);
  }, 60_000);

  it("judges folders", async () => {
    const own = await Promise.all(
      places.map(async ([file, place]) =>
        folderRefusal((await loadBook(file, world.root))![0]!, place),
      ),
    );
    const differ = places.flatMap(([file, place], index) =>
      own[index] === answer.refusals[index]
        ? []
        : [{ rules: Object.keys(RULES)[files.indexOf(file)], place, own: own[index], theirs: answer.refusals[index] }],
    );
    expect(differ).toEqual([]);
    expect(own.filter((reason) => reason === null).length).toBeGreaterThan(100);
    expect(own.filter((reason) => reason !== null).length).toBeGreaterThan(100);
  }, 60_000);

  it("matches patterns and addresses", () => {
    expect(names.map(([name, pattern]) => fnmatchcase(name, pattern))).toEqual(answer.names);
    expect(
      ADDRESSES.map((address) => {
        try {
          return reduceAddress(address);
        } catch (error) {
          if (error instanceof RemoteError) return "refused";
          throw error;
        }
      }),
    ).toEqual(answer.addresses);
  });
});
