import { type FailingChecks, type IssueCloseReason, ownStack, type Reviewer, type ReviewerChoices, type Target } from "../shared/attention";
import { itemKey, repoPlace } from "../shared/identity";
import { sameName } from "../shared/names";
import type { CliStatus } from "../shared/setup";
import { type Activity, DID, listed, type Nodes, owes } from "./gitlab-adapter";
import { type Ask, otherAccount, signIn } from "./gitlab-ask";
import { ACTIVITY } from "./gitlab-queries";
import { type GitLabError, glabError, parsed, type RunGlab } from "./glab";
import type { CliAnswer } from "./cli";
import type { Changes } from "./source";

// What's done on GitLab, each from an explicit tap [SAFE-01]. Every write is one `glab api` call naming the host, with what's
// asked in its JSON. What GitLab answers is checked: only what it says happened has.

// A merge is done while GitLab is waited for.
const WRITE_TIMEOUT_MS = 30_000;

// GitLab rebases behind its answer: it's followed this long, asked this often.
const FOLLOW_MS = 30_000;
const POLL_MS = 2_000;

// GitLab's ids of what can be reacted to.
const REACTABLE = /^gid:\/\/gitlab\/(?:\w*Note|MergeRequest|Issue)\/\d+$/;

// What GitLab answers without permission for it, which may be the token's: 401 is also its word for a merge I may not do.
const DENIED = /\b40[13]\b|insufficient_scope|higher privileges|does not exist or you don't have permission/i;
// REST's word for what isn't there, or I can't see.
const NOT_FOUND = /\b404\b/;

// REST's reasons, which come in several shapes.
function reason(body: { message?: unknown; error?: unknown; error_description?: unknown } | null): string {
  const { message, error, error_description: described } = body ?? {};
  const said =
    typeof message === "object" && message
      ? Object.entries(message)
          .map(([of, what]) => `${Array.isArray(message) || of === "base" ? "" : `${of} `}${[what].flat().join(", ")}`)
          .join("; ")
      : (message ?? described ?? error);
  return typeof said === "string" ? said : "";
}

// All GitLab says of a merge it won't do, and what its verdict then says of why, in plain words after "GitLab says".
const WONT = /^405 Method Not Allowed$/;
const WHY: Record<string, string> = {
  conflict: "it has conflicts",
  draft_status: "it's a draft",
  need_rebase: "it has to be rebased first",
  ci_must_pass: "its pipeline has to pass first",
  ci_still_running: "its pipeline is still running",
  discussions_not_resolved: "its threads have to be resolved first",
  not_approved: "it isn't approved yet",
  requested_changes: "a reviewer asked for changes",
  merge_request_blocked: "another merge request blocks it",
  blocked_status: "another merge request blocks it",
  status_checks_must_pass: "its external status checks have to pass first",
  external_status_checks: "its external status checks have to pass first",
  jira_association_missing: "its title or description has to name a Jira issue",
  security_policy_violations: "it breaks a security policy",
  security_policies_violations: "it breaks a security policy",
  merge_time: "it may not be merged until later",
  locked_paths: "it changes paths that are locked",
  locked_lfs_files: "it changes files that are locked",
  title_regex: "its title isn't as the project requires",
  commits_status: "it has no commits to merge, or its branch is gone",
  unchecked: "it's still checking whether it can merge",
  checking: "it's still checking whether it can merge",
  preparing: "it's still preparing it",
  approvals_syncing: "it's still counting its approvals",
};

// `status` is what glab says of its sign-in there.
export function gitLabActions(run: RunGlab, ask: Ask, status: () => Promise<CliStatus>) {
  const { host } = ask;
  const notFound = (what: string) => `${what} wasn't found on ${host}, or glab's account can't see it.`;
  // Why GitLab wouldn't, in its words, and plainly where it's the token or a permission.
  async function refusal(answer: CliAnswer, said: string): Promise<Error> {
    const words = said || glabError(answer);
    const gone = NOT_FOUND.test(`${words} ${answer.stderr}`);
    if (!gone && !DENIED.test(`${words} ${answer.stderr}`)) return new Error(`GitLab says: ${words}`);
    const { login, warning } = await status();
    if (warning) return new Error(`glab's token for ${host} can read but not write. Run ${signIn(host)} with one that can, on the machine that runs Paseo.`);
    if (login && gone) return new Error(notFound("It"));
    return new Error(login ? `You don't have permission for that on ${host}. GitLab says: ${words}` : `Signed out of ${host}. Run ${signIn(host)} on the machine that runs Paseo.`);
  }

  // A request that changes something, answered with what it's on afterwards; null where GitLab answers with nothing.
  async function send<T>(method: "POST" | "PUT", path: string, body: object, refusing?: (said: string) => void): Promise<T | null> {
    const answer = await run(["api", "--hostname", host, "--method", method, "--header", "Content-Type: application/json", "--input", "-", path], {
      input: JSON.stringify(body),
      timeoutMs: WRITE_TIMEOUT_MS,
    });
    const said = parsed<T & { message?: unknown }>(answer.stdout);
    if (answer.code !== 0) {
      refusing?.(reason(said));
      throw await refusal(answer, reason(said));
    }
    return said;
  }

  // The fields of a mutation by their aliases, each with what it refused.
  type Payloads<T> = Record<string, T & { errors: string[] }>;
  async function mutate<T = object>(mutation: string, variables: Record<string, unknown>, done: RegExp = /^$/): Promise<Payloads<T>> {
    const answer: CliAnswer = await run(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query: mutation, variables }), timeoutMs: WRITE_TIMEOUT_MS });
    const body = parsed<{ data?: Record<string, (T & { errors: string[] | null }) | null> | null; errors?: GitLabError[]; message?: string; error_description?: string }>(answer.stdout);
    const payloads = Object.values(body?.data ?? {});
    const errors = [...(body?.errors ?? []).map(({ message }) => message), ...payloads.flatMap((payload) => payload?.errors ?? [])].filter((error) => !done.test(error));
    if (!payloads.length || payloads.includes(null) || errors.length) throw await refusal(answer, [...new Set(errors)].join("; ") || reason(body));
    return body!.data as Payloads<T>;
  }

  // Merges it, or sets it to. Refused in so few words, why is read once; where that doesn't say either, the refusal is all there is.
  async function merging<T>(target: Target, body: object): Promise<T | null> {
    const path = restOf(target);
    let words = "";
    try {
      return await send<T>("PUT", `${path}/merge`, body, (said) => (words = said));
    } catch (error) {
      const now = WONT.test(words) ? await ask.rest<{ state?: string; draft?: boolean; detailed_merge_status?: string }>(path).catch(() => null) : null;
      const why = now?.state === "merged" || now?.state === "closed" ? `it's already ${now.state}` : now?.draft ? WHY.draft_status : WHY[now?.detailed_merge_status ?? ""];
      throw why ? new Error(`GitLab says ${why}.`) : error;
    }
  }

  type Merging = { state?: string; merge_error?: string | null; merge_user?: { username: string } | null; merged_by?: { username: string } | null };
  // Merged as another account than the cards are of, it's merged all the same.
  function mergedBy({ merge_user, merged_by }: Merging): void {
    const by = (merge_user ?? merged_by)?.username;
    if (by && ask.account && !sameName(by, ask.account)) throw otherAccount(host, true);
  }

  // Where a merge request or an issue is: only of this host, under its own key.
  function place({ kind, key, repo, number }: Target, wanted: Target["kind"]) {
    const { host: on, path } = repoPlace(repo);
    const own = itemKey(repo, number, wanted === "pr" ? "!" : "#");
    if (kind !== wanted || on !== host || !/^[\w.-]+(\/[\w.-]+)+$/.test(path) || !Number.isSafeInteger(number) || number < 1 || (key ?? own) !== own)
      throw new Error(`${itemKey(repo, number)} is not ${wanted === "pr" ? "a merge request" : "an issue"} on ${host}.`);
    return { path, iid: String(number) };
  }
  const mergeRequest = (target: Target) => place(target, "pr");
  const restOf = (target: Target, kind: Target["kind"] = "pr") => {
    const { path, iid } = place(target, kind);
    return `projects/${encodeURIComponent(path)}/${kind === "pr" ? "merge_requests" : "issues"}/${iid}`;
  };

  // The head I saw, which GitLab compares with its own [PRS-04].
  function seen({ headRefOid: sha }: Target): string {
    if (!sha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new Error("Attention Span doesn't know its latest commit. Refresh and try again.");
    return sha;
  }

  async function turn(target: Target, event: "close" | "reopen", state: string, kind: Target["kind"] = "pr"): Promise<void> {
    const after = await send<{ state?: string }>("PUT", restOf(target, kind), { state_event: event });
    if (after?.state !== state) throw new Error(`GitLab left it ${after?.state ?? "as it was"}.`);
  }
  async function closing(target: Target, comment: string | undefined, kind: Target["kind"]): Promise<void> {
    if (comment?.trim()) await send("POST", `${restOf(target, kind)}/notes`, { body: comment.trim() });
    await turn(target, "close", "closed", kind);
  }

  // Assigns me, or takes me off, keeping whoever else is assigned. Who I am is read just before, as GitLab wants me by name, and
  // fails where that's another account than the cards'.
  async function assign(target: Target, on: boolean): Promise<void> {
    const at = place(target, "issue");
    type Assignees = { assignees: Nodes<{ username: string }> | null } | null | undefined;
    const { found, me } = await ask.each<string, { issue: Assignees }>(
      [at.iid],
      1,
      (iid) => `project(fullPath: ${JSON.stringify(at.path)}) { issue(iid: "${iid}") { assignees(first: 20) { nodes { username } } } }`,
    );
    const before = found.get(at.iid)?.issue;
    if (!before && found.has(at.iid)) throw new Error(notFound(itemKey(target.repo, target.number)));
    if (!before || !me) throw new Error(`${itemKey(target.repo, target.number)} couldn't be read on ${host}.`);
    const mine = (issue: Assignees) => listed(issue?.assignees).some(({ username }) => sameName(username, me.username));
    if (mine(before) === on) return; // it's so already
    const { done } = await mutate<{ issue: Assignees }>(
      `mutation($path: ID!, $iid: String!, $names: [String!]!) { done: issueSetAssignees(input: { projectPath: $path, iid: $iid, assigneeUsernames: $names, operationMode: ${on ? "APPEND" : "REMOVE"} }) { errors issue { assignees(first: 20) { nodes { username } } } } }`,
      { ...at, names: [me.username] },
    );
    // Where an issue has one assignee only, or I may not be one, GitLab leaves it as it was without a word.
    const others = listed(before.assignees).map(({ username }) => username);
    if (mine(done.issue) !== on) throw new Error(on ? `GitLab didn't assign you${others.length ? `: ${others.join(", ")} has it` : ""}.` : "GitLab kept you assigned.");
  }

  // What merge requests have now, asked just before they're changed.
  async function eachNow<T>(path: string, iids: string[], fields: string): Promise<T[]> {
    const { found } = await ask.each<string, { mergeRequest: T | null } | null>(iids, 5, (iid) => `project(fullPath: ${JSON.stringify(path)}) { mergeRequest(iid: "${iid}") { ${fields} } }`);
    return iids.map((iid) => {
      const read = found.get(iid)?.mergeRequest;
      if (!read) throw new Error(`${path}!${iid} couldn't be read on ${host}.`);
      return read;
    });
  }
  const now = async <T>({ path, iid }: { path: string; iid: string }, fields: string) => (await eachNow<T>(path, [iid], fields))[0];

  return {
    // Ready for review, or back to draft for Undo [PRS-11].
    async setReady(target: Target, ready: boolean) {
      const { done } = await mutate<{ mergeRequest: { draft: boolean } | null }>(
        "mutation($path: ID!, $iid: String!, $draft: Boolean!) { done: mergeRequestSetDraft(input: { projectPath: $path, iid: $iid, draft: $draft }) { errors mergeRequest { draft } } }",
        { ...mergeRequest(target), draft: !ready },
      );
      if (done.mergeRequest?.draft !== !ready) throw new Error(`GitLab left it ${ready ? "a draft" : "ready"}.`);
    },

    // GitLab's rebase onto the target, on the head I saw: it takes no sha, so that's compared with one read just before [UPS-03,
    // PRS-04]. Done once GitLab says so, and failed with its reason. One that takes longer is left to what lists say of it.
    async updateBranch(target: Target) {
      const path = restOf(target);
      const sha = seen(target);
      const read = () =>
        ask.rest<{ state: string; sha: string | null; rebase_in_progress?: boolean; merge_error?: string | null; diverged_commits_count?: number }>(
          `${path}?include_rebase_in_progress=true&include_diverged_commits_count=true`,
        );
      const before = await read();
      if (!before) throw new Error(`${target.key ?? path} couldn't be read on ${host}.`);
      if (before.state !== "opened") throw new Error(`GitLab says it's ${before.state}.`);
      if (before.sha !== sha) throw new Error("It has commits you haven't seen. Refresh and try again.");
      if (before.rebase_in_progress) throw new Error("GitLab is rebasing it already.");
      await send("PUT", `${path}/rebase`, {});
      let ran = false;
      for (const until = Date.now() + FOLLOW_MS; Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const now = await read().catch(() => null);
        if (now?.rebase_in_progress) ran = true;
        if (!now || now.rebase_in_progress) continue;
        const moved = now.sha !== before.sha || now.diverged_commits_count === 0;
        // One from before is GitLab's word on this rebase only once that has run and left the branch where it was.
        if (now.merge_error && (now.merge_error !== before.merge_error || (ran && !moved))) throw new Error(`GitLab says: ${now.merge_error}`);
        if (moved) return;
      }
    },

    // With the project's method, and squashed as GitLab would: nothing of that is chosen here [PRS-04].
    async merge(target: Target) {
      const after = await merging<Merging>(target, { sha: seen(target) });
      if (after?.state === "merged") mergedBy(after);
      else throw new Error(after?.merge_error ? `GitLab says: ${after.merge_error}` : `GitLab left it ${after?.state ?? "as it was"}.`);
    },

    // Merges once checks pass, on the head I saw; or not any more. Both names of it, as one that doesn't know either would merge
    // at once. GitLab merges at once too when they've passed by then [PRS-10].
    async setAutoMerge(target: Target, on: boolean) {
      if (!on) {
        await send("POST", `${restOf(target)}/cancel_merge_when_pipeline_succeeds`, {});
        return;
      }
      const after = await merging<Merging & { merge_when_pipeline_succeeds?: boolean }>(target, { sha: seen(target), auto_merge: true, merge_when_pipeline_succeeds: true });
      if (after?.state === "merged") mergedBy(after);
      else if (!after?.merge_when_pipeline_succeeds) throw new Error(after?.merge_error ? `GitLab says: ${after.merge_error}` : "GitLab didn't turn it on.");
    },

    // Close a stale draft; comment only when I wrote one [PRS-07].
    async close(target: Target, comment?: string) {
      await closing(target, comment, "pr");
    },

    // Undo of Close. A comment already posted stays [ATT-14].
    reopen: (target: Target) => turn(target, "reopen", "opened"),

    // Claim an issue, or give it back [NXT-05, NXT-07].
    claim: (target: Target) => assign(target, true),
    unclaim: (target: Target) => assign(target, false),

    // GitLab has no reason to close an issue for. A comment already posted stays when it's reopened [NXT-11, ATT-24].
    closeIssue: (target: Target, _reason?: IssueCloseReason, comment?: string) => closing(target, comment, "issue"),
    reopenIssue: (target: Target) => turn(target, "reopen", "opened", "issue"),

    // Who may be asked: the project's members, as GitLab has no suggestions of its own [PRS-12].
    async reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices> {
      const { path } = mergeRequest(target);
      const found = await ask.rest<{ username: string; avatar_url?: string | null; state?: string; access_level?: number }[]>(`projects/${encodeURIComponent(path)}/members/all?per_page=100`);
      // Guests can't review, and a project's own tokens are members named like this.
      const people = (Array.isArray(found) ? found : []).filter(
        (one) => one.state === "active" && (one.access_level ?? 0) >= 20 && !sameName(one.username, login) && !/^(project|group)_\d+_bot/.test(one.username),
      );
      const members = people.map((one): Reviewer => ({ login: one.username, avatarUrl: one.avatar_url ?? undefined, team: false }));
      return { suggested: [], recent, teams: [], members, ...(found ? {} : { teamsNote: "The project's members couldn't be read" }) };
    },

    // Asks people to review, keeping who's already asked, and again those who reviewed; or takes them off for Undo, which
    // would take off a review too, so not who reviewed [PRS-12, ATT-14].
    async requestReviewers(target: Target, reviewers: string[], on: boolean) {
      const at = mergeRequest(target);
      const team = reviewers.find((name) => !/^[\w.-]+$/.test(name));
      if (team !== undefined) throw new Error(`${team} isn't someone on ${host}: only people can be asked.`);
      type Reviews = Nodes<{ id: string; username: string; mergeRequestInteraction: { reviewState?: string | null } | null }>;
      const { reviewers: of, activity } = await now<{ reviewers: Reviews | null; activity: Nodes<Activity> | null }>(
        at,
        `reviewers(first: 100) { nodes { id username mergeRequestInteraction { reviewState } } } activity: ${ACTIVITY}`,
      );
      const asked = listed(of);
      const named = (name: string) => asked.find(({ username }) => sameName(username, name));
      if (!on) {
        const reviewed = reviewers.find(
          (name) => (named(name) && !owes(named(name)!)) || listed(activity).some(({ author, systemNoteMetadata: is }) => sameName(author?.username, name) && (is?.action ?? "") in DID),
        );
        if (reviewed) throw new Error(`GitLab can't take back asking ${reviewed}, who has reviewed it.`);
      }
      const again = on ? reviewers.flatMap((name) => (named(name) && !owes(named(name)!) ? [named(name)!] : [])) : [];
      const names = reviewers.filter((name) => !!named(name) !== on);
      if (!again.every(({ id }) => /^gid:\/\/gitlab\/User\/\d+$/.test(id))) throw new Error(`Couldn't tell who's who on ${host}.`);
      if (!again.length && !names.length) return; // it's so already
      const set = names.length
        ? [
            `set: mergeRequestSetReviewers(input: { projectPath: $path, iid: $iid, reviewerUsernames: $names, operationMode: ${on ? "APPEND" : "REMOVE"} }) { errors mergeRequest { reviewers(first: 100) { nodes { username } } } }`,
          ]
        : [];
      const rereviews = again.map((_, n) => `again${n}: mergeRequestReviewerRereview(input: { projectPath: $path, iid: $iid, userId: $u${n} }) { errors }`);
      const declared = ["$path: ID!", "$iid: String!", ...(set.length ? ["$names: [String!]!"] : []), ...again.map((_, n) => `$u${n}: UserID!`)].join(", ");
      const done = await mutate<{ mergeRequest?: { reviewers: Nodes<{ username: string }> | null } | null }>(`mutation(${declared}) { ${[...set, ...rereviews].join(" ")} }`, {
        ...at,
        ...(set.length ? { names } : {}),
        ...Object.fromEntries(again.map(({ id }, n) => [`u${n}`, id])),
      });
      // A project may take one reviewer only, and a name may be nobody's: GitLab leaves them out without a word.
      const after = listed(done.set?.mergeRequest?.reviewers);
      const left = names.filter((name) => after.some(({ username }) => sameName(username, name)) !== on);
      if (left.length) throw new Error(on ? `GitLab didn't ask ${left.join(", ")}. Either nobody there has that name, or this project takes one reviewer.` : `GitLab kept ${left.join(", ")}.`);
    },

    // Retries the pipeline of each merge request of mine the sheet showed failing, only while it's still the one shown [PRS-09].
    async rerunFailed(target: Target, failing: FailingChecks[]) {
      const { path } = mergeRequest(target);
      const own = [target.number, ...ownStack(target).map(({ number }) => number)];
      const wanted = failing.flatMap(({ pr, runs }) => runs.map(({ id }) => ({ iid: String(pr), pipeline: `gid://gitlab/Ci::Pipeline/${id}`, mine: own.includes(pr) && Number.isSafeInteger(id) })));
      if (!wanted.length || !wanted.every(({ mine }) => mine)) throw new Error(`Those aren't pipelines of ${itemKey(target.repo, target.number, "!")}.`);
      const read = await eachNow<{ headPipeline: { id: string } | null }>(
        path,
        wanted.map(({ iid }) => iid),
        "headPipeline { id }",
      );
      const newer = wanted.find(({ pipeline }, n) => read[n].headPipeline?.id !== pipeline);
      if (newer) throw new Error(`!${newer.iid} has another pipeline by now. Refresh and try again.`);
      for (const { pipeline } of wanted) await mutate("mutation($id: CiPipelineID!) { done: pipelineRetry(input: { id: $id }) { errors } }", { id: pipeline });
    },

    // 👍, or taken back for Undo [MEN-07]. One that's there already, or gone, is as it was asked.
    async react(subjectIds: string[], on: boolean) {
      if (!subjectIds.length || !subjectIds.every((id) => REACTABLE.test(id))) throw new Error(`That's not a comment on ${host}.`);
      const name = on ? "awardEmojiAdd" : "awardEmojiRemove";
      const declared = subjectIds.map((_, n) => `$s${n}: AwardableID!`).join(", ");
      const fields = subjectIds.map((_, n) => `r${n}: ${name}(input: { awardableId: $s${n}, name: "thumbsup" }) { errors }`);
      await mutate(`mutation(${declared}) { ${fields.join(" ")} }`, Object.fromEntries(subjectIds.map((id, n) => [`s${n}`, id])), on ? /already been taken/ : /not awarded/);
    },
  } satisfies Partial<Changes>;
}
