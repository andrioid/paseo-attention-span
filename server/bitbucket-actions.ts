import type { Reviewer, ReviewerChoices, Target } from "../shared/attention";
import { itemKey, repoPlace } from "../shared/identity";
import { sameName } from "../shared/names";
import { type Check, HOST, type PullRequest, type User } from "./bitbucket-adapter";
import { type AskBkt, BktError } from "./bkt";
import { OtherAccount, type Changes } from "./source";

// What's done on Bitbucket, each from an explicit tap [SAFE-01]: merge, decline, ready or back to draft, and who's asked to review.
// What Bitbucket answers is checked: only what it says happened has.

const WRITE_MS = 60_000;
// A merge may be queued behind Bitbucket's answer: it's followed this long, asked this often.
const FOLLOW_MS = 30_000;
const POLL_MS = 2_000;

// Bitbucket's checks that block a merge, in plain words.
const WHY: Record<string, string> = {
  pullrequest_state_check: "it isn't open",
  current_user_permission_check: "you may not merge it",
  git_mergeability_check: "it has conflicts",
  merge_queue_check: "its branch merges through a queue",
  minimum_approvals: "it hasn't enough approvals",
  minimum_default_reviewer_approvals: "its default reviewers haven't approved",
  minimum_successful_builds: "its builds haven't passed",
  no_failing_builds: "a build failed",
  resolved_tasks: "it has open tasks",
  reset_approvals_on_change: "its approvals were reset",
  maximum_commits_behind: "it's too far behind its base",
};
const why = (check: Check): string => WHY[check.check?.kind ?? ""] ?? WHY[check.type] ?? check.check?.kind ?? check.type.replaceAll("_", " ");

export function bitbucketActions(ask: AskBkt, account: () => string | null): Pick<Changes, "merge" | "close" | "setReady" | "requestReviewers" | "reviewerChoices"> {
  // Where a pull request is: only of Bitbucket, under its own key.
  function place({ kind, key, repo, number }: Target): string {
    const { host, path } = repoPlace(repo);
    const own = itemKey(repo, number);
    if (kind !== "pr" || host !== HOST || !/^[\w.-]+\/[\w.-]+$/.test(path) || !Number.isSafeInteger(number) || number < 1 || (key ?? own) !== own)
      throw new Error(`${own} is not a pull request on Bitbucket.`);
    return `/repositories/${path}/pullrequests/${number}`;
  }
  const read = (path: string) =>
    ask<PullRequest>(path, { params: { fields: "id,state,draft,source.commit.hash,destination.branch.name,destination.repository.full_name,reviewers,participants,closed_by" }, timeoutMs: WRITE_MS });
  const write = <T>(path: string, method: "POST" | "PUT", body: object) => ask<T>(path, { method, body, timeoutMs: WRITE_MS });
  const open = (pr: PullRequest) => {
    if (pr.state !== "OPEN") throw new Error(`Bitbucket says it's ${pr.state.toLowerCase()}.`);
  };
  // Done as another account than the cards are of, it's done all the same.
  const byMe = (by: User | null | undefined) => {
    const mine = account();
    if (by?.account_id && mine && !sameName(by.account_id, mine)) throw new OtherAccount(`Another account signed in to ${HOST} meanwhile.`, true);
  };

  return {
    // On the head I saw: Bitbucket's merge takes none, so it's compared with one read just before, and a push between the two
    // could still be merged. With the branch's own strategy, and only once Bitbucket's checks don't block it [PRS-04].
    async merge(target: Target) {
      const path = place(target);
      const before = await read(path);
      open(before);
      const head = before.source.commit?.hash ?? "";
      // Bitbucket gives its first 12 characters, in its lists and here alike.
      if (!head || !target.headRefOid || head.slice(0, 12) !== target.headRefOid.slice(0, 12)) throw new Error("It has commits you haven't seen. Refresh and try again.");
      const checks = await ask<{ values?: Check[] }>(`${path}/mergeability/checks`, { timeoutMs: WRITE_MS });
      const blocking = (checks.values ?? []).filter(({ blocking, status }) => blocking || status === "UNKNOWN");
      if (blocking.length) throw new Error(`Bitbucket won't merge it: ${[...new Set(blocking.map(why))].join(", ")}.`);
      const branch = await ask<{ default_merge_strategy?: string }>(`/repositories/${before.destination.repository.full_name}/refs/branches/${encodeURIComponent(before.destination.branch.name)}`, {
        params: { fields: "default_merge_strategy" },
        timeoutMs: WRITE_MS,
      });
      const answer = await write<PullRequest | null>(`${path}/merge`, "POST", {
        type: "pullrequest",
        ...(branch.default_merge_strategy ? { merge_strategy: branch.default_merge_strategy } : {}),
      }).catch((error: Error) => {
        // A ref that moved while it merged.
        if (error instanceof BktError && error.status === 409) throw new Error("Its branch moved while Bitbucket merged it. Refresh and try again.");
        throw error;
      });
      let after = answer?.state ? answer : await read(path);
      for (const until = Date.now() + FOLLOW_MS; after.state === "OPEN" && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        after = await read(path);
      }
      if (after.state !== "MERGED") throw new Error(`Bitbucket left it ${after.state.toLowerCase()}.`);
      byMe(after.closed_by);
    },

    // Declines it, with my comment first where I wrote one. Bitbucket can't open a declined one again, so there's no Undo [PRS-07].
    async close(target: Target, comment?: string) {
      const path = place(target);
      open(await read(path));
      if (comment?.trim()) await write(`${path}/comments`, "POST", { content: { raw: comment.trim() } });
      const after = await write<PullRequest | null>(`${path}/decline`, "POST", {});
      const state = after?.state ?? (await read(path)).state;
      if (state !== "DECLINED") throw new Error(`Bitbucket left it ${state.toLowerCase()}.`);
    },

    // Ready for review, or back to draft for Undo [PRS-11].
    async setReady(target: Target, ready: boolean) {
      const after = await write<PullRequest>(place(target), "PUT", { draft: !ready });
      if (!!after?.draft !== !ready) throw new Error(`Bitbucket left it ${ready ? "a draft" : "ready"}.`);
    },

    // Who may be asked: the workspace's members, and its default reviewers as Bitbucket's suggestion [PRS-12].
    async reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices> {
      const path = place(target);
      const repository = path.replace(/\/pullrequests\/\d+$/, "");
      const workspace = repository.split("/")[2];
      const person = ({ account_id, display_name, links }: User): Reviewer => ({
        login: account_id ?? "",
        ...(display_name ? { name: display_name } : {}),
        avatarUrl: links?.avatar?.href,
        team: false,
      });
      const [members, defaults] = await Promise.all([
        ask<{ values?: { user: User }[] }>(`/workspaces/${workspace}/members`, {
          params: { pagelen: "100", fields: "values.user.account_id,values.user.display_name,values.user.type,values.user.links.avatar.href" },
        }).catch(() => null),
        ask<{ values?: { user: User }[] }>(`${repository}/effective-default-reviewers`, {
          params: { pagelen: "100", fields: "values.user.account_id,values.user.display_name,values.user.links.avatar.href" },
        }).catch(() => null),
      ]);
      const people = (found: { values?: { user: User }[] } | null) =>
        (found?.values ?? []).map(({ user }) => user).filter((user) => user.account_id && user.type !== "app_user" && !sameName(user.account_id, login));
      return {
        suggested: people(defaults).map(person),
        recent,
        teams: [],
        members: people(members).map(person),
        ...(members ? {} : { teamsNote: "The workspace's members couldn't be read" }),
      };
    },

    // Asks people to review, keeping who's asked already; or takes them off again, for Undo [PRS-12, ATT-14]. Each by their account,
    // or by their name in the workspace where it was typed.
    async requestReviewers(target: Target, reviewers: string[], on: boolean) {
      const path = place(target);
      const before = await read(path);
      open(before);
      const workspace = path.split("/")[2];
      const members = await ask<{ values?: { user: User }[] }>(`/workspaces/${workspace}/members`, {
        params: { pagelen: "100", fields: "values.user.uuid,values.user.account_id,values.user.display_name,values.user.nickname" },
        timeoutMs: WRITE_MS,
      });
      const users = (members.values ?? []).map(({ user }) => user as User & { nickname?: string });
      const whom = reviewers.map((name) => {
        const found =
          users.find((user) => sameName(user.account_id, name) || sameName(user.nickname, name) || sameName(user.display_name, name)) ??
          (before.reviewers ?? []).find((user) => sameName(user.account_id, name));
        if (!found?.uuid) throw new Error(`${name} isn't someone in ${workspace} on Bitbucket.`);
        return found;
      });
      const asked = before.reviewers ?? [];
      const has = (user: User) => asked.some((one) => one.uuid === user.uuid);
      if (whom.every((user) => has(user) === on)) return; // it's so already
      const next = on ? [...asked, ...whom.filter((user) => !has(user))] : asked.filter((one) => !whom.some((user) => user.uuid === one.uuid));
      const after = await write<PullRequest>(path, "PUT", { reviewers: next.map(({ uuid }) => ({ uuid })) });
      const left = whom.filter((user) => (after?.reviewers ?? []).some((one) => one.uuid === user.uuid) !== on);
      if (left.length)
        throw new Error(
          on
            ? `Bitbucket didn't ask ${left.map((user) => user.display_name ?? user.account_id).join(", ")}.`
            : `Bitbucket kept ${left.map((user) => user.display_name ?? user.account_id).join(", ")}.`,
        );
    },
  };
}
