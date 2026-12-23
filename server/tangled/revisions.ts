import type { Target } from "../../shared/attention";
import type { Change } from "../model";
import type { Ask } from "./source";

interface Patch {
  cid: string;
  value: { head: { oid: string }; createdAt: string; source?: { branch: string; repo: string } };
}
interface Pipeline {
  id: string;
  commit: string;
  trigger: { pull?: string };
  workflows: { name: string; status: string }[];
}
export const oid = (hash: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash);
const failed = (state: string) => ["failed", "timeout", "cancelled", "canceled", "failure"].includes(state);

export function revisions(ask: Ask) {
  async function latest(uri: string, user: string) {
    const { items } = await ask<{ items: Patch[] }>(["util", "api", "org.tangled.temp.review.listPatches", "-f", `ticket=${uri}`, "-f", "order=desc", "-f", "limit=1"], user);
    const patch = items[0];
    if (!patch?.cid || !oid(patch.value.head.oid)) throw new Error("Tangled didn't identify the latest round.");
    return patch;
  }
  async function builds(path: string, uri: string, head: string, user: string) {
    const runs = await ask<Pipeline[]>(["-R", path, "pipeline", "list", "--revision", head, "--trigger", "pull-request", "-L", "100"], user);
    const run = runs.find((p) => p.commit === head && p.trigger.pull === uri);
    const jobs = run?.workflows ?? [];
    const failures = jobs.filter((w) => failed(w.status));
    const checks: Change["checks"] = !jobs.length
      ? "none"
      : failures.length
        ? "failing"
        : jobs.every((w) => w.status === "success" || w.status === "skipped") && jobs.some((w) => w.status === "success")
          ? "passing"
          : "pending";
    const blocked = jobs.some((w) => w.status === "blocked") && !failures.length ? run?.id : undefined;
    return { checks: blocked ? ("none" as const) : checks, failures, run, blocked };
  }
  async function inspect(path: string, uri: string, base: string, user: string, patch: Patch) {
    const repo = uri.split("/")[2];
    const head = patch.value.head.oid;
    const { oid: tip } = await ask<{ oid: string }>(["util", "api", "org.tangled.temp.git.getRef", "-f", `repo=${repo}`, "-f", `ref=refs/heads/${base}`], user);
    if (!oid(tip)) throw new Error("Tangled didn't identify the target branch.");
    const { isConflicted } = await ask<{ isConflicted: boolean }>(["util", "api", "org.tangled.temp.git.mergeCheck", "-f", `repos=${repo}`, "-f", `target=${tip}`, "-f", `source=${head}`], user);
    if (typeof isConflicted !== "boolean") throw new Error("Tangled didn't return a merge check.");
    const ci = await builds(path, uri, head, user);
    return { ...ci, conflicts: isConflicted };
  }
  async function seen(target: Target, uri: string, user: string) {
    const patch = await latest(uri, user);
    if (target.id !== uri || patch.value.head.oid !== target.headRefOid || patch.cid !== target.round) throw new Error("Tangled has a different round. Refresh before continuing.");
    return patch;
  }
  return { latest, inspect, builds, seen };
}
