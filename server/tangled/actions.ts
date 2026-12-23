import { validPath } from "./ticket";
import type { Target } from "../../shared/attention";
import { itemKey, repoPlace } from "../../shared/identity";
import type { Changes } from "../source";
import type { Ask } from "./source";
import type { Detail } from "./discussion";
import { revisions } from "./revisions";

export function mutations(ask: Ask, reader: () => Promise<string>) {
  const rounds = revisions(ask);
  async function current(target: Target, kind: Target["kind"], state = "open") {
    const { host, path } = repoPlace(target.repo);
    if (
      host !== "tangled.org" ||
      !validPath(path) ||
      target.kind !== kind ||
      !Number.isSafeInteger(target.number) ||
      target.number < 1 ||
      (target.key && target.key !== itemKey(target.repo, target.number))
    )
      throw new Error("Invalid Tangled item.");
    const user = await reader();
    const cmd = kind === "pr" ? "pull" : "issue";
    const id = String(target.number);
    const item = await ask<Detail>(["-R", path, cmd, "view", id, ...(kind === "pr" ? ["--no-patch"] : [])], user);
    if (item.state !== state || !item.uri.endsWith("/" + id) || !!item.value.targetBranch !== (kind === "pr")) throw new Error("The Tangled ticket changed. Refresh first.");
    return { user, item, path, cmd, id };
  }
  async function change(target: Target, kind: Target["kind"], action: "close" | "reopen", comment?: string) {
    const { user, path, cmd, id, item } = await current(target, kind, action === "close" ? "open" : "closed");
    if (comment?.trim()) await ask(["-R", path, "comment", "create", id, "--body", "-"], user, comment);
    try {
      const answer = await ask<{ uri: string }>(["-R", path, cmd, action, id], user);
      if (answer.uri !== item.uri) throw new Error("Check the ticket on Tangled before continuing.");
    } catch (error) {
      if (comment?.trim()) throw new Error("Your comment was posted. Check whether the ticket closed before trying again.");
      throw error;
    }
  }
  async function assign(target: Target, on: boolean) {
    const { user, path, id, item } = await current(target, "issue");
    const assignees = item.value.assignees ?? [];
    if (on ? assignees.length : !assignees.includes(user)) throw new Error("The assignees changed. Refresh before continuing.");
    await ask(["-R", path, "issue", "assign", id, ...(on ? [] : ["--remove"]), user], user);
  }
  const created = new Map<string, string>();
  return {
    close: (target, comment) => change(target, "pr", "close", comment),
    reopen: (target) => change(target, "pr", "reopen"),
    closeIssue: (target, _reason, comment) => change(target, "issue", "close", comment),
    reopenIssue: (target) => change(target, "issue", "reopen"),
    claim: (target) => assign(target, true),
    unclaim: (target) => assign(target, false),
    async react(ids, on) {
      const user = await reader();
      for (const uri of ids) {
        const match = /^at:\/\/(did:[\w:.-]+)\/org\.tangled\.(feed\.comment|track\.ticket)\/[\w.-]+$/.exec(uri);
        if (!match) throw new Error("Invalid Tangled reaction subject.");
        const key = user + " " + uri;
        const previous = created.get(key);
        if (on && !previous) {
          const result = await ask<{ uri: string }>(["-R", match[1], "reaction", "create", match[2] === "feed.comment" ? "--on-comment" : "--on", uri, "👍"], user);
          if (!result.uri?.startsWith(`at://${match[1]}/org.tangled.feed.reaction/`)) throw new Error("Check the reaction on Tangled.");
          created.set(key, result.uri);
        } else if (!on) {
          if (!previous) throw new Error("Can't identify that reaction. Remove it on Tangled.");
          await ask(["-R", match[1], "reaction", "delete", previous], user);
          created.delete(key);
        }
      }
    },
    async rerunFailed(target, failing) {
      const { user, path, item } = await current(target, "pr");
      const patch = await rounds.seen(target, item.uri, user);
      const { run, failures } = await rounds.builds(path, item.uri, patch.value.head.oid, user);
      if (!failures.length || !run?.id || !failing.some((f) => f.pr === target.number && f.pipelineId === run.id)) throw new Error("The failed pipeline changed. Refresh first.");
      await ask(["-R", path, "pipeline", "retry", "--pipeline", run.id, "--failed"], user);
    },
    async merge(target) {
      const { user, item, path, id } = await current(target, "pr");
      const base = item.value.targetBranch;
      if (!base || base !== target.baseRefName || item.author.did !== user) throw new Error("The target branch or author changed. Refresh first.");
      const patch = await rounds.seen(target, item.uri, user);
      const result = await rounds.inspect(path, item.uri, base, user, patch);
      if (result.conflicts || result.checks !== "passing") throw new Error("Tangled needs a clean merge and passing checks on this round.");
      await rounds.seen(target, item.uri, user);
      // The CLI resolves the latest round again. The code can land even if marking the ticket fails.
      const merged = await ask<{ head: string; branch: string; ticket: { uri: string } }>(["-R", path, "pull", "merge", id, "--merge"], user).catch(() => {
        throw new Error("The merge may have landed. Check the target branch and ticket on Tangled before retrying.");
      });
      if (merged.head !== target.headRefOid || merged.branch !== base || merged.ticket?.uri !== item.uri)
        throw new Error("Tangled reported an unexpected merge. Check the target branch before continuing.");
    },
  } satisfies Partial<Changes>;
}
