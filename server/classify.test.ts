import { describe, expect, it } from "vitest";
import { type Item, itemSessions, projectFilterIds, SECTIONS } from "../shared/attention";
import { closedBranches, linkedSessions } from "../shared/linked-sessions";
import { AttentionConfig, nextUpSources } from "../shared/config";
import { changeItems, EMPTY_LEDGER } from "./changes";
import * as classifier from "./classify";
import { alice, bob, bot, builders, me, REPO } from "./fixture";
import { fixtureChanges, fixtureGotIt } from "./mock/preview";
import { gitHub } from "./mock/preview-github";
import { historyData, liveData } from "./github/adapter";
import type { Details, HistoryResult } from "./github/types";
import { item, liveModel, personAt } from "../shared/test-builders";
import { detailsQuery, HISTORY_SEARCHES, mergeUnclaimed, requiredChecks, searchQuery, searchVariables, unclaimedSearches } from "./github/queries";

const NOW = new Date("2026-10-28T12:00:00Z"); // a Wednesday
const config = AttentionConfig.parse({ orgs: ["acme"] });
const { daysAgo, commit, thread, pr, comment, mention, issue, pickable, search } = builders(NOW);
const key = (n: number) => `${REPO}#${n}`;
const chips = (item: { chips: { text: string }[] }) => item.chips.map((chip) => chip.text);
const sections = (items: Item[]) => items.map((item) => [item.number, item.section]);

function run(parts: Parameters<typeof search>[0], { config: given, behind = {}, ...details }: { config?: AttentionConfig; behind?: Details["behind"] } & Partial<Omit<Details, "behind">> = {}) {
  const all = { behind, fieldOptions: {}, fieldColors: {}, projectStatuses: {}, issues: {}, checks: {}, mergeState: {}, ...details };
  return classifier.classify({ data: liveData(search(parts), all), config: given ?? config, now: NOW });
}
// GitHub's payloads through its adapter, as the service takes them.
const classifyHistory = (data: HistoryResult) => classifier.classifyHistory(historyData(data));
const classifyCloseAsks = (data: HistoryResult) => classifier.classifyCloseAsks(historyData(data));
const asked = { nodes: [{ requestedReviewer: bob }] };
const follow = AttentionConfig.parse({ orgs: ["acme"], followThreads: true });
const onlyQuestions = AttentionConfig.parse({ orgs: ["acme"], onlyQuestionsWait: true });
const doing = (attention: ReturnType<typeof run>) => attention.items.filter((item) => SECTIONS[item.section].tab === "doing");

describe("doing", () => {
  it("ATT-02: puts each item once, under its most urgent reason, in section order", () => {
    const changes = { nodes: [{ author: alice, state: "CHANGES_REQUESTED", submittedAt: daysAgo(0.5) }] };
    const attention = run({
      mine: [pr(1, { reviewDecision: "APPROVED" }), pr(2, {}, "FAILURE"), pr(3, { reviewDecision: "CHANGES_REQUESTED", latestReviews: changes }, "FAILURE")],
      reviews: [pr(9, { author: alice })],
    });
    // Newest activity by others first within a section.
    expect(sections(attention.items)).toEqual([
      [9, "review"],
      [3, "ci"],
      [2, "ci"],
      [1, "ready"],
    ]);
  });

  it("REV-01, ATT-19: lists PRs requesting my review, showing the author as the author", () => {
    const [item] = run({ reviews: [pr(9, { author: alice })] }).items;
    expect(item).toMatchObject({ section: "review", actions: ["review"], person: { login: "alice", avatarUrl: alice.avatarUrl, role: "author" } });
  });

  it("ATT-19: a review bot's comments left to address say so; someone waiting on me is a quote, without a role", () => {
    const [bots] = run({ mine: [pr(1, { reviewThreads: { nodes: [thread(bot, 1)] } })] }).items;
    expect(bots).toMatchObject({ section: "changes", person: { login: "review bot", bot: true, role: "changes" } });
    const [mentioned] = run({ mine: [pr(2)], mentions: [mention(2, [comment(alice, "@me which one?", 0.5)], { __typename: "PullRequest" })] }).items;
    expect(mentioned.section).toBe("reply");
    expect(mentioned.person).toMatchObject({ login: "alice" });
    expect(mentioned.person?.role).toBeUndefined();
  });

  it("PRS-01, PRS-09: lists my PRs with failing checks with Fix, and Rerun beside it", () => {
    const [item] = run({ mine: [pr(2, {}, "ERROR")] }).items;
    expect(item).toMatchObject({ section: "ci", actions: ["fix", "rerun"] });
    expect(item.chips).toContainEqual({ text: "CI failing", tone: "bad" });
  });

  it("PRS-02: lists unresolved threads waiting on me; a thread I answered waits on the reviewer I asked again", () => {
    expect(run({ mine: [pr(3, { reviewThreads: { nodes: [thread(alice, 1)] } })] }).items[0]).toMatchObject({ section: "changes", actions: ["address"] });
    const reviewed = { nodes: [{ author: alice, state: "COMMENTED", submittedAt: daysAgo(1.5) }] };
    const answered = { latestReviews: reviewed, reviewThreads: { nodes: [thread(me, 1)] } };
    expect(sections(run({ mine: [pr(3, { ...answered, reviewRequests: { nodes: [{ requestedReviewer: alice }] } })] }).items)).toEqual([[3, "wait_reviewer"]]);
  });

  it("PRS-02: requested changes followed by a new push wait on that reviewer", () => {
    const latestReviews = { nodes: [{ author: alice, state: "CHANGES_REQUESTED", submittedAt: daysAgo(1.5) }] };
    const [item] = run({ mine: [pr(3, { reviewDecision: "CHANGES_REQUESTED", latestReviews })] }).items;
    expect(item).toMatchObject({ section: "wait_reviewer", person: undefined, waitingOn: [{ login: "alice", team: false }] });
  });
});

describe("ready to merge and behind base", () => {
  it("PRS-03, PRS-04: offers Merge only when CI passed against the current base", () => {
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED" })] }, { behind: { [key(1)]: 0 } }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"], target: { mergeMethod: "squash" } });
    expect(chips(item)).toEqual(["approved", "CI passed"]);
    // With no checks too, on GitHub.
    const bare = pr(1, { reviewDecision: "APPROVED" });
    bare.commits.nodes[0].commit.statusCheckRollup = null;
    expect(chips(run({ mine: [bare] }, { behind: { [key(1)]: 0 } }).items[0])).toEqual(["approved", "CI passed"]);
  });

  it("PRS-10: an approved PR waiting on CI offers Auto-merge where the repo allows it", () => {
    const allowed = { nameWithOwner: REPO, autoMergeAllowed: true };
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED", repository: allowed }, "PENDING")] }).items[0]).toMatchObject({ section: "ready", actions: ["automerge"] });
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED" }, "PENDING")] }).items[0]).toMatchObject({ section: "ready", actions: [] });
  });

  it("PRS-10, WAI-01: with auto-merge on, a PR waiting on CI waits in CI running, which says why rather than a missing request", () => {
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED", autoMergeRequest: { enabledAt: daysAgo(0.1) } }, "PENDING")] }).items;
    expect(item).toMatchObject({ section: "wait_ci", wait: { reason: undefined } });
    expect(chips(item)).toEqual(expect.arrayContaining(["auto-merge on", "CI running"]));
  });

  it("UPS-03, PRS-04: a ready PR behind its base offers Update instead of Merge", () => {
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED" })] }, { behind: { [key(1)]: 1 } }).items;
    expect(item.actions).toEqual(["update"]);
    expect(item.chips).toEqual([
      { text: "approved", tone: "good" },
      { text: "1 behind main", tone: "neutral" },
    ]);
  });

  it("UPS-07: the behind chip stays neutral however far behind; only conflicts are flagged", () => {
    const [item] = run({ mine: [pr(1, { mergeable: "CONFLICTING" })] }, { behind: { [key(1)]: 2307 } }).items;
    expect(item.chips).toEqual([
      { text: "conflicts", tone: "bad" },
      { text: "2307 behind main", tone: "neutral" },
    ]);
  });

  it("UPS-07: being behind alone never puts a PR in Doing", () => {
    expect(sections(run({ mine: [pr(1, { reviewRequests: asked })] }, { behind: { [key(1)]: 400 } }).items)).toEqual([[1, "wait_review"]]);
  });

  it("UPS-01: a PR that conflicts with its base needs upstream, with Rebase", () => {
    const [item] = run({ mine: [pr(1, { mergeable: "CONFLICTING" })] }, { behind: { [key(1)]: 139 } }).items;
    expect(item).toMatchObject({ section: "upstream", actions: ["rebase"] });
    expect(chips(item)).toEqual(["conflicts", "139 behind main"]);
  });

  it("PRS-13: approved and green but blocked by a repo rule, it waits for review without Merge or a person", () => {
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" })] }).items;
    expect(item).toMatchObject({ section: "wait_review", actions: [], person: undefined, waitingOn: undefined, wait: { reason: undefined, since: daysAgo(1) } });
    expect(chips(item)).toEqual(["approved", "blocked by repo rules"]);
  });

  it("PRS-13: blocked by a rule never counts as waiting too long, even after I replied", () => {
    const old = { reviewDecision: "APPROVED" as const, mergeStateStatus: "BLOCKED" as const, commits: commit("SUCCESS", 30), reviewThreads: { nodes: [thread(me, 20)] } };
    const { items } = run({ mine: [pr(1, old)] });
    expect(sections(items)).toEqual([[1, "wait_review"]]);
    expect(items[0].wait?.tooLong).toBeUndefined();
  });

  it("PRS-13: what we already know explains a block, so it doesn't count as a rule", () => {
    const blocked = { reviewDecision: "APPROVED" as const, mergeStateStatus: "BLOCKED" as const };
    expect(run({ mine: [pr(1, blocked, "PENDING")] }).items[0]).toMatchObject({ section: "ready" });
    expect(run({ mine: [pr(1, { ...blocked, reviewDecision: "REVIEW_REQUIRED", reviewRequests: asked })] }).items[0].chips.map((c) => c.text)).not.toContain("blocked by repo rules");
  });

  it("PRS-13: the merge state asked a few PRs at a time beats search's, which says BLOCKED for all once there are more", () => {
    const approved = pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" });
    expect(run({ mine: [approved] }, { mergeState: { [key(1)]: "CLEAN" } }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(run({ mine: [pr(1, { mergeStateStatus: "CLEAN" })] }, { mergeState: { [key(1)]: "BLOCKED" } }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-13: UNKNOWN or missing merge state decides nothing", () => {
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "UNKNOWN" })] }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
  });

  it("PRS-12, PRS-13: where nobody reviews, Merge is offered only when the rules allow it", () => {
    expect(run({ mine: [pr(1, { mergeStateStatus: "CLEAN" })] }).items[0].actions).toEqual(["request_review", "merge"]);
    expect(run({ mine: [pr(1, { mergeStateStatus: "BLOCKED" })] }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-14: with required checks passing, failing optional ones leave it ready", () => {
    const checks = { [key(1)]: { required: 2, failing: 0, pending: 0 } };
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "UNSTABLE" }, "FAILURE")] }, { checks }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(chips(item)).toEqual(["approved", "optional checks failing"]);
  });

  it("PRS-14: with required checks passing, optional ones still running don't hold up Merge", () => {
    const checks = { [key(1)]: { required: 1, failing: 0, pending: 0 } };
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED" }, "PENDING")] }, { checks }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(chips(item)).toEqual(["approved", "required checks passed"]);
  });

  it("PRS-14: a failing or running required check counts as before", () => {
    const failing = { [key(1)]: { required: 2, failing: 1, pending: 0 } };
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED" }, "FAILURE")] }, { checks: failing }).items[0].section).toBe("ci");
    const running = { [key(1)]: { required: 2, failing: 0, pending: 1 } };
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED" }, "PENDING")] }, { checks: running }).items[0]).toMatchObject({ section: "ready", actions: [] });
  });

  it("PRS-14: a required check that hasn't reported yet shows as GitHub blocking while CI runs", () => {
    const checks = { [key(1)]: { required: 1, failing: 0, pending: 0 } };
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" }, "PENDING")] }, { checks }).items;
    expect(item).toMatchObject({ section: "ready", actions: [] });
    expect(chips(item)).toContain("CI running");
  });

  it("PRS-14: where the repo requires no checks, every check counts", () => {
    const checks = { [key(1)]: { required: 0, failing: 0, pending: 0 } };
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "UNSTABLE" }, "FAILURE")] }, { checks }).items[0].section).toBe("ci");
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "UNSTABLE" }, "FAILURE")] }).items[0].section).toBe("ci");
  });

  it("PRS-14: counts only required checks; a check run passes as success, neutral or skipped", () => {
    const contexts = [
      { status: "COMPLETED", conclusion: "SUCCESS", isRequired: true },
      { status: "COMPLETED", conclusion: "SKIPPED", isRequired: true },
      { status: "COMPLETED", conclusion: "CANCELLED", isRequired: true },
      { status: "IN_PROGRESS", conclusion: null, isRequired: true },
      { state: "ERROR", isRequired: true },
      { state: "EXPECTED", isRequired: true },
      { status: "COMPLETED", conclusion: "FAILURE", isRequired: false },
      { state: "PENDING", isRequired: false },
    ];
    expect(requiredChecks(contexts)).toEqual({ required: 6, failing: 2, pending: 2 });
  });

  it("PRS-14: asks which checks are required apart from the compare", () => {
    const { query, compares } = detailsQuery([pr(7)], []);
    expect(query).toContain("isRequired(pullRequestNumber: 7)");
    expect(compares).toEqual({ c0: key(7), r0: key(7) });
  });

  it("PRS-04: uses the merge method from config, else the first the repo allows", () => {
    const noSquash = pr(1, { reviewDecision: "APPROVED", repository: { nameWithOwner: REPO, squashMergeAllowed: false, mergeCommitAllowed: true } });
    expect(run({ mine: [noSquash] }).items[0].target.mergeMethod).toBe("merge");
    const configured = run({ mine: [pr(1, { reviewDecision: "APPROVED" })] }, { config: AttentionConfig.parse({ mergeMethods: { [REPO]: "rebase" } }) });
    expect(configured.items[0].target.mergeMethod).toBe("rebase");
  });
});

describe("stacks", () => {
  const bottom = pr(10, { headRefName: "a" });
  const middle = pr(11, { baseRefName: "a", headRefName: "b", isDraft: true, reviewDecision: "APPROVED" });
  const top = pr(12, { baseRefName: "b", headRefName: "c", isDraft: true });

  it("ATT-04: shows a stack as one item led by its bottom PR", () => {
    const attention = run({ mine: [top, bottom, middle] }, { behind: { [key(11)]: 279 } });
    expect(attention.items).toHaveLength(1);
    const [item] = attention.items;
    expect(item.number).toBe(10);
    expect(item.children.map((child) => [child.number, child.draft, chips(child)])).toEqual([
      [11, true, ["2/3", "approved", "279 behind #10"]],
      [12, true, ["3/3"]],
    ]);
    // Only the child behind its parent needs attention when the stack is collapsed.
    expect(item.children.map((child) => child.attention)).toEqual([true, false]);
    expect(item.target.stack).toEqual([
      { number: 10, head: "a", base: "main" },
      { number: 11, head: "b", base: "a" },
      { number: 12, head: "c", base: "b" },
    ]);
  });

  it("UPS-02, UPS-04: a stacked PR behind its parent puts the stack under Needs upstream with Rebase", () => {
    const [item] = run({ mine: [bottom, middle, top] }, { behind: { [key(11)]: 3 } }).items;
    expect(item).toMatchObject({ section: "upstream", actions: ["rebase"] });
    expect(chips(item)).toContain("stack of 3");
  });

  it("UPS-03: a stacked ready PR behind its base gets Rebase, not Update", () => {
    const [item] = run({ mine: [pr(10, { headRefName: "a", reviewDecision: "APPROVED" }), middle] }, { behind: { [key(10)]: 2 } }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["rebase"] });
  });
});

describe("stacks whoever opened them", () => {
  // Alice's stack asking for my review, and my PR on top of her top one.
  const hers = pr(20, { author: alice, headRefName: "x" });
  const hersTop = pr(21, { author: alice, baseRefName: "x", headRefName: "y" });
  const minesOnHers = pr(22, { baseRefName: "y", headRefName: "z" }, "FAILURE");

  it("ATT-04, REV-01: a stack asking for my review is one item with one Review for all of it", () => {
    const attention = run({ reviews: [hersTop, hers] });
    expect(attention.items).toHaveLength(1);
    const [item] = attention.items;
    expect(item).toMatchObject({ key: key(20), number: 20, section: "review", actions: ["review"], person: { login: "alice" }, target: { number: 20 } });
    expect(item.children.map((child) => [child.number, chips(child)])).toEqual([[21, ["2/2"]]]);
    expect(chips(item)).toEqual(["stack of 2"]);
    expect(item.target.stack).toEqual([
      { number: 20, head: "x", base: "main", review: true },
      { number: 21, head: "y", base: "x", review: true },
    ]);
  });

  it("ATT-04: shows CI failing on a stack asking for my review when any PR in it fails", () => {
    expect(chips(run({ reviews: [hers, pr(21, { author: alice, baseRefName: "x" }, "FAILURE")] }).items[0])).toEqual(["CI failing", "stack of 2"]);
  });

  it("ATT-04, MEN-01: a mention on an upper PR of the stack makes the whole stack a reply", () => {
    const mentioned = mention(21, [comment(bob, "@me can you look at this one first?", 0.5)], { __typename: "PullRequest" });
    const attention = run({ reviews: [hers, hersTop], mentions: [mentioned] });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ number: 20, section: "reply", actions: ["reply", "acknowledge", "review"], person: { login: "bob" } });
  });

  it("ATT-04: my PR on someone else's asking for my review is one item: Review first, then my actions on my PR", () => {
    const attention = run({ mine: [minesOnHers], reviews: [hers, hersTop] });
    expect(attention.items).toHaveLength(1);
    const [item] = attention.items;
    // Led by the stack's bottom; GitHub actions act on my PR.
    expect(item).toMatchObject({ number: 20, section: "review", actions: ["review", "fix", "rerun"], target: { number: 22, headRefName: "z" } });
    expect(item.children.map((child) => child.number)).toEqual([21, 22]);
    expect(item.target.stack?.map((p) => [p.number, !!p.review])).toEqual([
      [20, true],
      [21, true],
      [22, false],
    ]);
    expect(chips(item)).toEqual(["stack of 3"]);
  });

  it("ATT-04: someone else's PR on mine is one item, the more urgent part leading", () => {
    const mine = pr(30, { headRefName: "m" }, "FAILURE");
    const theirs = pr(31, { author: alice, baseRefName: "m" });
    const [item, ...rest] = run({ mine: [mine], reviews: [theirs] }).items;
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ number: 30, section: "review", actions: ["review", "fix", "rerun"], target: { number: 30 } });
    // A mention on my PR outranks the review.
    const mentioned = mention(30, [comment(bob, "@me ping", 0.5)], { __typename: "PullRequest" });
    expect(run({ mine: [mine], reviews: [theirs], mentions: [mentioned] }).items[0]).toMatchObject({ section: "reply", actions: ["reply", "acknowledge", "review"] });
  });

  it("ATT-04, UPS-02: my PR behind the PR of someone else's it builds on says so", () => {
    const [item] = run({ mine: [minesOnHers], reviews: [hers, hersTop] }, { behind: { [key(22)]: 2 } }).items;
    expect(item.children.find((child) => child.number === 22)).toMatchObject({ attention: true });
    expect(chips(item.children.find((child) => child.number === 22)!)).toContain("2 behind #21");
  });

  it("ATT-04: a PR from a fork never parents another, whatever its branch is called", () => {
    const fork = pr(40, { author: alice, headRefName: "main-fix", isCrossRepository: true });
    const other = pr(41, { author: bob, baseRefName: "main-fix" });
    expect(
      run({ reviews: [fork, other] })
        .items.map((item) => item.number)
        .sort((a, b) => a - b),
    ).toEqual([40, 41]);
  });

  it("REV-01: a stack only asking for my review stays a pull request, even if it closes an issue", () => {
    const closes = { nodes: [{ number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } }] };
    expect(run({ reviews: [pr(20, { author: alice, closingIssuesReferences: closes })] }).items[0]).toMatchObject({ kind: "pr", number: 20 });
  });

  it("SES-03, SES-08: a session on any PR in the stack shows on its item", () => {
    const [item] = run({ reviews: [hers, hersTop] }).items;
    // Started from Paseo on the top PR, outside Attention Span.
    const linked = linkedSessions([], [{ id: "a", status: "running", workspaceId: "w" }], [{ id: "w", workspaceKind: "worktree", githubRuntime: { pullRequest: { url: hersTop.url } } }]);
    expect(itemSessions(linked, item).map((agent) => agent.id)).toEqual(["a"]);
  });
});

describe("review asked for again", () => {
  const mine = (state: string, days: number, oid = "reviewed") => ({ author: me, state, submittedAt: daysAgo(days), commit: { oid } });

  it("REV-02: a request after my review is marked review again, with when and on which commit I reviewed it", () => {
    const [item] = run({ reviews: [pr(1, { author: alice, latestReviews: { nodes: [mine("CHANGES_REQUESTED", 2)] } })] }).items;
    expect(item).toMatchObject({ section: "review", actions: ["review"] });
    expect(chips(item)).toEqual(["review again"]);
    expect(item.target.stack).toEqual([{ number: 1, head: "branch-1", base: "main", review: true, reviewed: { at: daysAgo(2), oid: "reviewed" } }]);
  });

  it("REV-02: any review of mine counts, a comment or a dismissed one too", () => {
    for (const state of ["COMMENTED", "APPROVED", "DISMISSED"]) {
      expect(chips(run({ reviews: [pr(1, { author: alice, latestReviews: { nodes: [mine(state, 1)] } })] }).items[0])).toEqual(["review again"]);
    }
  });

  it("REV-01, REV-02: a first request, or one where only others reviewed, is a plain review", () => {
    const others = { nodes: [{ author: bob, state: "APPROVED", submittedAt: daysAgo(1), commit: { oid: "x" } }] };
    for (const first of [pr(1, { author: alice }), pr(1, { author: alice, latestReviews: others })]) {
      const [item] = run({ reviews: [first] }).items;
      expect(chips(item)).toEqual([]);
      expect(item.target.stack?.[0].reviewed).toBeUndefined();
    }
  });

  it("REV-02: a review GitHub kept no commit for still counts, without one", () => {
    const [item] = run({ reviews: [pr(1, { author: alice, latestReviews: { nodes: [{ ...mine("COMMENTED", 1), commit: null }] } })] }).items;
    expect(item.target.stack?.[0].reviewed).toEqual({ at: daysAgo(1) });
  });

  it("REV-02, ATT-04: in a stack, only the PRs I reviewed before carry it; the stack is marked once", () => {
    const hers = pr(20, { author: alice, headRefName: "x", latestReviews: { nodes: [mine("COMMENTED", 3, "old20")] } });
    const hersTop = pr(21, { author: alice, baseRefName: "x", headRefName: "y" });
    const [item] = run({ reviews: [hers, hersTop] }).items;
    expect(chips(item)).toEqual(["review again", "stack of 2"]);
    expect(item.target.stack?.map((p) => [p.number, p.reviewed?.oid])).toEqual([
      [20, "old20"],
      [21, undefined],
    ]);
  });

  it("REV-02: my own PRs aren't reviews, whoever reviewed them", () => {
    const [item] = run({ mine: [pr(1, { latestReviews: { nodes: [mine("COMMENTED", 1)] }, reviewRequests: asked })] }).items;
    expect(chips(item)).not.toContain("review again");
    expect(item.target.stack?.[0].reviewed).toBeUndefined();
  });
});

describe("drafts", () => {
  it("PRS-05: lists my drafts after everything that isn't a draft", () => {
    expect(run({ mine: [pr(1, { isDraft: true }), pr(2, {}, "FAILURE")] }).items.map((item) => item.section)).toEqual(["ci", "drafts"]);
  });

  it("PRS-06: other people's drafts show only where they ask something of me", () => {
    const draft = pr(90, { author: alice, isDraft: true });
    expect(sections(run({ reviews: [draft] }).items)).toEqual([[90, "review"]]);
    const busy = issue(90, [comment(alice, "wip, pushing more tonight", 1)], "Draft", { __typename: "PullRequest" });
    expect(run({ involved: [busy] }).items).toEqual([]);
  });

  it("PRS-11: a healthy draft offers Ready for review; a failing one, Fix and Rerun", () => {
    expect(run({ mine: [pr(1, { isDraft: true })] }).items[0].actions).toEqual(["ready"]);
    expect(run({ mine: [pr(1, { isDraft: true }, "PENDING")] }).items[0].actions).toEqual(["ready"]);
    expect(run({ mine: [pr(1, { isDraft: true }, "FAILURE")] }).items[0].actions).toEqual(["fix", "rerun"]);
    expect(run({ mine: [pr(1, { isDraft: true, mergeable: "CONFLICTING" })] }).items[0].actions).toEqual(["rebase"]);
  });

  it("PRS-07: a draft untouched for 30 days offers Refresh and Close", () => {
    const [item] = run({ mine: [pr(1, { isDraft: true, updatedAt: daysAgo(60), mergeable: "CONFLICTING" })] }).items;
    expect(item).toMatchObject({ draft: true, actions: ["refresh", "close"] });
    expect(chips(item)).toContain("untouched 2 months");
  });

  it("PRS-08: leaves out my PRs assigned to someone else", () => {
    const handedOver = pr(1, { isDraft: true, assignees: { nodes: [{ login: "alice" }] } });
    const shared = pr(2, { isDraft: true, assignees: { nodes: [{ login: "alice" }, { login: "me" }] } });
    expect(run({ mine: [handedOver, shared] }).items.map((item) => item.number)).toEqual([2]);
  });
});

describe("issues", () => {
  it("ATT-03: a mention on the issue makes it a reply, without the waiting PR's duration chip", () => {
    const closes = { nodes: [{ number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } }] };
    const attention = run({ mine: [pr(1, { closingIssuesReferences: closes })], mentions: [mention(50, [comment(bob, "@me weekends too?", 0.5)])] });
    expect(attention.items[0]).toMatchObject({ kind: "issue", number: 50, section: "reply", person: { login: "bob" } });
    expect(chips(attention.items[0])).toEqual(["PR #1"]);
  });

  it("ATT-03: groups PRs under the issue they close, led by the issue", () => {
    const closes = { nodes: [{ number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } }] };
    const attention = run({
      mine: [pr(1, { closingIssuesReferences: closes }, "FAILURE"), pr(2, { closingIssuesReferences: closes, reviewDecision: "APPROVED" })],
      assigned: [pickable(50, {})],
    });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ kind: "issue", number: 50, section: "ci", actions: ["fix", "rerun"], target: { number: 1 } });
    expect(attention.items[0].children.map((child) => child.number)).toEqual([1, 2]);
    expect(attention.assigned).toEqual([]); // already in progress
  });

  describe("a stack GitHub links to no issue", () => {
    const issues = { [key(50)]: { number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } } };
    const bottom = (body: string) => pr(10, { headRefName: "a", body });
    const top = (body: string) => pr(11, { baseRefName: "a", body });

    it("ATT-03: groups it under the issue its top PR closes", () => {
      const [item, ...rest] = run({ mine: [bottom("First of two"), top("Closes #50")], assigned: [pickable(50, {})] }, { issues }).items;
      expect(rest).toEqual([]);
      expect(item).toMatchObject({ kind: "issue", number: 50, title: "Issue 50", target: { number: 10 } });
      expect(item.children.map((child) => child.number)).toEqual([10, 11]);
    });

    it("ATT-03: leaves it alone when its descriptions only mention an open issue", () => {
      expect(run({ mine: [bottom("First of two stacked PRs for #50."), top("")] }, { issues }).items[0]).toMatchObject({ kind: "pr", number: 10 });
      expect(run({ mine: [bottom("Follow-up to #50"), top("See #50")] }, { issues }).items[0]).toMatchObject({ kind: "pr", number: 10 });
    });

    it("ATT-03: leaves it alone when what it closes isn't an open issue", () => {
      expect(run({ mine: [bottom("Closes #50"), top("")] }).items[0]).toMatchObject({ kind: "pr", number: 10 });
    });

    it("ATT-03: puts PRs that each close the issue under one item, and one that only mentions it beside them", () => {
      const attention = run({ mine: [pr(1, { body: "Fixes #50" }), pr(2, { body: "Closes #50" }), pr(3, { body: "Follow-up to #50" })] }, { issues });
      expect(attention.items.map((item) => [item.number, item.children.map((child) => child.number)])).toEqual([
        [50, [1, 2]],
        [3, []],
      ]);
    });
  });
});

describe("waiting", () => {
  it("WAI-01: groups my work by what it waits for, with who I'm waiting on", () => {
    const attention = run({
      mine: [pr(1, { reviewRequests: asked }), pr(2, { reviewRequests: asked }, "PENDING")],
      involved: [issue(70, [comment(me, "which shops?", 1)]), issue(72, [comment(alice, "", 1)])],
    });
    expect(sections(attention.items)).toEqual([
      [1, "wait_review"],
      [2, "wait_ci"],
      [70, "wait_answer"],
    ]);
    expect(attention.items[0]).toMatchObject({ waitingOn: [{ login: "bob", avatarUrl: bob.avatarUrl, team: false, since: daysAgo(1) }], chips: [], wait: { reason: "review", since: daysAgo(1) } });
    expect(attention.items[2].wait).toEqual({ reason: "question", since: daysAgo(1) });
  });

  it("WAI-01: says why each waits: a review, a re-review after my reply, or a question", () => {
    const latestReviews = { nodes: [{ author: alice, state: "CHANGES_REQUESTED", submittedAt: daysAgo(2) }] };
    const replied = run({ mine: [pr(1, { reviewDecision: "CHANGES_REQUESTED", latestReviews })] }).items[0];
    expect(replied).toMatchObject({ section: "wait_reviewer", wait: { reason: "re-review" } });
    const unseen = run({ mine: [pr(3, { reviewRequests: { nodes: [{ requestedReviewer: null }] } })] }).items[0];
    expect(unseen.wait?.reason).toBe("review");
  });

  it("WAI-03: a requested bot is fetched and marked, so there's no list to send it", () => {
    const copilot = { __typename: "Bot", login: "copilot", avatarUrl: "https://avatars/c" };
    const [item] = run({ mine: [pr(1, { reviewRequests: { nodes: [{ requestedReviewer: copilot }] } })] }).items;
    expect(item.waitingOn).toEqual([{ login: "copilot", avatarUrl: "https://avatars/c", team: false, bot: true, since: daysAgo(1) }]);
  });

  it("WAI-02: a PR waits on everyone I asked, while CI runs too, and after my reply on whoever asked for changes", () => {
    const both = { nodes: [{ requestedReviewer: bob }, { requestedReviewer: alice }] };
    const [item] = run({ mine: [pr(1, { reviewRequests: both }, "PENDING")] }).items;
    expect(item.section).toBe("wait_ci");
    expect(item.waitingOn?.map((who) => who.login)).toEqual(["bob", "alice"]);
    const latestReviews = { nodes: [{ author: alice, state: "CHANGES_REQUESTED", submittedAt: daysAgo(2) }] };
    const replied = run({ mine: [pr(2, { reviewDecision: "CHANGES_REQUESTED", latestReviews, reviewRequests: asked })] }).items[0];
    expect(replied.section).toBe("wait_reviewer");
    expect(replied.waitingOn?.map((who) => who.login)).toEqual(["alice", "bob"]);
    const ci = run({ mine: [pr(3, { reviewDecision: "CHANGES_REQUESTED", latestReviews, reviewRequests: asked }, "PENDING")] }).items[0];
    expect(ci.section).toBe("wait_ci");
    expect(ci.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
  });

  it("PRS-15: an approved PR stays ready to merge, showing whom I asked that hasn't reviewed yet", () => {
    const approvals = { nodes: [{ author: alice, state: "APPROVED", submittedAt: daysAgo(1) }] };
    const [item] = run({ mine: [pr(1, { reviewDecision: "APPROVED", latestReviews: approvals, reviewRequests: asked })] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"], wait: { reason: "review", since: daysAgo(1) } });
    expect(item.waitingOn).toEqual([{ login: "bob", avatarUrl: bob.avatarUrl, team: false, since: daysAgo(1) }]);
    const [nobody] = run({ mine: [pr(2, { reviewDecision: "APPROVED", latestReviews: approvals })] }).items;
    expect(nobody.waitingOn).toBeUndefined();
  });

  it("PRS-15: any of my PRs in Doing shows whom I asked, people and teams but not bots, approved or not", () => {
    const team = { __typename: "Team", combinedSlug: "acme/frontend", avatarUrl: "https://avatars/t" };
    const copilot = { __typename: "Bot", login: "copilot", avatarUrl: "https://avatars/c" };
    const reviewRequests = { nodes: [{ requestedReviewer: alice }, { requestedReviewer: copilot }, { requestedReviewer: team }] };
    const [item] = run({ mine: [pr(1, { reviewRequests }, "FAILURE")] }).items;
    expect(item.section).toBe("ci");
    expect(item.waitingOn?.map((who) => [who.login, who.team])).toEqual([
      ["alice", false],
      ["acme/frontend", true],
    ]);
  });

  it("PRS-15, PRS-13: a PR the repo's rules block still waits on nobody, so it's under no reviewer in Waiting", () => {
    const attention = run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED", reviewRequests: asked })] });
    const [item] = attention.items;
    expect(item.section).toBe("wait_review");
    expect(item.waitingOn).toBeUndefined();
  });

  it("PRS-15: whom my PR waits on survives grouping: under a stack I'm asked to review, and under an issue someone tagged me on", () => {
    const approved = { reviewDecision: "APPROVED" as const, reviewRequests: asked, commits: commit("SUCCESS", 5) };
    const stacked = run({ reviews: [pr(1, { author: alice, headRefName: "a-1" })], mine: [pr(2, { ...approved, baseRefName: "a-1", headRefName: "a-2" })] }).items;
    expect(stacked).toHaveLength(1);
    expect(stacked[0]).toMatchObject({ section: "review", wait: { reason: "review", tooLong: true } });
    expect(stacked[0].waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    const closes = { nodes: [{ number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } }] };
    const [led] = run({ mine: [pr(3, { ...approved, closingIssuesReferences: closes })], mentions: [mention(50, [comment(alice, "@me which shops?", 0.5)])] }).items;
    expect(led).toMatchObject({ kind: "issue", section: "reply", wait: { reason: "review", since: daysAgo(5) } });
    expect(led.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    // I owe the reply first, so nudging bob isn't fair yet [ATT-11].
    expect(led.wait?.tooLong).toBeUndefined();
  });

  it("PRS-15, PRS-13: a PR the repo's rules block waits on nobody, even when a mention brings it to Doing", () => {
    const blocked = { reviewDecision: "APPROVED" as const, mergeStateStatus: "BLOCKED" as const, reviewRequests: asked };
    const [item] = run({ mine: [pr(1, blocked)], mentions: [mention(1, [comment(alice, "@me ok?", 0.5)], { __typename: "PullRequest" })] }).items;
    expect(item.section).toBe("reply");
    expect([item.waitingOn, item.wait]).toEqual([undefined, undefined]);
  });

  it("PRS-15, ATT-04: on a stack, only the bottom PR's requests show", () => {
    const top = pr(2, { baseRefName: "branch-1", headRefName: "branch-2", reviewRequests: asked });
    const { items } = run({ mine: [pr(1, { reviewDecision: "APPROVED" }), top] });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ number: 1, section: "ready" });
    expect(item.waitingOn).toBeUndefined();
  });

  it("WAI-02: a question waits on who my comments tag since the last answer, outside quotes, from their first tag", () => {
    const tag = (login: string) => `<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/${login}">@${login}</a>`;
    const team = '<a class="team-mention js-team-mention notranslate" data-hovercard-type="team" href="https://github.com/orgs/acme/teams/frontend">@acme/frontend</a>';
    const html = (body: string) => ({ bodyHTML: body });
    const thread = issue(70, [
      comment(me, "", 5, html(`<p>${tag("carol")} first round</p>`)),
      comment(alice, "", 4),
      comment(me, "> @alice said so\n\n@bob @acme/frontend which shops?", 3, html(`<blockquote><p>${tag("alice")} said so</p></blockquote><p>${tag("bob")} ${team} which shops?</p>`)),
      comment(bot, "labelled", 2.5),
      comment(me, "", 2, html(`<p>${tag("Bob")} ${tag("me")} also ${tag("dave")}?</p>`)),
    ]);
    const [item] = run({ involved: [thread] }).items;
    expect(item.section).toBe("wait_answer");
    expect(item.waitingOn).toEqual([
      { login: "bob", team: false, avatarUrl: "https://github.com/bob.png?size=64", since: daysAgo(3) },
      { login: "acme/frontend", team: true, avatarUrl: undefined, since: daysAgo(3) },
      { login: "dave", team: false, avatarUrl: "https://github.com/dave.png?size=64", since: daysAgo(2) },
    ]);
    expect(item.person).toBeUndefined();
  });

  it("WAI-01, WAI-02: a statement that tags someone waits on them, unless only questions wait", () => {
    const tag = (login: string) => `<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/${login}">@${login}</a>`;
    const stated = issue(70, [comment(me, "@bob deployed to staging", 1, { bodyHTML: `<p>${tag("bob")} deployed to staging</p>` })]);
    expect(run({ involved: [stated] }).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "tagged", since: daysAgo(1) } });
    expect(run({ involved: [stated] }, { config: onlyQuestions }).items).toEqual([]);
    expect(run({ involved: [issue(72, [comment(me, "deployed to staging", 1)])] }).items).toEqual([]);
    const both = issue(71, [comment(me, "@bob which shops?", 2, { bodyHTML: `<p>${tag("bob")} which shops?</p>` }), comment(me, "found the logs", 1)]);
    expect(run({ involved: [both] }, { config: onlyQuestions }).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "question" } });
  });

  it("WAI-01, WAI-02: an issue I opened waits on whom its opening tags, until someone comments", () => {
    const tag = (login: string) => `<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/${login}">@${login}</a>`;
    const opened = (comments: ReturnType<typeof comment>[], body: string, extra = {}) =>
      issue(70, comments, "Mine", { author: me, createdAt: daysAgo(2), bodyHTML: `<p>${body}</p>`, comments: { nodes: comments, totalCount: comments.length }, ...extra });
    const tagged = opened([], `${tag("bob")} please take a look`);
    expect(run({ opened: [tagged] }).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob", since: daysAgo(2) }], wait: { reason: "tagged", since: daysAgo(2) } });
    expect(run({ asked: [tagged] }, { config: onlyQuestions }).items).toEqual([]);
    expect(run({ asked: [opened([], `${tag("bob")} can you take a look?`)] }, { config: onlyQuestions }).items[0]).toMatchObject({ wait: { reason: "question" } });
    // My comment after it keeps my words going; someone else's ends them.
    expect(run({ asked: [opened([comment(me, "logs attached", 1)], `${tag("bob")} please take a look`)] }).items[0]).toMatchObject({ waitingOn: [{ login: "bob" }] });
    expect(run({ asked: [opened([comment(bob, "on it", 1, { reactionGroups: [{ viewerHasReacted: true }] })], `${tag("bob")} please take a look`)] }).items).toEqual([]);
    // When older comments weren't fetched, the opening isn't next to my last words.
    const cut = opened([comment(me, "logs attached", 1)], `${tag("bob")} please take a look`);
    expect(run({ asked: [{ ...cut, comments: { ...cut.comments, totalCount: 12 } }] }).items).toEqual([]);
  });

  it("WAI-02: a question that tags nobody waits on nobody", () => {
    const [item] = run({ involved: [issue(70, [comment(me, "@bob which shops?", 1, { bodyHTML: "<p>@bob which shops?</p>" })])] }).items;
    expect(item).toMatchObject({ section: "wait_answer", waitingOn: undefined });
  });

  it("ATT-11: after 3 days work waits too long, and stays in Waiting, under whoever it waits on", () => {
    const attention = run({ mine: [pr(1, { reviewRequests: asked, commits: commit("SUCCESS", 4) })], involved: [issue(71, [comment(me, "any news?", 5)])] });
    expect(sections(attention.items)).toEqual([
      [1, "wait_review"],
      [71, "wait_answer"],
    ]);
    expect(attention.items.map((item) => item.wait)).toEqual([
      { reason: "review", since: daysAgo(4), tooLong: true },
      { reason: "question", since: daysAgo(5), tooLong: true },
    ]);
    expect(attention.items[0].waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    const fresh = run({ mine: [pr(2, { reviewRequests: asked, commits: commit("SUCCESS", 2) })] }).items[0];
    expect(fresh.wait).toEqual({ reason: "review", since: daysAgo(2) });
  });

  it("ATT-08, ATT-11: a nudge on my PR is my latest activity, which brings back a dismissal, but its wait still counts from my push", () => {
    const nudged = { reviewRequests: asked, commits: commit("SUCCESS", 4), comments: { nodes: [comment(me, "@bob any update?", 1)] } };
    const [item] = run({ mine: [pr(1, nudged)] }).items;
    expect(item).toMatchObject({ section: "wait_review", mineAt: daysAgo(1), wait: { since: daysAgo(4), tooLong: true } });
    const [quiet] = run({ mine: [pr(1, { reviewRequests: asked, commits: commit("SUCCESS", 4) })] }).items;
    expect(quiet.mineAt).toBe(daysAgo(4));
    const [thread] = run({ involved: [issue(70, [comment(me, "@bob which shops?", 2)])] }).items;
    expect(thread.mineAt).toBe(daysAgo(2));
  });

  it("ATT-11, PRS-15: my PR in Doing waits too long on whom I asked only when nudging them is fair", () => {
    const old = (ci: string) => ({ reviewRequests: asked, commits: commit(ci, 5) });
    const approved = run({ mine: [pr(1, { ...old("SUCCESS"), reviewDecision: "APPROVED" })] }).items[0];
    expect(approved).toMatchObject({ section: "ready", wait: { reason: "review", since: daysAgo(5), tooLong: true } });
    const unfair = run({
      mine: [pr(2, old("FAILURE")), pr(3, { ...old("SUCCESS"), mergeable: "CONFLICTING" }), pr(4, { ...old("PENDING"), reviewDecision: "APPROVED" }), pr(5, old("PENDING")), pr(6, old("SUCCESS"))],
      mentions: [mention(6, [comment(alice, "@me which one?", 0.5)], { __typename: "PullRequest" })],
    }).items;
    expect(unfair.map((item) => [item.number, item.section, item.wait?.tooLong])).toEqual([
      [6, "reply", undefined],
      [2, "ci", undefined],
      [4, "ready", undefined],
      [3, "upstream", undefined],
      [5, "wait_ci", undefined],
    ]);
  });
});

describe("answered", () => {
  it("ATT-16: a recent comment after mine on my issue, without a mention, is mine, with Reply and 👍", () => {
    const [item] = run({ involved: [issue(70, [comment(me, "which shops?", 2), comment(alice, "Only **the Danish** one", 0.5)], "Mine", { author: me })] }).items;
    expect(item).toMatchObject({ section: "answered", actions: ["reply", "acknowledge"], person: { login: "alice", snippet: "Only the Danish one", since: daysAgo(0.5) }, chips: [] });
    expect(item.person?.comments?.map((c) => c.body)).toEqual(["Only **the Danish** one"]);
    expect(item.othersActivityAt).toBe(daysAgo(0.5));
  });

  it("ATT-16, MEN-02, WAI-01: replying with a question makes it wait again, an untagged statement doesn't; a 👍 on the answer clears it", () => {
    const replied = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, which version?", 0.5)]);
    expect(sections(run({ involved: [replied] }).items)).toEqual([[70, "wait_answer"]]);
    const stated = issue(72, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, looking", 0.5)]);
    expect(run({ involved: [stated] }).items).toEqual([]);
    const reacted = issue(71, [comment(me, "which shops?", 2), comment(alice, "Danish", 1, { reactionGroups: [{ viewerHasReacted: true }] })]);
    expect(run({ involved: [reacted] }).items).toEqual([]);
  });

  it("ATT-16, MEN-05: a bot commenting after my question doesn't answer it", () => {
    expect(sections(run({ involved: [issue(70, [comment(me, "?", 1), comment(bot, "labelled", 0.5)])] }).items)).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-17: replies on someone else's thread that don't tag me are left out, unless I allow it", () => {
    const thread = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 0.5)]);
    expect(run({ involved: [thread] }).items).toEqual([]);
    expect(run({ involved: [thread] }, { config: follow }).items[0]).toMatchObject({ section: "answered", person: { login: "alice" } });
  });

  it("ATT-16, ATT-17: even when allowed, only comments from the last mentionDays count", () => {
    expect(run({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "+1", 40)])] }, { config: follow }).items).toEqual([]);
    const [item] = run({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "fixed in 2.4?", 2)])] }, { config: follow }).items;
    expect(item).toMatchObject({ section: "answered", person: { login: "bob" } });
    expect(item.person?.comments?.map((c) => c.author)).toEqual(["bob"]);
  });

  it("ATT-16: on my own issue, any recent comment is an update, even if I never commented", () => {
    const mine = issue(70, [comment(alice, "can't reproduce", 1)], "Mine", { author: me });
    expect(run({ involved: [mine] }).items[0]).toMatchObject({ section: "answered", person: { login: "alice" } });
    expect(run({ involved: [{ ...mine, comments: { nodes: [comment(alice, "old", 60)] } }] }).items).toEqual([]);
  });

  it("ATT-16: a conversation comment on my PR leads it, with Reply and 👍", () => {
    const thread = issue(1, [comment(bob, "could you split this?", 0.2)], "PR 1", { __typename: "PullRequest", author: me });
    const [item] = run({ mine: [pr(1, { reviewRequests: asked })], involved: [thread] }).items;
    expect(item).toMatchObject({ section: "answered", actions: ["reply", "acknowledge"], person: { login: "bob" } });
  });

  it("PRS-08: a PR I handed over stays out, even with comments after mine", () => {
    const thread = issue(1, [comment(bob, "?", 0.2)], "PR 1", { __typename: "PullRequest", author: me });
    expect(run({ mine: [pr(1, { assignees: { nodes: [{ login: "bob" }] } })], involved: [thread] }).items).toEqual([]);
  });

  it("ATT-11: a question on my own issue stays however old; on someone else's, only while fresh", () => {
    const [item] = run({ asked: [issue(70, [comment(me, "still needed?", 45)], "Mine", { author: me })] }).items;
    expect(item).toMatchObject({ section: "wait_answer" });
    expect(item.wait).toEqual({ reason: "question", since: daysAgo(45), tooLong: true });
    expect(run({ involved: [issue(71, [comment(me, "still needed?", 45)])] }).items).toEqual([]);
    expect(searchVariables(config, NOW).asked).not.toContain("updated:");
    expect(searchVariables(config, NOW).asked).toContain("commenter:@me");
    expect(searchVariables(config, NOW).opened).toContain("-commenter:@me");
    expect(searchVariables(config, NOW).opened).not.toContain("updated:");
    expect(searchVariables(config, NOW).involved).toContain("involves:@me updated:>=");
  });

  it("ATT-16: once my comment is out of the last ones on someone else's thread, the conversation has moved on", () => {
    expect(run({ involved: [issue(70, [comment(alice, "", 3), comment(bob, "", 2)])] }).items).toEqual([]);
  });

  it("ATT-16: a thread both searches found is listed once", () => {
    const mine = issue(70, [comment(me, "still needed?", 5)], "Mine", { author: me });
    expect(sections(run({ involved: [mine], asked: [mine] }).items)).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-03, ATT-16: an answer on an issue my PR closes leads its item", () => {
    const closes = { nodes: [{ number: 50, title: "Issue 50", url: "u", repository: { nameWithOwner: REPO } }] };
    const attention = run({
      mine: [pr(1, { closingIssuesReferences: closes, reviewRequests: asked })],
      involved: [issue(50, [comment(me, "which shops?", 2), comment(alice, "Danish", 1)], "Issue 50", { author: me })],
    });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ kind: "issue", section: "answered", person: { login: "alice" }, actions: ["reply", "acknowledge"] });
  });
});

describe("needs a reviewer", () => {
  it("PRS-12: a PR nobody was asked to review is mine, with Merge once CI passed on the current base", () => {
    const [item] = run({ mine: [pr(1)] }).items;
    expect(item).toMatchObject({ section: "needs_reviewer", actions: ["request_review", "merge"], person: undefined });
    expect(run({ mine: [pr(1)] }, { behind: { [key(1)]: 2 } }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-12: stays mine while CI runs, and never waits too long", () => {
    expect(run({ mine: [pr(1, {}, "PENDING")] }).items[0]).toMatchObject({ section: "needs_reviewer", actions: ["request_review"] });
    expect(chips(run({ mine: [pr(1, {}, "PENDING")] }).items[0])).toContain("CI running");
    expect(sections(run({ mine: [pr(1, { commits: commit("SUCCESS", 9) })] }).items)).toEqual([[1, "needs_reviewer"]]);
  });

  it("WAI-01, PRS-12: a request to a team waits for review, showing the team", () => {
    const team = { __typename: "Team", combinedSlug: "acme/frontend", avatarUrl: "https://avatars/t" };
    const [item] = run({ mine: [pr(1, { reviewRequests: { nodes: [{ requestedReviewer: team }] } })] }).items;
    expect(item).toMatchObject({ section: "wait_review", waitingOn: [{ login: "acme/frontend", avatarUrl: "https://avatars/t", team: true }] });
  });

  it("PRS-12: a request I can't see the reviewer of still counts", () => {
    expect(run({ mine: [pr(1, { reviewRequests: { nodes: [{ requestedReviewer: null }] } })] }).items[0].section).toBe("wait_review");
  });

  it("PRS-12: a review that only commented, by a person or a bot, with nobody asked again, is mine to re-request", () => {
    for (const author of [alice, bot]) {
      const latestReviews = { nodes: [{ author, state: "COMMENTED", submittedAt: daysAgo(1) }] };
      expect(run({ mine: [pr(1, { latestReviews, mergeStateStatus: "BLOCKED" })] }).items[0]).toMatchObject({ section: "needs_reviewer", actions: ["request_review"] });
      expect(run({ mine: [pr(1, { latestReviews, mergeStateStatus: "CLEAN" })] }).items[0].actions).toEqual(["request_review", "merge"]);
    }
  });

  it("PRS-12: a bot's approval is an approval, when the repo counts it", () => {
    const latestReviews = { nodes: [{ author: bot, state: "APPROVED", submittedAt: daysAgo(1) }] };
    expect(run({ mine: [pr(1, { latestReviews, reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" })] }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
  });

  it("PRS-12: my own review doesn't count as asking", () => {
    const latestReviews = { nodes: [{ author: me, state: "COMMENTED", submittedAt: daysAgo(1) }] };
    expect(run({ mine: [pr(1, { latestReviews })] }).items[0].section).toBe("needs_reviewer");
  });

  it("ATT-04, PRS-12: the bottom PR decides; a PR above it nobody was asked on says so", () => {
    const top = pr(11, { baseRefName: "branch-10" });
    const [item] = run({ mine: [pr(10, { reviewRequests: asked }), top] }).items;
    expect(item.section).toBe("wait_review");
    expect(chips(item.children[0])).toContain("no reviewer");
  });

  it("PRS-12: offers who reviewed or was asked on my PRs in the repo, latest first, without me or bots", () => {
    const latestReviews = {
      nodes: [
        { author: alice, state: "APPROVED", submittedAt: daysAgo(3) },
        { author: me, state: "COMMENTED", submittedAt: daysAgo(1) },
        { author: bot, state: "COMMENTED", submittedAt: daysAgo(1) },
      ],
    };
    const later = { nodes: [{ author: bob, state: "COMMENTED", submittedAt: daysAgo(1) }] };
    const attention = run({ mine: [pr(1, { latestReviews }), pr(2, { latestReviews: later, reviewRequests: { nodes: [{ requestedReviewer: alice }] } })] });
    expect(attention.reviewers?.[REPO]?.map((reviewer) => reviewer.login)).toEqual(["bob", "alice"]);
  });
});

describe("asking to close an issue", () => {
  const repository = { nameWithOwner: REPO };
  const merged = (number: number, days: number, body: string, linked: number[] = []) => ({
    number,
    title: `Step ${number}`,
    url: `u${number}`,
    body,
    mergedAt: daysAgo(days),
    repository,
    closingIssuesReferences: { nodes: linked.map((n) => ({ number: n, repository })) },
  });
  const referenced = (number: number, state: string, openPrs = 0) => ({
    [`${REPO}#${number}`]: {
      number,
      title: `Issue ${number}`,
      url: `u${number}`,
      state,
      repository,
      closedByPullRequestsReferences: { nodes: Array.from({ length: openPrs }, () => ({ state: "OPEN" })) },
    },
  });

  it("ATT-24, ATT-03: asks about an open issue my merged PRs worked on, whether GitHub links it or a description closes it", () => {
    const asks = classifyCloseAsks({
      ...search({ merged: [merged(62, 1, "Closes #60"), merged(61, 3, "", [60])] }),
      referenced: referenced(60, "OPEN"),
    });
    expect(asks.map((ask) => [ask.number, ask.prs.map((pr) => pr.number), ask.mergedAt])).toEqual([[60, [61, 62], daysAgo(1)]]);
  });

  it("ATT-24, ATT-22: the PRs under an issue asked about keep their branch, so a session on one finds its row once it's closed", () => {
    const [ask] = classifyCloseAsks({ ...search({ merged: [{ ...merged(61, 1, "Fixes #60"), headRefName: "export-csv", mergedBy: { login: "dave" } }] }), referenced: referenced(60, "OPEN") });
    const closed = { ...item(`${REPO}#60`, "done", { kind: "issue", closedAt: daysAgo(0), children: ask.prs }) };
    expect(closedBranches({ history: [closed] }).get(`${REPO}\0export-csv`)).toBe(`${REPO}#61`);
    expect(ask.prs[0].mergedBy).toBe("dave");
  });

  it("ATT-24: doesn't ask while anyone's PR is open for it, once it's closed, or about an issue a PR only mentioned", () => {
    const asks = classifyCloseAsks({
      ...search({
        closed: [{ number: 57, title: "Done", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository }],
        merged: [merged(63, 1, "Closes #59"), merged(64, 1, "Closes #58"), merged(65, 1, "Fixes #57, see #56"), merged(66, 1, "Follow-up to #55")],
      }),
      referenced: { ...referenced(59, "OPEN", 1), ...referenced(58, "CLOSED"), ...referenced(56, "OPEN"), ...referenced(55, "OPEN") },
    });
    expect(asks).toEqual([]);
  });
});

describe("history", () => {
  it("HIS-01: lists closed issues with the PRs that closed them, and lone merged PRs", () => {
    const items = classifyHistory(
      search({
        closed: [{ number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository: { nameWithOwner: REPO } }],
        merged: [
          {
            number: 61,
            title: "Verify backups",
            url: "u",
            mergedAt: daysAgo(1),
            repository: { nameWithOwner: REPO },
            closingIssuesReferences: { nodes: [{ number: 60, repository: { nameWithOwner: REPO } }] },
          },
          { number: 62, title: "Fix VAT", url: "u", mergedAt: daysAgo(2), repository: { nameWithOwner: REPO }, closingIssuesReferences: { nodes: [] } },
        ],
      }),
    );
    expect(items.map((item) => [item.number, item.section, item.closedAt, item.children.map((c) => c.number)])).toEqual([
      [60, "done", daysAgo(1), [61]],
      [62, "done", daysAgo(2), []],
    ]);
  });

  it("HIS-01, ATT-03: puts a merged PR under the closed issue its description closes, not one it only mentions", () => {
    const repository = { nameWithOwner: REPO };
    const merged = (number: number, body: string) => ({ number, title: "Step", url: "u", body, mergedAt: daysAgo(1), repository, closingIssuesReferences: { nodes: [] } });
    const items = classifyHistory(
      search({
        closed: [{ number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository }],
        merged: [merged(61, "Fixes #60"), merged(62, "Closes #60"), merged(63, "Follow-up to #60")],
      }),
    );
    expect(items.map((item) => [item.number, item.children.map((c) => c.number)])).toEqual([
      [60, [61, 62]],
      [63, []],
    ]);
  });

  it("HIS-05: says who merged my PR when it wasn't me", () => {
    const repository = { nameWithOwner: REPO };
    const merged = (number: number, by: string | null) => ({
      number,
      title: "Step",
      url: "u",
      mergedAt: daysAgo(1),
      mergedBy: by ? { login: by } : null,
      repository,
      closingIssuesReferences: { nodes: [] },
    });
    const items = classifyHistory(search({ merged: [merged(70, "dave"), merged(71, "ME"), merged(72, null)] }));
    expect(items.map((item) => [item.number, item.mergedBy])).toEqual([
      [70, "dave"],
      [71, undefined],
      [72, undefined],
    ]);
    // Under the issue it closed too.
    const [issue] = classifyHistory(
      search({
        closed: [{ number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository }],
        merged: [{ ...merged(61, "dave"), closingIssuesReferences: { nodes: [{ number: 60, repository }] } }],
      }),
    );
    expect(issue.children.map((child) => [child.number, child.mergedBy])).toEqual([[61, "dave"]]);
  });

  it("ATT-22: merged PRs carry their branch, alone or under their issue, so a session left on it finds its row", () => {
    const repository = { nameWithOwner: REPO };
    const items = classifyHistory(
      search({
        closed: [{ number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository }],
        merged: [
          { number: 61, title: "Verify", url: "u", headRefName: "verify-backups", mergedAt: daysAgo(3), repository, closingIssuesReferences: { nodes: [{ number: 60, repository }] } },
          { number: 62, title: "Fix VAT", url: "u", headRefName: "fix-vat", mergedAt: daysAgo(2), repository, closingIssuesReferences: { nodes: [] } },
        ],
      }),
    );
    const branches = closedBranches({ history: items });
    expect(branches.get(`${REPO}\0verify-backups`)).toBe(`${REPO}#61`);
    expect(branches.get(`${REPO}\0fix-vat`)).toBe(`${REPO}#62`);
  });

  it("HIS-02, ATT-19: lists PRs I reviewed apart from my own work, with their author", () => {
    const [item] = classifyHistory(search({ reviewed: [{ number: 63, title: "Onboarding", url: "u", mergedAt: daysAgo(3), repository: { nameWithOwner: REPO }, author: alice }] }));
    expect(item).toMatchObject({ section: "reviewed", person: { login: "alice", role: "author" } });
  });

  it("HIS-04: tells each finished item's kind from its type, labels or title, on a chip", () => {
    const repository = { nameWithOwner: REPO };
    const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
    const items = classifyHistory(
      search({
        closed: [
          { number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository, issueType: { name: "Bug" }, labels: labels("enhancement") },
          { number: 64, title: "Notes", url: "u", closedAt: daysAgo(5), stateReason: "COMPLETED", repository, issueType: null, labels: labels() },
          { number: 66, title: "Planner", url: "u", closedAt: daysAgo(5), stateReason: "COMPLETED", repository, issueType: { name: "Epic" }, labels: labels() },
          { number: 67, title: "fix: renderer", url: "u", closedAt: daysAgo(5), stateReason: "COMPLETED", repository, issueType: { name: "Spike" }, labels: labels("bug") },
        ],
        merged: [
          { number: 61, title: "chore: tidy", url: "u", mergedAt: daysAgo(2), repository, labels: labels(), closingIssuesReferences: { nodes: [] } },
          { number: 62, title: "Speed up", url: "u", mergedAt: daysAgo(3), repository, labels: labels("kind/feature"), closingIssuesReferences: { nodes: [] } },
          { number: 63, title: "Tidy", url: "u", mergedAt: daysAgo(4), repository, closingIssuesReferences: { nodes: [] } },
          { number: 68, title: "refactor: one pipeline", url: "u", mergedAt: daysAgo(4), repository, labels: labels(), closingIssuesReferences: { nodes: [] } },
        ],
        reviewed: [{ number: 65, title: "Onboarding", url: "u", mergedAt: daysAgo(3), repository, author: alice, labels: labels("bug") }],
      }),
    );
    expect(items.map((item) => [item.number, item.work?.kind, chips(item)]).sort(([a], [b]) => Number(a) - Number(b))).toEqual([
      [60, "bug", ["bug"]],
      [61, "task", ["task"]],
      [62, "feature", ["feature"]],
      [63, undefined, []],
      [64, undefined, []],
      [65, "bug", ["bug"]],
      [66, "epic", ["epic"]],
      [67, undefined, ["spike"]],
      [68, "debt", ["debt"]],
    ]);
  });

  it("HIS-03: a not planned issue is marked, and the PRs that referred to it are listed on their own", () => {
    const repository = { nameWithOwner: REPO };
    const items = classifyHistory(
      search({
        closed: [{ number: 60, title: "Dark mode", url: "u", closedAt: daysAgo(1), stateReason: "NOT_PLANNED", repository }],
        merged: [{ number: 61, title: "Spike dark mode", url: "u", mergedAt: daysAgo(2), repository, closingIssuesReferences: { nodes: [{ number: 60, repository }] } }],
      }),
    );
    expect(items.map((item) => [item.number, item.notPlanned, item.children.length])).toEqual([
      [60, true, 0],
      [61, undefined, 0],
    ]);
  });

  it("HIS-04: asks for labels and issue types, bounded, with History's searches", () => {
    const query = searchQuery(HISTORY_SEARCHES);
    expect(query).toContain("issueType { name }");
    expect(query.match(/labels\(first: 20\) \{ nodes \{ name \} \}/g)).toHaveLength(3);
  });

  it("HIS-01: searches from midnight on the oldest week's Monday in the device's time zone, to the second", () => {
    const start = (now: string, timeZone?: string) => searchVariables(AttentionConfig.parse({ historyWeeks: 1 }), new Date(now), timeZone).merged.match(/merged:>=(\S+)/)![1];
    // Monday 01:00 in Tokyo is still Sunday in UTC.
    expect(start("2026-11-15T16:00:00Z", "Asia/Tokyo")).toBe("2026-11-15T15:00:00+00:00");
    expect(start("2026-11-15T16:00:00Z")).toBe("2026-11-09T00:00:00+00:00");
    // Sunday 23:00 in Los Angeles is already Monday in UTC.
    expect(start("2026-11-16T07:00:00Z", "America/Los_Angeles")).toBe("2026-11-09T08:00:00+00:00");
    expect(start("2026-11-16T07:00:00Z")).toBe("2026-11-16T00:00:00+00:00");
    // Weeks back across the end of daylight saving (1 November) start at that week's own midnight.
    const weeks = searchVariables(AttentionConfig.parse({ historyWeeks: 3 }), new Date("2026-11-11T12:00:00Z"), "America/Los_Angeles");
    expect(weeks.closed).toContain("closed:>=2026-10-26T07:00:00+00:00");
  });
});

describe("mentions", () => {
  it("MEN-01: lists a thread where a person mentioned me and is waiting", () => {
    const [item] = run({ mentions: [mention(80, [comment(alice, "hey @me can you check the login flow?", 3)])] }).items;
    expect(item).toMatchObject({ section: "reply", actions: ["reply", "acknowledge"], person: { login: "alice", avatarUrl: alice.avatarUrl, bot: false } });
    expect(item.person?.snippet).toContain("@me can you check");
  });

  it("MEN-01, MEN-07: the quote is plain text; the 👍 picker keeps the comment's Markdown", () => {
    const body = "> @me earlier\nhey @me can you check [the login flow](https://x/login)? It's **broken**.";
    const [item] = run({ mentions: [mention(80, [comment(alice, body, 3)])] }).items;
    expect(item.person?.snippet).toBe("hey @me can you check the login flow? It's broken.");
    expect(item.person?.comments?.[0].body).toBe(body);
  });

  it("MEN-02: replying, reacting or submitting a review clears a mention", () => {
    const replied = mention(80, [comment(alice, "@me ?", 3), comment(me, "done", 2)]);
    const reacted = mention(81, [comment(alice, "@me ?", 3, { reactionGroups: [{ viewerHasReacted: true }] })]);
    const reviewed = mention(82, [comment(alice, "@me anything harmful here?", 3)], { __typename: "PullRequest", reviews: { nodes: [{ author: me, submittedAt: daysAgo(1) }] } });
    expect(run({ mentions: [replied, reacted, reviewed] }).items).toEqual([]);
  });

  it("MEN-02: a review before the mention doesn't clear it", () => {
    const earlier = mention(83, [comment(alice, "@me one more thing", 1)], { __typename: "PullRequest", reviews: { nodes: [{ author: me, submittedAt: daysAgo(3) }] } });
    expect(run({ mentions: [earlier] }).items).toHaveLength(1);
  });

  it("MEN-03: counts mentions in other people's drafts", () => {
    // The mention search doesn't ask whether a PR is a draft; GitHub's node still is one, and must keep counting.
    const draft = { __typename: "PullRequest", isDraft: true } as Partial<Parameters<typeof mention>[2]>;
    expect(run({ mentions: [mention(82, [comment(alice, "early look please @me", 1)], draft)] }).items.map((item) => item.number)).toEqual([82]);
  });

  it("MEN-04: ignores team mentions and quoted mentions", () => {
    expect(run({ mentions: [mention(83, [comment(alice, "@acme/me please look", 1), comment(alice, "> @me said\nok", 1)])] }).items).toEqual([]);
  });

  it("MEN-05, MEN-06: a bot counts only when it opened an unresolved thread, marked as a bot", () => {
    const opened = mention(84, [comment(bot, "@me deploy finished", 1)], {
      __typename: "PullRequest",
      reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [comment(bot, "@me this leaks a token", 1)] } }] },
    });
    const [item] = run({ mentions: [opened] }).items;
    expect(item).toMatchObject({ number: 84, person: { bot: true, login: "reviewbot" } });
    expect(item.person?.snippet).toContain("leaks a token");
  });

  it("MEN-01: a mention on my own PR makes it a reply", () => {
    const attention = run({ mine: [pr(1, {}, "FAILURE")], mentions: [mention(1, [comment(alice, "@me why?", 1)], { __typename: "PullRequest" })] });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ section: "reply", actions: ["reply", "acknowledge"] });
  });

  it("MEN-07: offers 👍 for every waiting comment, including a description that mentions me", () => {
    const node = mention(85, [comment(alice, "@me first", 2), comment(bob, "@me and this", 1)], { id: "I_85", body: "@me see below", author: bob, createdAt: daysAgo(3) });
    const [item] = run({ mentions: [node] }).items;
    expect(item.actions).toEqual(["reply", "acknowledge"]);
    expect(item.person?.comments?.map((c) => [c.id, c.author])).toEqual([
      ["I_85", "bob"],
      [node.comments.nodes[0].id, "alice"],
      [node.comments.nodes[1].id, "bob"],
    ]);
  });

  it("MEN-02, MEN-07: a 👍 on the description clears it like one on a comment", () => {
    const node = mention(86, [], { id: "I_86", body: "@me please look", reactionGroups: [{ viewerHasReacted: true }] });
    expect(run({ mentions: [node] }).items).toEqual([]);
  });

  it("MEN-07: without comment ids there is nothing to react to, so only Reply", () => {
    const [item] = run({ mentions: [mention(87, [comment(alice, "@me ?", 1, { id: undefined })])] }).items;
    expect(item.actions).toEqual(["reply"]);
  });
});

describe("next up", () => {
  const nextUp = { priority: { field: "Priority" }, effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] }, scope: { field: "Scope" } };
  const priorities = ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"];
  // As the details request reads them: per org [NXT-02].
  const fieldOptions = { acme: { Priority: priorities } };

  it("NXT-01, NXT-02: orders unclaimed issues by priority, then effort, then age", () => {
    const attention = run(
      {
        unclaimed: [
          pickable(1, { Priority: "🏝 P3 Low", Effort: "🦑 Large (1-2w)" }, 50),
          pickable(2, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, 5),
          pickable(3, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, 20),
          pickable(4, { Priority: "🏔 P1 High", Effort: "🦑 Large (1-2w)" }),
          pickable(5, {}),
        ],
      },
      { config: AttentionConfig.parse({ nextUp }), fieldOptions },
    );
    expect(attention.unclaimed.map((issue) => issue.number)).toEqual([4, 3, 2, 1, 5]);
    expect(attention.unclaimed[0]).toMatchObject({ work: { name: "bug", kind: "bug" }, priority: "🏔 P1 High", effort: "🦑 Large (1-2w)", defaultBranch: "main" });
  });

  it("NXT-15: tells each issue's kind as History does: its type, else its labels, else its title, and a type it doesn't know by name", () => {
    const labelled = (number: number, type: string | null, title: string, ...names: string[]) => ({
      ...pickable(number, {}, 10, "Bug", title),
      issueType: type ? { name: type } : null,
      labels: { nodes: names.map((name) => ({ name })) },
    });
    const attention = run(
      {
        unclaimed: [
          labelled(1, null, "Calendar drops events", "bug"),
          labelled(2, "Epic", "Planner"),
          labelled(3, null, "Old tables", "tech debt"),
          labelled(4, "Spike", "fix: faster PDFs", "bug"),
          labelled(5, null, "Devcontainers"),
        ],
      },
      { config: AttentionConfig.parse({ nextUp }), fieldOptions },
    );
    const work = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.work]));
    expect(work).toEqual({ 1: { name: "bug", kind: "bug" }, 2: { name: "epic", kind: "epic" }, 3: { name: "debt", kind: "debt" }, 4: { name: "spike" }, 5: undefined });
  });

  it("NXT-10: says which open PRs already close an issue, and where its priority ranks", () => {
    const pr = (number: number, state: string) => ({ number, url: `https://github.com/${REPO}/pull/${number}`, state, author: alice });
    const attention = run(
      { unclaimed: [{ ...pickable(1, { Priority: "🏔 P1 High" }), closedByPullRequestsReferences: { nodes: [pr(9, "OPEN"), pr(8, "CLOSED")] } }, pickable(2, {})] },
      { config: AttentionConfig.parse({ nextUp }), fieldOptions },
    );
    expect(attention.unclaimed[0]).toMatchObject({ priorityRank: 1, openPrs: [{ number: 9, author: "alice" }] });
    expect(attention.unclaimed[1]).toMatchObject({ priorityRank: undefined, openPrs: [] });
  });

  it("NXT-10: tints priority with the org's colors, and leaves the card to rank it where the org colored none", () => {
    const issues = { unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), pickable(2, { Priority: "🏝 P3 Low" })] };
    const colored = run(issues, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors: { acme: { priority: { "🏔 P1 High": "ORANGE", "🏝 P3 Low": "GRAY" } } } });
    expect(colored.unclaimed.map((issue) => issue.priorityColor)).toEqual(["ORANGE", "GRAY"]);
    const gray = run(issues, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors: { acme: { Priority: { "🏔 P1 High": "GRAY", "🏝 P3 Low": "GRAY" } } } });
    expect(gray.unclaimed.map((issue) => issue.priorityColor)).toEqual([undefined, undefined]);
  });

  it("NXT-10: takes each issue's priority color from its own org, as two orgs may color the same field differently", () => {
    const elsewhere = (number: number) => ({ ...pickable(number, { Priority: "🏔 P1 High" }), repository: { nameWithOwner: "globex/api" } });
    const fieldColors = { acme: { Priority: { "🏔 P1 High": "RED" as const } }, globex: { Priority: { "🏔 P1 High": "GRAY" as const } } };
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), elsewhere(2)] }, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors });
    const byNumber = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.priorityColor]));
    // globex colored nothing, so its card falls back on rank rather than taking acme's red.
    expect(byNumber).toEqual({ 1: "RED", 2: undefined });
  });

  it("NXT-02: ranks each issue's priority by its own org's order, as two orgs may order the same field differently", () => {
    const elsewhere = (number: number, priority: string) => ({ ...pickable(number, { Priority: priority }), repository: { nameWithOwner: "globex/api" } });
    // globex lists Low first: its Low is its top priority, and acme's High its second.
    const options = { acme: { Priority: priorities }, globex: { Priority: ["Low", "High"] } };
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), elsewhere(2, "Low")] }, { config: AttentionConfig.parse({ nextUp }), fieldOptions: options });
    expect(attention.unclaimed.map((issue) => [issue.number, issue.priorityRank])).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  it("NXT-12, NXT-03: puts each issue on its open projects with its Status, and lists those projects with every status in board order", () => {
    const board = (id: string, title: string, closed = false) => ({ id, title, closed });
    const item = (project: ReturnType<typeof board> | null, status?: string) => ({ project, status: status ? { name: status, color: "BLUE" as const } : null });
    const statuses = [
      { name: "Backlog", color: "GRAY" as const },
      { name: "Todo", color: "BLUE" as const },
    ];
    // Ten closed boards, cut short with more to come: whether it's on an open one is unknown.
    const closedTen = Array.from({ length: 10 }, (_, i) => item(board(`P_old${i}`, "Old", true)));
    const attention = run(
      {
        unclaimed: [
          // A board the token can't see (an org's SSO) comes back empty and is left out.
          { ...pickable(1, {}), projectItems: { nodes: [item(board("P_todo", "TODO"), "Todo"), item(board("P_old", "Old", true), "Todo"), item(null), null] } },
          { ...pickable(2, {}), projectItems: { nodes: [item(board("P_ideas", "Ideas"))] } },
          { ...pickable(3, {}), projectItems: { nodes: [], pageInfo: { hasNextPage: false } } },
          pickable(4, {}),
          { ...pickable(5, {}), projectItems: { nodes: closedTen, pageInfo: { hasNextPage: true } } },
        ],
      },
      { projectStatuses: { P_todo: statuses, P_ideas: statuses } },
    );
    const byNumber = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.projects]));
    expect(byNumber).toEqual({
      1: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }],
      2: [{ id: "P_ideas", title: "Ideas" }],
      3: [],
      // Projects weren't asked for, or GitHub cut the list short with none open: unknown, not "on none".
      4: undefined,
      5: undefined,
    });
    expect(attention.projects?.map((project) => [project.title, project.statuses.map((status) => status.name)])).toEqual([
      ["Ideas", ["Backlog", "Todo"]],
      ["TODO", ["Backlog", "Todo"]],
    ]);
    expect(Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, projectFilterIds(issue)]))).toEqual({
      1: ["status:P_todo:Todo"],
      2: ["nostatus:P_ideas"],
      3: ["noproject"],
      // Unknown matches no tick, so a project filter hides it rather than call it on no project.
      4: [],
      5: [],
    });
  });

  it("NXT-12, GH-01: reads projects only in Next up's searches, and only when asked to", () => {
    expect(searchQuery(["unclaimed"])).not.toContain("projectItems");
    expect(searchQuery(["unclaimed"], false, { projects: true })).toContain("projectItems");
    expect(searchQuery(["mine"], true, { projects: true })).not.toContain("projectItems");
    // Each board's statuses come once per board, not with every issue on it.
    expect(searchQuery(["unclaimed"], false, { projects: true })).not.toContain("options");
  });

  it("NXT-06: lists issues assigned to me, ranked the same way", () => {
    const attention = run({ assigned: [pickable(7, { Effort: "Large" }), pickable(8, { Effort: "Tiny" })] }, { config: AttentionConfig.parse({ nextUp }) });
    expect(attention.assigned.map((issue) => issue.number)).toEqual([8, 7]);
  });

  it("NXT-04: reads only the configured fields and repositories", () => {
    const attention = run({ unclaimed: [pickable(1, { Scope: "🔙 Backend", Other: "x" })] }, { config: AttentionConfig.parse({ nextUp }) });
    expect(attention.unclaimed[0]).toMatchObject({ scope: "🔙 Backend", priority: undefined });
    const { searches } = unclaimedSearches(AttentionConfig.parse({ orgs: ["acme"], nextUp: { repos: ["acme/shop"] } }), [], null);
    expect(searches.map((search) => search.source)).toEqual(["repo:acme/shop"]);
    expect(searches[0].query).not.toContain("org:acme");
  });

  it("NXT-04: until I choose, uses the fields named Priority, Effort and Scope, whatever their case; null turns one off", () => {
    const issues = { unclaimed: [pickable(1, { priority: "🏝 P3 Low", Scope: "🔙 Backend" }), pickable(2, { priority: "🏔 P1 High", Effort: "Small" })] };
    const auto = run(issues, { config: AttentionConfig.parse({}), fieldOptions: { acme: { PRIORITY: priorities } } });
    expect(auto.unclaimed.map((issue) => [issue.number, issue.priority, issue.effort, issue.scope, issue.priorityRank])).toEqual([
      [2, "🏔 P1 High", "Small", undefined, 1],
      [1, "🏝 P3 Low", undefined, "🔙 Backend", 3],
    ]);
    const off = run(issues, { config: AttentionConfig.parse({ nextUp: { priority: null, scope: { field: "Effort" } } }), fieldOptions });
    expect(off.unclaimed.map((issue) => [issue.number, issue.priority, issue.scope])).toEqual([
      [1, undefined, undefined],
      [2, undefined, "Small"],
    ]);
  });

  it("NXT-04: looks in my own repos, whole orgs and single repos, one search each", () => {
    const config = AttentionConfig.parse({ nextUp: { mine: true, orgs: ["acme"], repos: ["other/tool"] } });
    const { from, searches } = unclaimedSearches(config, [], "me");
    expect(from).toBe("config");
    expect(searches.map((search) => [search.source, search.query.match(/(user|org|repo):\S+/g)])).toEqual([
      ["mine", ["user:me"]],
      ["org:acme", ["org:acme"]],
      ["repo:other/tool", ["repo:other/tool"]],
    ]);
    expect(nextUpSources(config).map((source) => source.label)).toEqual(["My repos", "acme", "other/tool"]);
    expect(() => unclaimedSearches(config, [], null)).toThrow();
  });

  it("NXT-09: lists an issue found by several sources once, under each, and skips forks for my repos", () => {
    const fork = { ...pickable(2, {}), repository: { nameWithOwner: "me/fork", isFork: true } };
    const merged = mergeUnclaimed([
      { source: "org:acme", nodes: [pickable(1, {})] },
      { source: "repo:acme/shop", nodes: [pickable(1, {}), null] },
      { source: "mine", nodes: [fork] },
    ]);
    expect(merged.map((node) => [node.number, node.sources])).toEqual([[1, ["org:acme", "repo:acme/shop"]]]);
    const attention = run({ unclaimed: merged });
    expect(attention.unclaimed[0].sources).toEqual(["org:acme", "repo:acme/shop"]);
  });

  it("NXT-08: without chosen repos, looks in my Paseo projects' repos, and never in all of GitHub", () => {
    const projects = ["acme/shop", "me/tool"];
    const scope = (config: unknown, repos: string[]) => unclaimedSearches(AttentionConfig.parse(config), repos, null);
    expect(scope({ nextUp: { repos: ["acme/web"] } }, projects).from).toBe("config");
    const where = (result: ReturnType<typeof scope>) => [result.from, result.searches.map((search) => search.query.match(/(org|repo):\S+/g))];
    expect(where(scope({ orgs: ["acme"] }, projects))).toEqual(["config", [["org:acme"]]]);
    expect(where(scope({}, projects))).toEqual(["projects", [["repo:acme/shop", "repo:me/tool"]]]);
    expect(scope({}, [])).toEqual({ from: "none", searches: [] });
    // No sources of its own: back to the orgs and repos, then the projects.
    expect(scope({ nextUp: { mine: false, orgs: [], repos: [] } }, projects).from).toBe("projects");
    const variables = searchVariables(AttentionConfig.parse({}), NOW);
    expect(variables.mine).toBe("is:pr is:open author:@me archived:false"); // the searches about me stay GitHub-wide
  });
});

describe("GitHub requests", () => {
  it("SRC-01, GH-01: scopes every search to the configured orgs and repos", () => {
    const variables = searchVariables(AttentionConfig.parse({ orgs: ["acme"], repos: ["acme/web"] }), NOW);
    for (const query of Object.values(variables)) expect(query).toContain("org:acme repo:acme/web");
    expect(variables.reviews).toContain("user-review-requested:@me");
  });

  it("GH-01: refreshes every 15 minutes by default; the screen never forces a fetch", () => {
    expect(AttentionConfig.parse({}).refreshMinutes).toBe(15);
  });

  it("ATT-08: records the latest activity by others for dismissals", () => {
    const [item] = run({ mine: [pr(1, { reviewThreads: { nodes: [thread(alice, 0.25)] }, comments: { nodes: [comment(me, "", 0.1)] } })] }).items;
    expect(item.othersActivityAt).toBe(daysAgo(0.25));
  });

  it("covers every section with the preview's made-up GitHub", () => {
    const viewer = personAt("me");
    const attention = classifier.classify({ data: { ...liveModel(viewer), ...gitHub.live(NOW, config) }, config, now: NOW });
    const history = classifier.classifyHistory({ viewer, merged: [], reviewed: [], closed: [], referenced: {}, ...gitHub.history(NOW) });
    // Changed by others comes from the ledger, not the searches [HIS-06, HIS-07].
    const changes = changeItems({ ...EMPTY_LEDGER, events: fixtureChanges(NOW), gotIt: fixtureGotIt(NOW) }, NOW, 30, "2000-01-01T00:00:00Z");
    // Every section but Wrap up, which the screen builds from its sessions [ATT-22].
    const shown = new Set([...attention.items, ...history, ...changes.notes, ...changes.history].map((item) => item.section));
    expect([...shown].sort()).toEqual(
      Object.keys(SECTIONS)
        .filter((id) => id !== "wrap")
        .sort(),
    );
    expect(doing(attention).length).toBeGreaterThan(5);
    expect([attention.assigned.length, attention.unclaimed.length]).toEqual([3, 7]);
  });
});
