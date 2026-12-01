import { parse } from "node:path";
import { type CliAnswer, runCli } from "./cli";
import { Waiting } from "./source";

// Everything on GitLab goes through the machine's existing glab login; no token is asked for, read or stored [SEC-01].

export class NoGlab extends Error {
  constructor() {
    super("The GitLab CLI (glab) isn't on the daemon's PATH.");
  }
}

// Outside any repository, whose remotes and own config glab would go by. Always with a timeout: a host that hangs would hold it up
// for good.
export const runGlab = (args: string[], { input, timeoutMs }: { input?: string; timeoutMs: number }): Promise<CliAnswer> =>
  runCli("glab", args, { site: "GitLab", missing: NoGlab, input, timeoutMs, cwd: parse(process.cwd()).root, env: { ...process.env, GIT_DIR: undefined, GLAB_NO_PROMPT: "1" } });

export type RunGlab = typeof runGlab;

// GitLab's too many requests, as glab says it. "retry after 26s", or longer ones as Go writes them.
const TOO_MANY = /\bHTTP 429\b|\b429 Too Many Requests\b|\b429 \{|rate limited by/i;
const RETRY_AFTER = /retry[- ]after:? (?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)(?:\.\d+)?s?)?/i;
const WAIT_S = 60;

// glab, that asks nothing of a host with too many requests until it may, for whomever, a tap too [GH-01].
export function patient(run: RunGlab, now: () => number): RunGlab {
  const until = new Map<string, number>();
  const wait = (host: string) => {
    const left = Math.ceil(((until.get(host) ?? 0) - now()) / 1000);
    if (left > 0) throw new Waiting(`GitLab takes no requests for the next ${left} s, as there were too many.`, until.get(host)!);
  };
  return async (args, options) => {
    const at = args.indexOf("--hostname");
    const host = at < 0 ? null : args[at + 1];
    if (host) wait(host);
    const answer = await run(args, options);
    // What else it prints may be anyone's words. glab's check of a sign-in has them in its answer.
    const said = args[0] === "auth" ? `${answer.stderr} ${answer.stdout}` : answer.code === 0 ? "" : answer.stderr;
    if (host && TOO_MANY.test(said)) {
      const [, h = 0, m = 0, s = 0] = RETRY_AFTER.exec(said) ?? [];
      const seconds = Number(h) * 3600 + Number(m) * 60 + Number(s) || WAIT_S;
      until.set(host, Math.max(until.get(host) ?? 0, now() + seconds * 1000));
      wait(host);
    }
    return answer;
  };
}

// What glab said went wrong, in one line: it prints a boxed "ERROR".
export function glabError({ code, stderr }: CliAnswer): string {
  return stderr.replace(/\s+/g, " ").replace(/^ ?ERROR /, "").trim() || `glab exited with ${code}`;
}

export function parsed<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null; // a sign-in or network failure
  }
}

// A query's partial error, with the path of what it left null.
export interface GitLabError {
  message: string;
  path?: (string | number)[];
}
export interface GitLabAnswer<T> {
  data: T;
  errors: GitLabError[];
}

// GitLab's answer to one query, on the host named and no other. Partial errors still return the data that resolved.
// `missing` collects the optional fields (`optional`, as "Type.field") an older GitLab doesn't have; the query is sent again
// without them, so it answers with less rather than not at all.
export async function gitLabQuery<T>(
  run: RunGlab,
  host: string,
  build: (missing: ReadonlySet<string>) => string,
  variables: Record<string, unknown>,
  { optional, missing, timeoutMs }: { optional: readonly string[]; missing: Set<string>; timeoutMs: number },
): Promise<GitLabAnswer<T>> {
  for (;;) {
    const sent = new Set(missing);
    const answer = await run(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query: build(sent), variables }), timeoutMs });
    const body = parsed<{ data?: T | null; errors?: GitLabError[]; message?: string }>(answer.stdout);
    if (body?.data) return { data: body.data, errors: body.errors ?? [] };
    const errors = (body?.errors ?? []).map(({ message }) => message);
    const unknown = errors.flatMap((message) => /^Field '(\w+)' doesn't exist on type '(\w+)'/.exec(message)?.slice(1) ?? []);
    const fields = unknown.flatMap((field, at) => (at % 2 ? [] : [`${unknown[at + 1]}.${field}`]));
    if (!fields.length || !fields.every((field) => optional.includes(field) && !sent.has(field))) throw new Error(errors.join("; ") || glabError(answer));
    for (const field of fields) missing.add(field);
  }
}
