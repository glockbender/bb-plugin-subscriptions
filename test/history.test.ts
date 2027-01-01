import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copyHistory } from "../src/history.js";

const ID = "6ab549f3-9396-463b-903a-dc01c77cba5b";
let root: string;
const at = (relative: string) => path.join(root, relative);
const write = (place: string, text: string) => {
  mkdirSync(path.dirname(at(place)), { recursive: true });
  writeFileSync(at(place), text);
};
const read = (place: string) => readFileSync(at(place), "utf8");
const copy = (from = "a", to = "b", id = ID) => copyHistory(at(from), at(to), id);

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "history-")));
  write(`a/projects/-x/${ID}.jsonl`, "one\n");
  mkdirSync(at("b"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("copies the session with its subagents and tool results, and leaves no other file", async () => {
  write(`a/projects/-x/${ID}/subagents/agent-1.jsonl`, "sub");
  write(`a/projects/-x/${ID}/tool-results/r.txt`, "result");
  write("a/projects/-x/other.jsonl", "other");
  await copy();
  expect(read(`b/projects/-x/${ID}.jsonl`)).toBe("one\n");
  expect(read(`b/projects/-x/${ID}/subagents/agent-1.jsonl`)).toBe("sub");
  expect(read(`b/projects/-x/${ID}/tool-results/r.txt`)).toBe("result");
  expect(readdirSync(at("b/projects/-x")).sort()).toEqual([ID, `${ID}.jsonl`]);
  expect(read(`a/projects/-x/${ID}.jsonl`)).toBe("one\n");
});

it("replaces an earlier copy that this one continues, and keeps one that says more", async () => {
  await copy();
  write(`a/projects/-x/${ID}.jsonl`, "one\ntwo\n");
  await copy();
  expect(readdirSync(at("b/projects/-x"))).toEqual([`${ID}.jsonl`]);
  write(`b/projects/-x/${ID}.jsonl`, "one\ntwo\nonly here\n");
  await copy();
  expect(read(`b/projects/-x/${ID}.jsonl`)).toBe("one\ntwo\n");
  const kept = readdirSync(at("b/projects/-x")).filter((name) => name.includes(".before-move-"));
  expect(kept).toHaveLength(1);
  expect(read(`b/projects/-x/${kept[0]}`)).toContain("only here");
});

it("keeps subagent files and tool results that say more than the copy", async () => {
  write(`a/projects/-x/${ID}/subagents/agent-1.jsonl`, "sub\n");
  await copy();
  write(`a/projects/-x/${ID}/subagents/agent-1.jsonl`, "sub\nmore\n");
  await copy();
  expect(readdirSync(at("b/projects/-x")).sort()).toEqual([ID, `${ID}.jsonl`]);
  write(`b/projects/-x/${ID}/tool-results/only-here.txt`, "result");
  await copy();
  const kept = readdirSync(at("b/projects/-x")).filter((name) => name.includes(".before-move-"));
  expect(kept).toHaveLength(1);
  expect(read(`b/projects/-x/${kept[0]}/tool-results/only-here.txt`)).toBe("result");
  expect(readdirSync(at(`b/projects/-x/${ID}`))).toEqual(["subagents"]);
});

it("leaves a history that both profiles share alone", async () => {
  symlinkSync(at("a/projects"), at("b/projects"));
  await copy();
  expect(readdirSync(at("a/projects/-x"))).toEqual([`${ID}.jsonl`]);
});

it("takes nothing but a session id for a file name", async () => {
  write("a/projects/secret.jsonl", "secret");
  await expect(copy("a", "b", "../secret")).rejects.toThrow(/no Claude session/);
  await expect(copy("b", "a")).rejects.toThrow(/is not in/);
  expect(existsSync(at("b/projects"))).toBe(false);
});
