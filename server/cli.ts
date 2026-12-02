import { spawn } from "node:child_process";
import { FIXTURE } from "./fixture-mode";

export interface CliAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

export class NoAnswer extends Error {
  constructor(site: string, ms: number) {
    super(`${site} didn't answer within ${Math.round(ms / 1000)} s`);
  }
}

// One run of a provider's command line, with what it printed. `missing` is the failure when it isn't there. `timeoutMs` stops it
// and fails the call when its site takes longer.
export function runCli(
  command: string,
  args: string[],
  { site, missing, input = "", timeoutMs, cwd, env }: { site: string; missing: new () => Error; input?: string; timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<CliAnswer> {
  if (FIXTURE) return Promise.reject(new Error(`${site} is off in fixture mode.`));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], cwd, env });
    // Kept as bytes until the end: a character may come in two pieces.
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = timeoutMs
      ? setTimeout(() => {
          child.kill();
          reject(new NoAnswer(site, timeoutMs));
        }, timeoutMs)
      : undefined;
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new missing() : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
    child.stdin.on("error", () => {}); // gone before it read its input; its exit says why
    child.stdin.end(input);
  });
}

export function parsed<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null; // a sign-in or network failure
  }
}
