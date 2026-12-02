import { parse } from "node:path";
import { type CliAnswer, runCli } from "./cli";
import { parsed } from "./glab";
import { Waiting } from "./source";

// Everything on Bitbucket goes through the machine's existing bkt login; no token is asked for, read or stored [SEC-01].

export class NoBkt extends Error {
  constructor() {
    super("The Bitbucket CLI (bkt) isn't on the daemon's PATH.");
  }
}

// Outside any repository, whose remote bkt would go by. Always with a timeout.
export const runBkt = (args: string[], { timeoutMs }: { timeoutMs: number }): Promise<CliAnswer> =>
  runCli("bkt", args, { site: "Bitbucket", missing: NoBkt, timeoutMs, cwd: parse(process.cwd()).root });
export type RunBkt = typeof runBkt;

// What bkt said went wrong, by Bitbucket's status where it gave one: "Error: 404 Not Found: …".
export class BktError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
export const signedOut = (error: unknown): boolean => error instanceof BktError && (error.status === 401 || /no active context|not logged in|no credentials/i.test(error.message));
export const notFound = (error: unknown): boolean => error instanceof BktError && error.status === 404;

const WAIT_MS = 60_000;

// One request to Bitbucket Cloud's API, by its path, like "/user". After too many, nothing is asked for a while, a tap too [GH-01].
export function asking(run: RunBkt, now: () => number) {
  let until = 0;
  return async <T>(
    path: string,
    { params = {}, method = "GET", body, timeoutMs = 30_000 }: { params?: Record<string, string>; method?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> => {
    if (until > now()) throw new Waiting("Bitbucket", until, false, now());
    const args = [
      "api",
      path,
      "--method",
      method,
      "--json",
      ...Object.entries(params).flatMap(([key, value]) => ["--param", `${key}=${value}`]),
      ...(body === undefined ? [] : ["--input", JSON.stringify(body)]),
    ];
    const answer = await run(args, { timeoutMs });
    if (answer.code !== 0) {
      const said =
        answer.stderr
          .replace(/\s+/g, " ")
          .trim()
          .replace(/^Error: /, "") || `bkt exited with ${answer.code}`;
      const status = Number(/^(\d{3})\b/.exec(said)?.[1]) || undefined;
      if (status === 429) throw new Waiting("Bitbucket", (until = now() + WAIT_MS), true, now());
      throw new BktError(said.replace(/\S+@\S+/g, "…"), status);
    }
    const found = answer.stdout.trim() ? parsed<T>(answer.stdout) : (null as T);
    if (found === null && answer.stdout.trim()) throw new BktError("bkt didn't answer in JSON");
    return found as T;
  };
}
export type AskBkt = ReturnType<typeof asking>;
