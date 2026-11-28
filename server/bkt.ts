import { spawn } from "node:child_process";
import type { BitbucketStatus } from "../shared/setup";
import { FIXTURE } from "./gh";

// Bitbucket Cloud goes through the host's existing `bkt` login, and no credential is stored here [SEC-02]. Reads are GET
// only; the one write, bktWrite, is Ask again's comment and its Undo, each from a tap I confirmed [SAFE-02, PRS-16].

// Stops bkt and fails the call when Bitbucket takes longer than `timeoutMs`.
export function runBkt(args: string[], { timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  if (FIXTURE) return Promise.reject(new Error("Bitbucket is off in fixture mode."));
  return new Promise((resolve, reject) => {
    const child = spawn("bkt", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Bitbucket didn't answer within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new Error("The Bitbucket CLI (bkt) isn't on the daemon's PATH.") : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export type BktApi = <T>(path: string, params?: Record<string, string>, options?: { pages?: number }) => Promise<T>;

// One GET against Bitbucket Cloud's 2.0 API, `path` like "/user". Lists (`values`, `next`) are followed up to `pages` pages
// (default 1) and their values joined; a `fields` filter must then include `next`.
export function bktApi(context?: string): BktApi {
  const call = async (path: string, params: Record<string, string>): Promise<unknown> => {
    const args = ["api", path, "--json", ...Object.entries(params).flatMap(([key, value]) => ["-P", `${key}=${value}`]), ...(context ? ["-c", context] : [])];
    const { code, stdout, stderr } = await runBkt(args);
    if (code !== 0) throw new Error(stderr.trim().split("\n").pop() || `bkt exited with ${code}`);
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error(`bkt answered with something that isn't JSON: ${stdout.slice(0, 80)}`);
    }
  };
  return async <T>(path: string, params: Record<string, string> = {}, { pages = 1 }: { pages?: number } = {}) => {
    const first = (await call(path, params)) as { values?: unknown[]; next?: string };
    if (!Array.isArray(first.values) || pages <= 1) return first as T;
    const values = [...first.values];
    let next = first.next;
    for (let page = 2; next && page <= pages; page++) {
      const more = (await call(path, { ...params, page: String(page) })) as { values?: unknown[]; next?: string };
      values.push(...(more.values ?? []));
      next = more.next;
    }
    return { ...first, values } as T;
  };
}

// One POST or DELETE against Bitbucket Cloud's 2.0 API; an empty answer, like a DELETE's, is null.
export async function bktWrite<T>(method: "POST" | "DELETE", path: string, body?: unknown, context?: string): Promise<T | null> {
  const args = ["api", path, "--json", "-X", method, ...(body === undefined ? [] : ["-d", JSON.stringify(body)]), ...(context ? ["-c", context] : [])];
  const { code, stdout, stderr } = await runBkt(args);
  if (code !== 0) throw new Error(stderr.trim().split("\n").pop() || `bkt exited with ${code}`);
  if (!stdout.trim()) return null;
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error(`bkt answered with something that isn't JSON: ${stdout.slice(0, 80)}`);
  }
}

export async function bktStatus(context?: string): Promise<BitbucketStatus> {
  try {
    const api = bktApi(context);
    const user = await api<{ display_name?: string }>("/user", { fields: "display_name" });
    const list = await runBkt(["context", "list", "--json", ...(context ? ["-c", context] : [])]).catch(() => null);
    return { found: true, user: user.display_name ?? "you", workspace: list ? activeWorkspace(list.stdout, context) : null, error: null };
  } catch (error) {
    const message = (error as Error).message;
    return { found: !/isn't on the daemon's PATH/.test(message), user: null, workspace: null, error: message };
  }
}

// The workspace of the chosen bkt context, else the active one.
export function activeWorkspace(json: string, context?: string): string | null {
  try {
    const parsed = JSON.parse(json) as { contexts?: { name: string; active?: boolean; workspace?: string }[] } | { name: string; active?: boolean; workspace?: string }[];
    const contexts = Array.isArray(parsed) ? parsed : (parsed.contexts ?? []);
    const found = context ? contexts.find((c) => c.name === context) : contexts.find((c) => c.active);
    return found?.workspace ?? null;
  } catch {
    return null;
  }
}

// A Bitbucket repo's main branch, where a session on a Jira issue whose code lives there branches off [SRC-04, SES-07].
export async function bitbucketMainBranch(repo: string, context?: string): Promise<string | null> {
  const found = await bktApi(context)<{ mainbranch?: { name?: string } }>(`/repositories/${repo}`, { fields: "mainbranch.name" });
  return found.mainbranch?.name ?? null;
}
