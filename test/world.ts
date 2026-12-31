import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A home folder with repositories whose remotes are never fetched. */
export function makeWorld() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "bb-subscriptions-")));
  const at = (...parts: string[]) => path.join(root, ...parts);
  const folder = (...parts: string[]) => {
    mkdirSync(at(...parts), { recursive: true });
    return at(...parts);
  };
  const git = (where: string, ...args: string[]) =>
    execFileSync("git", ["-C", where, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
      },
    });
  const repository = (where: string, remote?: string) => {
    folder(where);
    git(at(where), "init", "-q", "-b", "main");
    if (remote) git(at(where), "remote", "add", "origin", remote);
    return at(where);
  };

  for (const name of [".claude-a", ".claude-b", ".codex-a", "plain/deep", "we[i]rd/in"]) folder(name);
  repository("work/app", "https://git.denied.example/team/app.git");
  repository("work/own", "https://github.com/someone/own.git");
  repository("work/bare-of-remotes");
  repository("code/app", "ssh://git@git.denied.example:2222/team/app.git");
  repository("code/own", "git@github.com:Someone/Own.git");
  repository("code/org", "https://github.com/Denied-Org/x");
  repository("code/no-remote");
  folder("code/own/src/deep");
  repository("code/local-clone", at("work/app"));
  repository("code/lost-clone", at("gone"));
  repository("code/rewritten", "short:team/app.git");
  git(at("code/rewritten"), "config", "url.https://git.denied.example/.insteadOf", "short:");
  repository("code/pushes", "https://github.com/someone/pushes.git");
  git(at("code/pushes"), "remote", "set-url", "--push", "origin", "https://git.denied.example/p.git");
  repository("code/outer", "https://github.com/someone/outer.git");
  repository("code/outer/vendor/inner", "https://git.denied.example/inner.git");
  for (const name of ["work/app", "code/own", "work/bare-of-remotes"]) {
    git(at(name), "commit", "-q", "--allow-empty", "-m", "x");
    git(at(name), "worktree", "add", "-q", at("trees", name.replace("/", "-")), "-b", "copy");
  }
  folder("trees/lost");
  writeFileSync(at("trees/lost/.git"), "gitdir: /nowhere/at/all\n");
  folder("code/not-a-repo/.git");
  symlinkSync(at("work"), at("link-to-work"));
  symlinkSync(at("work/app"), at("plain/link"));

  const places = [
    ".", "work", "work/app", "work/own", "work/bare-of-remotes", "code", "code/app",
    "code/own", "code/own/src/deep", "code/org", "code/no-remote", "code/local-clone",
    "code/lost-clone", "code/rewritten", "code/pushes", "code/outer",
    "code/outer/vendor", "code/not-a-repo", "trees", "trees/work-app",
    "trees/code-own", "trees/work-bare-of-remotes", "trees/lost", "plain",
    "plain/deep", "plain/link", "link-to-work", "link-to-work/own", "we[i]rd/in",
  ].map((place) => at(place));

  return { root, at, places, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

export const RULES: Record<string, string> = {
  none: "",
  deny: "deny = ~/work",
  "deny through a link": "deny = ~/link-to-work/",
  "deny in another case": "deny = ~/WORK",
  "deny missing": "deny = ~/gone",
  "deny several": "deny =\n  ~/plain,\n  ~/code/own/src",
  "deny pattern": "deny = ~/*/own",
  "deny pattern, other case": "deny = ~/CODE/O*",
  "deny pattern of nothing": "deny = ~/code/zzz*",
  "deny pattern below nothing": "deny = ~/gone/*",
  "deny weird name": "deny = ~/we[i]rd",
  "deny dots": "deny = ~/link-to-work/../plain",
  allow: "allow = ~/code",
  "allow pattern": "allow = ~/code/o*, ~/trees",
  "allow missing": "allow = ~/gone",
  "allow and deny": "allow = ~/code\ndeny = ~/code/own",
  remote: "deny_remote = git.denied.example, github.com/denied-org",
  "remote pattern": "deny_remote = *.example",
  "remote path": "deny_remote = github.com/some*/own",
  "remote and deny": "deny_remote = git.denied.example\ndeny = ~/work",
  "remote, deny, allow": "deny_remote = git.denied.example\ndeny = ~/work\nallow = ~/code, ~/work",
};

export const fileWith = (rules: string) =>
  `[subscription a]\nclient = claude\nprofile = ~/.claude-a\n${rules}\n`;
