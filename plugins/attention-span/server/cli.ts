import { spawn } from "node:child_process";
import type { CliStatus } from "../shared/setup";
import { FIXTURE } from "./fixture-mode";
import { Waiting } from "./source";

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

// How long a host that asked to wait without saying how long is left alone.
export const WAIT_MS = 60_000;

// A host said there were too many requests, where what asked can't wait it out itself; `patient` does.
export class TooMany extends Error {
  constructor(
    message: string,
    readonly ms = WAIT_MS,
  ) {
    super(message);
  }
}

// After too many requests a host is asked nothing until it may be, for whomever, a tap too [GH-01]: one source's, or one
// CLI's, by host where it reaches several.
export function backOff(site: string, now: () => number) {
  const until = new Map<string, number>();
  const limits = {
    // Fails while `host` is to be asked nothing; nothing was sent.
    check(host = ""): void {
      const at = until.get(host) ?? 0;
      if (at > now()) throw new Waiting(site, at, false, now());
    },
    // What to fail with now that `host` said too many: nothing is asked of it for `ms`.
    limited(ms = WAIT_MS, host = ""): Waiting {
      const at = Math.max(until.get(host) ?? 0, now() + ms);
      until.set(host, at);
      return new Waiting(site, at, true, now());
    },
  };
  // `ask`, sent only while `host` may be asked, and waited out once it fails with TooMany.
  const patient = <F extends (...args: never[]) => Promise<unknown>>(ask: F, host = ""): F =>
    (async (...args: Parameters<F>) => {
      limits.check(host);
      try {
        return await ask(...args);
      } catch (error) {
        throw error instanceof TooMany ? limits.limited(error.ms, host) : error;
      }
    }) as F;
  return { ...limits, patient };
}

// A CLI's words with no email address in them, as some name the account [PRIV-01].
export const withoutEmails = (text: string): string => text.replace(/\S+@\S+/g, "…");

// A CLI's status when asking it failed [SET-01]: still signed in as `known` while its host only asks to wait; not there,
// as `missing` says; or what went wrong, and whether that was no answer at all.
export function failedStatus(error: unknown, missing: new () => Error, known: string | null): CliStatus {
  if (error instanceof Waiting && known) return { found: true, login: known, error: null };
  return { found: !(error instanceof missing), login: null, error: (error as Error).message, ...(error instanceof NoAnswer ? { unanswered: true } : {}) };
}
