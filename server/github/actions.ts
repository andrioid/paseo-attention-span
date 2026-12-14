import type { FailingChecks, IssueCloseReason, Reviewer, ReviewerChoices, Target } from "../../shared/attention";
import { itemKey } from "../../shared/identity";
import type { GhRequests } from "./gh";
import { sameName } from "../../shared/names";

// Only a completed merge may remove a card. Return other outcomes through the RPC without applying that change.
class MergeNotice extends Error {
  constructor(readonly mergeNotice: "confirmStack" | "pending" | "enqueued") {
    super(mergeNotice);
  }
}

// Each action runs only from an explicit tap in Attention Span [SAFE-01].

function pullRequestId(target: Target): string {
  if (target.kind !== "pr" || !target.id) throw new Error(`${itemKey(target.repo, target.number)} is not a pull request.`);
  return target.id;
}

// GitHub's changes, asked through `gh`'s requests.
export function gitHubChanges({ graphql, runGh }: Pick<GhRequests, "graphql" | "runGh">) {
  // GitHub refuses a change with an error beside its empty payload, as for a head pushed since; any error fails it.
  const change = (mutation: string, variables: Record<string, unknown>) =>
    graphql(mutation, variables, {
      judge: (failures) => {
        if (failures.length) throw new Error(failures.map(({ message }) => message).join("; "));
      },
    });

  // GitHub's "Update branch", rebasing onto the base [UPS-03].
  async function updateBranch(target: Target): Promise<void> {
    await change(
      `mutation($id: ID!, $oid: GitObjectID) {
        updatePullRequestBranch(input: { pullRequestId: $id, expectedHeadOid: $oid, updateMethod: REBASE }) { clientMutationId }
      }`,
      { id: pullRequestId(target), oid: target.headRefOid },
    );
  }

  // The expected head guards against merging commits Attention Span hasn't seen [PRS-04].
  async function merge(target: Target, includeDownstack = false): Promise<void> {
    const id = pullRequestId(target);
    if (includeDownstack) return mergeStack(target);
    try {
      await change(
        `mutation($id: ID!, $method: PullRequestMergeMethod!, $oid: GitObjectID) {
        mergePullRequest(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $oid }) { clientMutationId }
      }`,
        { id, method: (target.mergeMethod ?? "squash").toUpperCase(), oid: target.headRefOid },
      );
    } catch (error) {
      if (error instanceof Error && /part of a stack and must be merged using the asynchronous merge REST API/i.test(error.message)) throw new MergeNotice("confirmStack");
      throw error;
    }
  }

  // GitHub includes every open PR below this one, so only submit after a separate confirmation [SAFE-01].
  async function mergeStack(target: Target): Promise<void> {
    const path = `repos/${target.repo}/pulls/${target.number}/merge-async`;
    const body = { sha: target.headRefOid, merge_method: target.mergeMethod ?? "squash", merge_action: "direct_merge" };
    async function request(args: string[], input?: string) {
      const { code, stdout, stderr } = await runGh(["api", ...args, "-H", "X-GitHub-Api-Version: 2026-03-10"], input);
      // gh exits nonzero for a 409, but GitHub returns the job already in progress.
      const existing = input && stderr.includes("(HTTP 409)");
      if (code !== 0 && !existing) throw new Error(stderr.trim() || "GitHub couldn't process the merge request.");
      const result = JSON.parse(stdout) as { status: string; details?: { uuid?: string; message?: string } };
      if (code !== 0 && !(result.status === "pending" && result.details?.uuid)) throw new Error(stderr.trim());
      return result;
    }
    let result = await request(["--method", "PUT", path, "--input", "-"], JSON.stringify(body));
    const uuid = result.details?.uuid;
    if (uuid) {
      for (const delay of [0, 500, 1000, 2000, 4000]) {
        if (result.status !== "pending") break;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        result = await request([`${path}/${encodeURIComponent(uuid)}`]);
      }
    }
    if (result.status === "merged") return;
    if (result.status === "pending" || result.status === "enqueued") throw new MergeNotice(result.status);
    throw new Error(result.details?.message || "GitHub couldn't confirm the merge.");
  }

  // Close a PR of mine; comment only when I wrote one [PRS-07, PRS-16].
  async function close(target: Target, comment?: string): Promise<void> {
    const id = pullRequestId(target);
    if (comment?.trim()) {
      await change(`mutation($id: ID!, $body: String!) { addComment(input: { subjectId: $id, body: $body }) { clientMutationId } }`, {
        id,
        body: comment.trim(),
      });
    }
    await change(`mutation($id: ID!) { closePullRequest(input: { pullRequestId: $id }) { clientMutationId } }`, { id });
  }

  // Undo of Close [ATT-14]. A comment already posted stays.
  async function reopen(target: Target): Promise<void> {
    await change(`mutation($id: ID!) { reopenPullRequest(input: { pullRequestId: $id }) { clientMutationId } }`, { id: pullRequestId(target) });
  }

  // Assign me, so teammates see the issue is taken [NXT-05].
  async function claim(target: Target): Promise<void> {
    const { code, stderr } = await runGh(["issue", "edit", String(target.number), "--repo", target.repo, "--add-assignee", "@me"]);
    if (code !== 0) throw new Error(stderr.trim() || "Claiming the issue failed");
  }

  // Close an issue I won't pick up, as completed or not planned; comment only when I wrote one [NXT-11].
  async function closeIssue(target: Target, reason: IssueCloseReason | undefined, comment?: string): Promise<void> {
    const args = ["issue", "close", String(target.number), "--repo", target.repo];
    if (reason) args.push("--reason", reason === "not_planned" ? "not planned" : "completed");
    if (comment?.trim()) args.push("--comment", comment.trim());
    const { code, stderr } = await runGh(args);
    if (code !== 0) throw new Error(stderr.trim() || "Closing the issue failed");
  }

  // Undo of Close [NXT-11]. A comment already posted stays.
  async function reopenIssue(target: Target): Promise<void> {
    const { code, stderr } = await runGh(["issue", "reopen", String(target.number), "--repo", target.repo]);
    if (code !== 0) throw new Error(stderr.trim() || "Reopening the issue failed");
  }

  // Hand an assigned issue back; also undoes a claim [NXT-07].
  async function unclaim(target: Target): Promise<void> {
    const { code, stderr } = await runGh(["issue", "edit", String(target.number), "--repo", target.repo, "--remove-assignee", "@me"]);
    if (code !== 0) throw new Error(stderr.trim() || "Unclaiming the issue failed");
  }

  // Ready for review, or back to draft for Undo [PRS-11].
  async function setReady(target: Target, ready: boolean): Promise<void> {
    const mutation = ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft";
    await change(`mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { clientMutationId } }`, { id: pullRequestId(target) });
  }

  // GitHub merges once checks pass; the expected head guards like Merge does [PRS-10].
  async function setAutoMerge(target: Target, on: boolean): Promise<void> {
    if (!on) {
      await change(`mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }`, { id: pullRequestId(target) });
      return;
    }
    await change(
      `mutation($id: ID!, $method: PullRequestMergeMethod!, $oid: GitObjectID) {
        enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $oid }) { clientMutationId }
      }`,
      { id: pullRequestId(target), method: (target.mergeMethod ?? "squash").toUpperCase(), oid: target.headRefOid },
    );
  }

  // 👍 the comments I picked, which clears them as mentions; or take it back for Undo [MEN-07].
  async function react(subjectIds: string[], on: boolean): Promise<void> {
    if (subjectIds.length === 0) return;
    const mutation = on ? "addReaction" : "removeReaction";
    const fields = subjectIds.map((_, index) => `r${index}: ${mutation}(input: { subjectId: $s${index}, content: THUMBS_UP }) { clientMutationId }`);
    const variables = subjectIds.map((_, index) => `$s${index}: ID!`).join(", ");
    await change(`mutation(${variables}) {\n${fields.join("\n")}\n}`, Object.fromEntries(subjectIds.map((id, index) => [`s${index}`, id])));
  }

  // Rerun only the failed jobs of each run [PRS-09].
  async function rerunFailed({ repo }: Target, failing: FailingChecks[]): Promise<void> {
    for (const { id } of failing.flatMap(({ runs }) => runs)) {
      const { code, stderr } = await runGh(["run", "rerun", String(id), "--failed", "--repo", repo]);
      if (code !== 0) throw new Error(stderr.trim() || `Rerunning run ${id} failed`);
    }
  }

  // Who the reviewer picker suggests: GitHub's picks for the PR and the repo's teams; recent reviewers come from the last fetch [PRS-12].
  // Fetched when the picker opens, not in every refresh [GH-01]. My own repos have no teams, so they aren't asked for.
  async function reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices> {
    const isMe = (name: string) => sameName(name, login);
    const [owner] = target.repo.split("/");
    const [suggested, teams] = await Promise.all([
      graphql<{ node: { suggestedReviewers: { reviewer: { login: string; avatarUrl?: string } }[] } | null }>(
        `query($id: ID!) { node(id: $id) { ... on PullRequest { suggestedReviewers { reviewer { login avatarUrl(size: 64) } } } } }`,
        { id: pullRequestId(target) },
      ),
      isMe(owner) ? Promise.resolve({ code: 0, stdout: "[]", stderr: "" }) : runGh(["api", `repos/${target.repo}/teams?per_page=100`]),
    ]);
    const people = (suggested.node?.suggestedReviewers ?? []).map(({ reviewer }) => ({ login: reviewer.login, avatarUrl: reviewer.avatarUrl, team: false })).filter((r) => !isMe(r.login));
    if (teams.code !== 0) return { suggested: people, recent, teams: [], teamsNote: "Teams need the read:org scope (gh auth refresh -s read:org)" };
    const list = JSON.parse(teams.stdout) as { slug: string }[];
    return { suggested: people, recent, teams: list.map((team) => ({ login: `${owner}/${team.slug}`, team: true })) };
  }

  // Ask people and teams ("org/slug") to review, keeping who's already asked; or withdraw them for Undo [PRS-12, ATT-14].
  async function requestReviewers(target: Target, reviewers: string[], on: boolean): Promise<void> {
    if (reviewers.length === 0) return;
    const body = {
      reviewers: reviewers.filter((name) => !name.includes("/")),
      team_reviewers: reviewers.filter((name) => name.includes("/")).map((name) => name.split("/")[1]),
    };
    const path = `repos/${target.repo}/pulls/${target.number}/requested_reviewers`;
    const { code, stderr } = await runGh(["api", "--method", on ? "POST" : "DELETE", path, "--input", "-"], JSON.stringify(body));
    if (code !== 0) throw new Error(stderr.trim() || (on ? "Requesting reviewers failed" : "Withdrawing the request failed"));
  }

  return { updateBranch, merge, close, reopen, claim, closeIssue, reopenIssue, unclaim, setReady, setAutoMerge, react, rerunFailed, reviewerChoices, requestReviewers };
}
