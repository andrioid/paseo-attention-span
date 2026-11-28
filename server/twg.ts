import { spawn } from "node:child_process";
import { FIXTURE } from "./gh";

// Jira Cloud goes through the host's existing `twg` login, and no credential is stored here [SEC-02, SRC-04]. Reads are
// searches and gets; the only writes are Claim and Unclaim, each from a tap, with Undo [NXT-05, NXT-07, SAFE-01].

// Stops twg and fails the call when Jira takes longer than `timeoutMs`.
export function runTwg(args: string[], { timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  if (FIXTURE) return Promise.reject(new Error("Jira is off in fixture mode."));
  return new Promise((resolve, reject) => {
    const child = spawn("twg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Jira didn't answer within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new Error("The Atlassian CLI (twg) isn't on the daemon's PATH.") : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

// One twg command's `data`, in its machine-readable form. Its own error words when it fails.
export async function twgData<T>(args: string[]): Promise<T> {
  return (await twgAnswer<T>(args)).data;
}

// The whole answer, with the request twg made, like which site it asked.
export async function twgAnswer<T>(args: string[]): Promise<{ data: T; request?: { site?: string } }> {
  const { code, stdout, stderr } = await runTwg([...args, "-o", "json", "--output-summary", "none"]);
  let parsed: { data?: T; error?: { message?: string } | string } | null = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // Not JSON: its stderr or the first of stdout says why.
  }
  if (code !== 0 || !parsed || parsed.data === undefined) {
    const said = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message;
    throw new Error(said || stderr.trim().split("\n").pop() || stdout.trim().slice(0, 120) || `twg exited with ${code}`);
  }
  return parsed as { data: T; request?: { site?: string } };
}
