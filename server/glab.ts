import { spawn } from "node:child_process";
import { parse } from "node:path";
import { FIXTURE } from "./fixture-mode";

// Everything on GitLab goes through the machine's existing glab login; no token is asked for, read or stored [SEC-01].

export class NoGlab extends Error {
  constructor() {
    super("The GitLab CLI (glab) isn't on the daemon's PATH.");
  }
}

export interface GlabAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

// Outside any repository, whose remotes and own config glab would go by. `timeoutMs` stops glab and fails the call when GitLab takes longer: a host that hangs would hold it up for good.
export function runGlab(args: string[], { input, timeoutMs }: { input?: string; timeoutMs: number }): Promise<GlabAnswer> {
  if (FIXTURE) return Promise.reject(new Error("GitLab is off in fixture mode."));
  return new Promise((resolve, reject) => {
    const child = spawn("glab", args, { stdio: ["pipe", "pipe", "pipe"], cwd: parse(process.cwd()).root, env: { ...process.env, GIT_DIR: undefined, GLAB_NO_PROMPT: "1" } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`GitLab didn't answer within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new NoGlab() : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() });
    });
    child.stdin.on("error", () => {}); // gone before it read its input; its exit says why
    child.stdin.end(input ?? "");
  });
}

export type RunGlab = typeof runGlab;

// What glab said went wrong, in one line: it prints a boxed "ERROR".
export function glabError({ code, stderr }: GlabAnswer): string {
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
