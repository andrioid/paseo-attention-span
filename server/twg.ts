import { parse } from "node:path";
import { type CliAnswer, runCli } from "./cli";
import { parsed } from "./glab";
import { Waiting } from "./source";

// Everything on Jira goes through the machine's existing twg login, Atlassian's CLI; no token is asked for, read or stored [SEC-01].

export class NoTwg extends Error {
  constructor() {
    super("The Atlassian CLI (twg) isn't on the daemon's PATH.");
  }
}

// Outside any repository, and always with a timeout, as a site that hangs would hold it up for good.
export const runTwg = (args: string[], { timeoutMs }: { timeoutMs: number }): Promise<CliAnswer> => runCli("twg", args, { site: "Jira", missing: NoTwg, timeoutMs, cwd: parse(process.cwd()).root });
export type RunTwg = typeof runTwg;

// What twg said went wrong. Only its own sentence: the rest of its output has the account's email address in it.
export class TwgError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
export const signedOut = (error: unknown): boolean => error instanceof TwgError && (!!error.code?.startsWith("AUTH_") || error.status === 401);
export const notFound = (error: unknown): boolean => error instanceof TwgError && error.status === 404;

export interface TwgAnswer<T> {
  data: T;
  // The site that answered.
  site?: string;
  more?: string;
}

interface Body<T> {
  data?: T;
  request?: { site?: string };
  pageInfo?: { hasNextPage?: boolean; nextCursor?: string };
  error?: { code?: string; message?: string; statusCode?: number };
}

const WAIT_MS = 60_000;

// One command's answer. After too many requests Jira is asked nothing until it may be, a tap too [GH-01].
export function asking(run: RunTwg, now: () => number) {
  let until = 0;
  return async <T>(args: string[], timeoutMs: number): Promise<TwgAnswer<T>> => {
    if (until > now()) throw new Waiting("Jira", until, false, now());
    const { code, stdout } = await run([...args, "-o", "json", "--output-summary", "none"], { timeoutMs });
    const body = parsed<Body<T>>(stdout);
    if (body?.error?.statusCode === 429) throw new Waiting("Jira", (until = now() + WAIT_MS), true, now());
    if (body?.error) throw new TwgError((body.error.message ?? `twg exited with ${code}`).replace(/\S+@\S+/g, "…"), body.error.code, body.error.statusCode);
    if (code !== 0 || body?.data === undefined || body.data === null) throw new TwgError(code ? `twg exited with ${code}` : "twg didn't answer in JSON");
    const { data, request, pageInfo } = body;
    return { data, site: request?.site?.toLowerCase(), ...(pageInfo?.hasNextPage && pageInfo.nextCursor ? { more: pageInfo.nextCursor } : {}) };
  };
}
export type AskTwg = ReturnType<typeof asking>;
