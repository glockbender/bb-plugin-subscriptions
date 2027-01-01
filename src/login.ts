import { execFile } from "node:child_process";
import { desktopCodex } from "./program.js";

type Login = "chatgpt" | "key" | "unknown";

function check(program: string, env: NodeJS.ProcessEnv): Promise<Login> {
  return new Promise((resolve) => {
    // Both output streams and the error can include parts of a key. Keep only the verdict.
    execFile(program, ["login", "status"], {
      env, timeout: 1_000, killSignal: "SIGKILL", maxBuffer: 16_384,
    }, (error, stdout, stderr) => {
      if (error) return resolve("unknown");
      const answer = `${stderr}\n${stdout}`;
      if (/^(?:API key configured|Logged in (?:using|with) (?:an? |Amazon Bedrock )?API key)\b/im.test(answer)) {
        return resolve("key");
      }
      resolve(/^Logged in using ChatGPT\s*$/im.test(answer) ? "chatgpt" : "unknown");
    });
  });
}

/** Share one short check across the picker and both admission checks. */
export function codexLogin(applications: string, home: string, PATH: string | undefined) {
  const cache = new Map<string, { until: number; login: Promise<Login> }>();
  return (folder: string): Promise<Login> => {
    const program = desktopCodex(applications) ?? (PATH ? "codex" : undefined);
    if (!program) return Promise.resolve("unknown");
    const key = `${program}\0${folder}`;
    const previous = cache.get(key);
    if (previous && previous.until > Date.now()) return previous.login;
    const login = check(program, { HOME: home, PATH, CODEX_HOME: folder }).catch(() => "unknown" as const);
    cache.set(key, { until: Date.now() + 10_000, login });
    return login;
  };
}
