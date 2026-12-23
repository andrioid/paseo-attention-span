import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { repoOfProject } from "../../shared/identity";
import { oid } from "./revisions";

const git = promisify(execFile);

// Use only a registered project's own repository and a verified round. Fetching the object
// from the base avoids trusting a URL supplied by the fork or changing the project's remotes.
export async function checkoutRound(paseo: PluginHandlerContext["paseo"], projectId: string, repo: string, number: number, head: string) {
  const { projects } = await paseo.projects.list();
  const project = projects.find((p) => p.projectId === projectId && repoOfProject(p.projectKey)?.toLowerCase() === repo.toLowerCase());
  if (!project || !oid(head) || !Number.isSafeInteger(number) || number < 1 || !/^tangled\.org\/[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("This project doesn't match the Tangled revision.");
  const run = async (...args: string[]) => (await git("git", args, { cwd: project.projectRootPath, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();
  const branch = `tangled/pr-${number}-${head.slice(0, 12)}`;
  const ref = "refs/heads/" + branch;
  try {
    if (!(await run("branch", "--list", branch))) {
      await run("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "https://" + repo, head);
      await run("branch", "--no-track", branch, head);
    }
    if ((await run("rev-parse", "--verify", ref)) !== head) throw new Error("The local branch has changed.");
    return branch;
  } catch {
    throw new Error(`Couldn't prepare ${branch} at the submitted commit. Check repository access and any existing local branch.`);
  }
}
