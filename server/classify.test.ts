import { describe, expect, it } from "vitest";
import { type Item, itemSessions, projectFilterIds, SECTIONS } from "../shared/attention";
import { closedBranches, linkedSessions } from "../shared/linked-sessions";
import { AttentionConfig } from "../shared/config";
import { changeItems, EMPTY_LEDGER } from "./changes";
import * as classifier from "./classify";
import { fixtureChanges, fixtureGotIt } from "./mock/preview";
import { gitHub } from "./mock/preview-github";
import type { Change, Conversation, HistoryData, Issue, ItemRef, LiveData, MergedChange, Message, Person, Review } from "./model";
import { changeModel, clock, closedIssueModel, conversationModel, historyModel, issueModel, item, liveModel, mergedChangeModel, messageModel, personAt } from "../shared/test-builders";

// The classifier on Attention Span's own models; how GitHub's answers become them is server/github/adapter.test.ts's.

const NOW = new Date("2026-10-28T12:00:00Z"); // a Wednesday
const REPO = "acme/shop";
const config = AttentionConfig.parse({ orgs: ["acme"] });
const { daysAgo } = clock(NOW);
const key = (n: number) => `${REPO}#${n}`;
const chips = (item: { chips: { text: string }[] }) => item.chips.map((chip) => chip.text);
const sections = (items: Item[]) => items.map((item) => [item.number, item.section]);
const avatar = (id: number) => `https://avatars.githubusercontent.com/u/${id}?v=4`;

const me = personAt("me");
const alice: Person = { ...personAt("alice"), avatarUrl: avatar(1) };
const bob: Person = { ...personAt("bob"), avatarUrl: avatar(2) };
const bot: Person = { ...personAt("reviewbot"), kind: "bot" };
const team: Person = { ...personAt("acme/frontend"), kind: "team", avatarUrl: "https://avatars/t" };
const copilot: Person = { ...personAt("copilot"), kind: "bot", avatarUrl: "https://avatars/c" };
// Someone a comment tags, with the picture GitHub has for that name [WAI-02].
const tagged = (login: string): Person => ({ ...personAt(login), avatarUrl: `https://github.com/${login}.png?size=64` });

const pushed = (days: number) => ({ lastCommitAt: daysAgo(days), pushedAt: daysAgo(days) });
// A PR of mine: undecided, current, nobody asked, pushed a day ago, and passing unless `checks` says, unless `fields` says otherwise.
const pr = (number: number, fields: Partial<Change> = {}, checks: Change["checks"] = "passing"): Change =>
  changeModel(key(number), me, {
    id: `PR_${number}`,
    title: `PR ${number}`,
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    headCommit: `oid${number}`,
    defaultBranch: "main",
    mergeMethods: ["squash", "rebase"],
    mergesBehind: false,
    decision: "undecided",
    describes: [],
    ...pushed(1),
    checks,
    ...fields,
  });
const review = (by: Person | null, state: Review["state"], days: number, commit?: string): Review => ({ by, state, at: daysAgo(days), ...(commit ? { commit } : {}) });
let comments = 0;
const comment = (author: Person | null, body: string, days: number, fields: Partial<Message> = {}): Message =>
  messageModel(author, body, daysAgo(days), { id: `IC_${++comments}`, url: `https://github.com/${REPO}/issues/1#c${comments}`, ...fields });
const thread = (author: Person, days: number) => ({ resolved: false, openedBy: author, messages: [comment(author, "", days)] });
// Where I may be mentioned: alice's issue with these last comments, unless `fields` says otherwise.
const mention = (number: number, messages: Message[], fields: Partial<Conversation> = {}): Conversation =>
  conversationModel(key(number), alice, messages, { title: `Issue ${number}`, opening: { author: alice, body: "no mention here", createdAt: daysAgo(5), mention: null }, ...fields });
// A thread I've a part in: `by`'s issue, opened 20 days ago and all of it read, unless `fields` says otherwise.
const issue = (number: number, messages: Message[], fields: Partial<Conversation> = {}, by: Person = alice): Conversation =>
  conversationModel(key(number), by, messages, { title: `Issue ${number}`, opening: { author: by, createdAt: daysAgo(20) }, ...fields });
// An issue to pick up, a Bug created 10 days ago, with these field values and the options their org has for them.
const pickable = (number: number, values: Record<string, string>, fields: Partial<Issue> = {}, options: Record<string, string[]> = {}): Issue =>
  issueModel(key(number), {
    title: `Issue ${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    createdAt: daysAgo(10),
    type: "Bug",
    defaultBranch: "main",
    fields: Object.entries(values).map(([name, value]) => ({ name, value, options: options[name] })),
    ...fields,
  });
const created = (days: number) => ({ createdAt: daysAgo(days) });
const issue50: ItemRef = { key: key(50), repo: REPO, number: 50, title: "Issue 50", url: "https://x/50" };
const closes = { linkedIssues: [issue50] };

const run = (parts: Partial<Omit<LiveData, "viewer">>, given = config) => classifier.classify({ data: liveModel(me, parts), config: given, now: NOW });
const classifyHistory = (fields: Partial<HistoryData>) => classifier.classifyHistory(historyModel(me, fields));
const classifyCloseAsks = (fields: Partial<HistoryData>) => classifier.classifyCloseAsks(historyModel(me, fields));
const asked = { requested: [bob] };
const follow = AttentionConfig.parse({ orgs: ["acme"], followThreads: true });
const onlyQuestions = AttentionConfig.parse({ orgs: ["acme"], onlyQuestionsWait: true });
const doing = (attention: ReturnType<typeof run>) => attention.items.filter((item) => SECTIONS[item.section].tab === "doing");

describe("doing", () => {
  it("ATT-02: puts each item once, under its most urgent reason, in section order", () => {
    const attention = run({
      mine: [pr(1, { decision: "approved" }), pr(2, {}, "failing"), pr(3, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 0.5)] }, "failing")],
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
    const [bots] = run({ mine: [pr(1, { threads: [thread(bot, 1)] })] }).items;
    expect(bots).toMatchObject({ section: "changes", person: { login: "review bot", bot: true, role: "changes" } });
    const [mentioned] = run({ mine: [pr(2)], mentions: [mention(2, [comment(alice, "@me which one?", 0.5)], { kind: "pr" })] }).items;
    expect(mentioned.section).toBe("reply");
    expect(mentioned.person).toMatchObject({ login: "alice" });
    expect(mentioned.person?.role).toBeUndefined();
  });

  it("PRS-01, PRS-09: lists my PRs with failing checks with Fix, and Rerun beside it", () => {
    const [item] = run({ mine: [pr(2, {}, "failing")] }).items;
    expect(item).toMatchObject({ section: "ci", actions: ["fix", "rerun"] });
    expect(item.chips).toContainEqual({ text: "CI failing", tone: "bad" });
  });

  it("PRS-02: lists unresolved threads waiting on me; a thread I answered waits on the reviewer I asked again", () => {
    expect(run({ mine: [pr(3, { threads: [thread(alice, 1)] })] }).items[0]).toMatchObject({ section: "changes", actions: ["address"] });
    const answered = { reviews: [review(alice, "commented", 1.5)], threads: [thread(me, 1)] };
    expect(sections(run({ mine: [pr(3, { ...answered, requested: [alice] })] }).items)).toEqual([[3, "wait_reviewer"]]);
  });

  it("PRS-02: requested changes followed by a new push wait on that reviewer", () => {
    const [item] = run({ mine: [pr(3, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 1.5)] })] }).items;
    expect(item).toMatchObject({ section: "wait_reviewer", person: undefined, waitingOn: [{ login: "alice", team: false }] });
  });
});

describe("ready to merge and behind base", () => {
  it("PRS-03, PRS-04: offers Merge only when CI passed against the current base", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved" })] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"], target: { mergeMethod: "squash" } });
    expect(chips(item)).toEqual(["approved", "CI passed"]);
    // With no checks too, where nothing says none ran.
    expect(chips(run({ mine: [pr(1, { decision: "approved" }, "none")] }).items[0])).toEqual(["approved", "CI passed"]);
  });

  it("PRS-10: an approved PR waiting on CI offers Auto-merge where the repo allows it", () => {
    expect(run({ mine: [pr(1, { decision: "approved", autoMergeAllowed: true }, "pending")] }).items[0]).toMatchObject({ section: "ready", actions: ["automerge"] });
    expect(run({ mine: [pr(1, { decision: "approved" }, "pending")] }).items[0]).toMatchObject({ section: "ready", actions: [] });
  });

  it("PRS-10, WAI-01: with auto-merge on, a PR waiting on CI waits in CI running, which says why rather than a missing request", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", autoMerge: true }, "pending")] }).items;
    expect(item).toMatchObject({ section: "wait_ci", wait: { reason: undefined } });
    expect(chips(item)).toEqual(expect.arrayContaining(["auto-merge on", "CI running"]));
  });

  it("UPS-03, PRS-04: a ready PR behind its base offers Update instead of Merge", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", behindBy: 1 })] }).items;
    expect(item.actions).toEqual(["update"]);
    expect(item.chips).toEqual([
      { text: "approved", tone: "good" },
      { text: "1 behind main", tone: "neutral" },
    ]);
  });

  it("UPS-07: the behind chip stays neutral however far behind; only conflicts are flagged", () => {
    const [item] = run({ mine: [pr(1, { conflicts: true, behindBy: 2307 })] }).items;
    expect(item.chips).toEqual([
      { text: "conflicts", tone: "bad" },
      { text: "2307 behind main", tone: "neutral" },
    ]);
  });

  it("UPS-07: being behind alone never puts a PR in Doing", () => {
    expect(sections(run({ mine: [pr(1, { ...asked, behindBy: 400 })] }).items)).toEqual([[1, "wait_review"]]);
  });

  it("UPS-01: a PR that conflicts with its base needs upstream, with Rebase", () => {
    const [item] = run({ mine: [pr(1, { conflicts: true, behindBy: 139 })] }).items;
    expect(item).toMatchObject({ section: "upstream", actions: ["rebase"] });
    expect(chips(item)).toEqual(["conflicts", "139 behind main"]);
  });

  it("PRS-13: approved and green but blocked by a repo rule, it waits for review without Merge or a person", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", mergeBlocked: true })] }).items;
    expect(item).toMatchObject({ section: "wait_review", actions: [], person: undefined, waitingOn: undefined, wait: { reason: undefined, since: daysAgo(1) } });
    expect(chips(item)).toEqual(["approved", "blocked by repo rules"]);
  });

  it("PRS-13: blocked by a rule never counts as waiting too long, even after I replied", () => {
    const old = { decision: "approved" as const, mergeBlocked: true, ...pushed(30), threads: [thread(me, 20)] };
    const { items } = run({ mine: [pr(1, old)] });
    expect(sections(items)).toEqual([[1, "wait_review"]]);
    expect(items[0].wait?.tooLong).toBeUndefined();
  });

  it("PRS-13: what we already know explains a block, so it doesn't count as a rule", () => {
    const blocked = { decision: "approved" as const, mergeBlocked: true };
    expect(run({ mine: [pr(1, blocked, "pending")] }).items[0]).toMatchObject({ section: "ready" });
    expect(run({ mine: [pr(1, { ...blocked, decision: "undecided", ...asked })] }).items[0].chips.map((c) => c.text)).not.toContain("blocked by repo rules");
  });

  it("PRS-12, PRS-13: where nobody reviews, Merge is offered only when the rules allow it", () => {
    expect(run({ mine: [pr(1)] }).items[0].actions).toEqual(["request_review", "merge"]);
    expect(run({ mine: [pr(1, { mergeBlocked: true })] }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-14: with required checks passing, failing optional ones leave it ready", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", requiredChecks: { required: 2, failing: 0, pending: 0 } }, "failing")] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(chips(item)).toEqual(["approved", "optional checks failing"]);
  });

  it("PRS-14: with required checks passing, optional ones still running don't hold up Merge", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", requiredChecks: { required: 1, failing: 0, pending: 0 } }, "pending")] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(chips(item)).toEqual(["approved", "required checks passed"]);
  });

  it("PRS-14: a failing or running required check counts as before", () => {
    expect(run({ mine: [pr(1, { decision: "approved", requiredChecks: { required: 2, failing: 1, pending: 0 } }, "failing")] }).items[0].section).toBe("ci");
    const running = { decision: "approved" as const, requiredChecks: { required: 2, failing: 0, pending: 1 } };
    expect(run({ mine: [pr(1, running, "pending")] }).items[0]).toMatchObject({ section: "ready", actions: [] });
  });

  it("PRS-14: a required check that hasn't reported yet shows as GitHub blocking while CI runs", () => {
    const [item] = run({ mine: [pr(1, { decision: "approved", mergeBlocked: true, requiredChecks: { required: 1, failing: 0, pending: 0 } }, "pending")] }).items;
    expect(item).toMatchObject({ section: "ready", actions: [] });
    expect(chips(item)).toContain("CI running");
  });

  it("PRS-14: where the repo requires no checks, every check counts", () => {
    expect(run({ mine: [pr(1, { decision: "approved", requiredChecks: { required: 0, failing: 0, pending: 0 } }, "failing")] }).items[0].section).toBe("ci");
    expect(run({ mine: [pr(1, { decision: "approved" }, "failing")] }).items[0].section).toBe("ci");
  });

  it("PRS-04: uses the merge method from config, else the first the repo allows", () => {
    expect(run({ mine: [pr(1, { decision: "approved", mergeMethods: ["merge", "rebase"] })] }).items[0].target.mergeMethod).toBe("merge");
    const configured = run({ mine: [pr(1, { decision: "approved" })] }, AttentionConfig.parse({ mergeMethods: { [REPO]: "rebase" } }));
    expect(configured.items[0].target.mergeMethod).toBe("rebase");
  });
});

describe("stacks", () => {
  const bottom = pr(10, { head: "a" });
  const middle = pr(11, { base: "a", head: "b", draft: true, decision: "approved" });
  const top = pr(12, { base: "b", head: "c", draft: true });

  it("ATT-04: shows a stack as one item led by its bottom PR", () => {
    const attention = run({ mine: [top, bottom, { ...middle, behindBy: 279 }] });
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
    const [item] = run({ mine: [bottom, { ...middle, behindBy: 3 }, top] }).items;
    expect(item).toMatchObject({ section: "upstream", actions: ["rebase"] });
    expect(chips(item)).toContain("stack of 3");
  });

  it("UPS-03: a stacked ready PR behind its base gets Rebase, not Update", () => {
    const [item] = run({ mine: [pr(10, { head: "a", decision: "approved", behindBy: 2 }), middle] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["rebase"] });
  });
});

describe("stacks whoever opened them", () => {
  // Alice's stack asking for my review, and my PR on top of her top one.
  const hers = pr(20, { author: alice, head: "x" });
  const hersTop = pr(21, { author: alice, base: "x", head: "y" });
  const minesOnHers = pr(22, { base: "y", head: "z" }, "failing");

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
    expect(chips(run({ reviews: [hers, pr(21, { author: alice, base: "x" }, "failing")] }).items[0])).toEqual(["CI failing", "stack of 2"]);
  });

  it("ATT-04, MEN-01: a mention on an upper PR of the stack makes the whole stack a reply", () => {
    const mentioned = mention(21, [comment(bob, "@me can you look at this one first?", 0.5)], { kind: "pr" });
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
    const mine = pr(30, { head: "m" }, "failing");
    const theirs = pr(31, { author: alice, base: "m" });
    const [item, ...rest] = run({ mine: [mine], reviews: [theirs] }).items;
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ number: 30, section: "review", actions: ["review", "fix", "rerun"], target: { number: 30 } });
    // A mention on my PR outranks the review.
    const mentioned = mention(30, [comment(bob, "@me ping", 0.5)], { kind: "pr" });
    expect(run({ mine: [mine], reviews: [theirs], mentions: [mentioned] }).items[0]).toMatchObject({ section: "reply", actions: ["reply", "acknowledge", "review"] });
  });

  it("ATT-04, UPS-02: my PR behind the PR of someone else's it builds on says so", () => {
    const [item] = run({ mine: [{ ...minesOnHers, behindBy: 2 }], reviews: [hers, hersTop] }).items;
    expect(item.children.find((child) => child.number === 22)).toMatchObject({ attention: true });
    expect(chips(item.children.find((child) => child.number === 22)!)).toContain("2 behind #21");
  });

  it("ATT-04: a PR from a fork never parents another, whatever its branch is called", () => {
    const fork = pr(40, { author: alice, head: "main-fix", fromFork: true });
    const other = pr(41, { author: bob, base: "main-fix" });
    expect(
      run({ reviews: [fork, other] })
        .items.map((item) => item.number)
        .sort((a, b) => a - b),
    ).toEqual([40, 41]);
  });

  it("REV-01: a stack only asking for my review stays a pull request, even if it closes an issue", () => {
    expect(run({ reviews: [pr(20, { author: alice, ...closes })] }).items[0]).toMatchObject({ kind: "pr", number: 20 });
  });

  it("SES-03, SES-08: a session on any PR in the stack shows on its item", () => {
    const [item] = run({ reviews: [hers, hersTop] }).items;
    // Started from Paseo on the top PR, outside Attention Span.
    const linked = linkedSessions([], [{ id: "a", status: "running", workspaceId: "w" }], [{ id: "w", workspaceKind: "worktree", githubRuntime: { pullRequest: { url: hersTop.url } } }]);
    expect(itemSessions(linked, item).map((agent) => agent.id)).toEqual(["a"]);
  });
});

describe("review asked for again", () => {
  const mine = (state: Review["state"], days: number, oid = "reviewed") => review(me, state, days, oid);
  // Asked for my review again, after these reviews.
  const again = (number: number, reviews: Review[], fields: Partial<Change> = {}) => pr(number, { author: alice, reviews, askedAgain: {}, ...fields });

  it("REV-02: a request after my review is marked review again, with when and on which commit I reviewed it", () => {
    const [item] = run({ reviews: [again(1, [mine("changes_requested", 2)])] }).items;
    expect(item).toMatchObject({ section: "review", actions: ["review"] });
    expect(chips(item)).toEqual(["review again"]);
    expect(item.target.stack).toEqual([{ number: 1, head: "branch-1", base: "main", review: true, reviewed: { at: daysAgo(2), oid: "reviewed" } }]);
  });

  it("REV-02: any review of mine counts, a comment or a dismissed one too", () => {
    for (const state of ["commented", "approved", "dismissed"] as const) {
      expect(chips(run({ reviews: [again(1, [mine(state, 1)])] }).items[0])).toEqual(["review again"]);
    }
  });

  it("REV-01, REV-02: a first request, or one where only others reviewed, is a plain review", () => {
    for (const first of [pr(1, { author: alice }), pr(1, { author: alice, reviews: [review(bob, "approved", 1, "x")] })]) {
      const [item] = run({ reviews: [first] }).items;
      expect(chips(item)).toEqual([]);
      expect(item.target.stack?.[0].reviewed).toBeUndefined();
    }
  });

  it("REV-02: a review GitHub kept no commit for still counts, without one", () => {
    const [item] = run({ reviews: [again(1, [review(me, "commented", 1)])] }).items;
    expect(item.target.stack?.[0].reviewed).toEqual({ at: daysAgo(1) });
  });

  it("REV-02, ATT-04: in a stack, only the PRs I reviewed before carry it; the stack is marked once", () => {
    const hers = again(20, [mine("commented", 3, "old20")], { head: "x" });
    const hersTop = pr(21, { author: alice, base: "x", head: "y" });
    const [item] = run({ reviews: [hers, hersTop] }).items;
    expect(chips(item)).toEqual(["review again", "stack of 2"]);
    expect(item.target.stack?.map((p) => [p.number, p.reviewed?.oid])).toEqual([
      [20, "old20"],
      [21, undefined],
    ]);
  });

  it("REV-02: my own PRs aren't reviews, whoever reviewed them", () => {
    const [item] = run({ mine: [pr(1, { reviews: [mine("commented", 1)], ...asked })] }).items;
    expect(chips(item)).not.toContain("review again");
    expect(item.target.stack?.[0].reviewed).toBeUndefined();
  });
});

describe("drafts", () => {
  it("PRS-05: lists my drafts after everything that isn't a draft", () => {
    expect(run({ mine: [pr(1, { draft: true }), pr(2, {}, "failing")] }).items.map((item) => item.section)).toEqual(["ci", "drafts"]);
  });

  it("PRS-06: other people's drafts show only where they ask something of me", () => {
    const draft = pr(90, { author: alice, draft: true });
    expect(sections(run({ reviews: [draft] }).items)).toEqual([[90, "review"]]);
    const busy = issue(90, [comment(alice, "wip, pushing more tonight", 1)], { title: "Draft", kind: "pr" });
    expect(run({ involved: [busy] }).items).toEqual([]);
  });

  it("PRS-11: a healthy draft offers Ready for review; a failing one, Fix and Rerun", () => {
    expect(run({ mine: [pr(1, { draft: true })] }).items[0].actions).toEqual(["ready"]);
    expect(run({ mine: [pr(1, { draft: true }, "pending")] }).items[0].actions).toEqual(["ready"]);
    expect(run({ mine: [pr(1, { draft: true }, "failing")] }).items[0].actions).toEqual(["fix", "rerun"]);
    expect(run({ mine: [pr(1, { draft: true, conflicts: true })] }).items[0].actions).toEqual(["rebase"]);
  });

  it("PRS-07: a draft untouched for 30 days offers Refresh and Close", () => {
    const [item] = run({ mine: [pr(1, { draft: true, updatedAt: daysAgo(60), conflicts: true })] }).items;
    expect(item).toMatchObject({ draft: true, actions: ["refresh", "close"] });
    expect(chips(item)).toContain("untouched 2 months");
  });

  it("PRS-08: leaves out my PRs assigned to someone else", () => {
    const handedOver = pr(1, { draft: true, assignees: [alice] });
    const shared = pr(2, { draft: true, assignees: [alice, me] });
    expect(run({ mine: [handedOver, shared] }).items.map((item) => item.number)).toEqual([2]);
  });
});

describe("issues", () => {
  it("ATT-03: a mention on the issue makes it a reply, without the waiting PR's duration chip", () => {
    const attention = run({ mine: [pr(1, closes)], mentions: [mention(50, [comment(bob, "@me weekends too?", 0.5)])] });
    expect(attention.items[0]).toMatchObject({ kind: "issue", number: 50, section: "reply", person: { login: "bob" } });
    expect(chips(attention.items[0])).toEqual(["PR #1"]);
  });

  it("ATT-03: groups PRs under the issue they close, led by the issue", () => {
    const attention = run({ mine: [pr(1, closes, "failing"), pr(2, { ...closes, decision: "approved" })], assigned: [pickable(50, {})] });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ kind: "issue", number: 50, section: "ci", actions: ["fix", "rerun"], target: { number: 1 } });
    expect(attention.items[0].children.map((child) => child.number)).toEqual([1, 2]);
    expect(attention.assigned).toEqual([]); // already in progress
  });

  describe("a stack GitHub links to no issue", () => {
    const issues = { [key(50)]: issue50 };
    const bottom = (closing: string[] = []) => pr(10, { head: "a", closing });
    const top = (closing: string[] = []) => pr(11, { base: "a", closing });

    it("ATT-03: groups it under the issue its top PR closes", () => {
      const [item, ...rest] = run({ mine: [bottom(), top([key(50)])], assigned: [pickable(50, {})], issues }).items;
      expect(rest).toEqual([]);
      expect(item).toMatchObject({ kind: "issue", number: 50, title: "Issue 50", target: { number: 10 } });
      expect(item.children.map((child) => child.number)).toEqual([10, 11]);
    });

    it("ATT-03: leaves it alone when its descriptions close nothing, though an open issue is known", () => {
      expect(run({ mine: [bottom(), top()], issues }).items[0]).toMatchObject({ kind: "pr", number: 10 });
    });

    it("ATT-03: leaves it alone when what it closes isn't an open issue", () => {
      expect(run({ mine: [bottom([key(50)]), top()] }).items[0]).toMatchObject({ kind: "pr", number: 10 });
    });

    it("ATT-03: puts PRs that each close the issue under one item, and one that doesn't beside them", () => {
      const attention = run({ mine: [pr(1, { closing: [key(50)] }), pr(2, { closing: [key(50)] }), pr(3)], issues });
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
      mine: [pr(1, asked), pr(2, asked, "pending")],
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
    const replied = run({ mine: [pr(1, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 2)] })] }).items[0];
    expect(replied).toMatchObject({ section: "wait_reviewer", wait: { reason: "re-review" } });
    const unseen = run({ mine: [pr(3, { requested: [null] })] }).items[0];
    expect(unseen.wait?.reason).toBe("review");
  });

  it("WAI-03: a requested bot is fetched and marked, so there's no list to send it", () => {
    const [item] = run({ mine: [pr(1, { requested: [copilot] })] }).items;
    expect(item.waitingOn).toEqual([{ login: "copilot", avatarUrl: "https://avatars/c", team: false, bot: true, since: daysAgo(1) }]);
  });

  it("WAI-02: a PR waits on everyone I asked, while CI runs too, and after my reply on whoever asked for changes", () => {
    const [item] = run({ mine: [pr(1, { requested: [bob, alice] }, "pending")] }).items;
    expect(item.section).toBe("wait_ci");
    expect(item.waitingOn?.map((who) => who.login)).toEqual(["bob", "alice"]);
    const changes = { decision: "changes_requested" as const, reviews: [review(alice, "changes_requested", 2)], ...asked };
    const replied = run({ mine: [pr(2, changes)] }).items[0];
    expect(replied.section).toBe("wait_reviewer");
    expect(replied.waitingOn?.map((who) => who.login)).toEqual(["alice", "bob"]);
    const ci = run({ mine: [pr(3, changes, "pending")] }).items[0];
    expect(ci.section).toBe("wait_ci");
    expect(ci.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
  });

  it("PRS-15: an approved PR stays ready to merge, showing whom I asked that hasn't reviewed yet", () => {
    const approvals = [review(alice, "approved", 1)];
    const [item] = run({ mine: [pr(1, { decision: "approved", reviews: approvals, ...asked })] }).items;
    expect(item).toMatchObject({ section: "ready", actions: ["merge"], wait: { reason: "review", since: daysAgo(1) } });
    expect(item.waitingOn).toEqual([{ login: "bob", avatarUrl: bob.avatarUrl, team: false, since: daysAgo(1) }]);
    const [nobody] = run({ mine: [pr(2, { decision: "approved", reviews: approvals })] }).items;
    expect(nobody.waitingOn).toBeUndefined();
  });

  it("PRS-15: any of my PRs in Doing shows whom I asked, people and teams but not bots, approved or not", () => {
    const [item] = run({ mine: [pr(1, { requested: [alice, copilot, team] }, "failing")] }).items;
    expect(item.section).toBe("ci");
    expect(item.waitingOn?.map((who) => [who.login, who.team])).toEqual([
      ["alice", false],
      ["acme/frontend", true],
    ]);
  });

  it("PRS-15, PRS-13: a PR the repo's rules block still waits on nobody, so it's under no reviewer in Waiting", () => {
    const attention = run({ mine: [pr(1, { decision: "approved", mergeBlocked: true, ...asked })] });
    const [item] = attention.items;
    expect(item.section).toBe("wait_review");
    expect(item.waitingOn).toBeUndefined();
  });

  it("PRS-15: whom my PR waits on survives grouping: under a stack I'm asked to review, and under an issue someone tagged me on", () => {
    const approved = { decision: "approved" as const, ...asked, ...pushed(5) };
    const stacked = run({ reviews: [pr(1, { author: alice, head: "a-1" })], mine: [pr(2, { ...approved, base: "a-1", head: "a-2" })] }).items;
    expect(stacked).toHaveLength(1);
    expect(stacked[0]).toMatchObject({ section: "review", wait: { reason: "review", tooLong: true } });
    expect(stacked[0].waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    const [led] = run({ mine: [pr(3, { ...approved, ...closes })], mentions: [mention(50, [comment(alice, "@me which shops?", 0.5)])] }).items;
    expect(led).toMatchObject({ kind: "issue", section: "reply", wait: { reason: "review", since: daysAgo(5) } });
    expect(led.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    // I owe the reply first, so nudging bob isn't fair yet [ATT-11].
    expect(led.wait?.tooLong).toBeUndefined();
  });

  it("PRS-15, PRS-13: a PR the repo's rules block waits on nobody, even when a mention brings it to Doing", () => {
    const blocked = { decision: "approved" as const, mergeBlocked: true, ...asked };
    const [item] = run({ mine: [pr(1, blocked)], mentions: [mention(1, [comment(alice, "@me ok?", 0.5)], { kind: "pr" })] }).items;
    expect(item.section).toBe("reply");
    expect([item.waitingOn, item.wait]).toEqual([undefined, undefined]);
  });

  it("PRS-15, ATT-04: on a stack, only the bottom PR's requests show", () => {
    const top = pr(2, { base: "branch-1", head: "branch-2", ...asked });
    const { items } = run({ mine: [pr(1, { decision: "approved" }), top] });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ number: 1, section: "ready" });
    expect(item.waitingOn).toBeUndefined();
  });

  it("WAI-02: a question waits on who my comments tag since the last answer, outside quotes, from their first tag", () => {
    const thread = issue(70, [
      comment(me, "", 5, { tags: [tagged("carol")] }),
      comment(alice, "", 4),
      comment(me, "> @alice said so\n\n@bob @acme/frontend which shops?", 3, { tags: [tagged("bob"), { ...personAt("acme/frontend"), kind: "team" }] }),
      comment(bot, "labelled", 2.5),
      comment(me, "", 2, { asks: true, tags: [tagged("Bob"), tagged("me"), tagged("dave")] }),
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
    const stated = issue(70, [comment(me, "@bob deployed to staging", 1, { tags: [tagged("bob")] })]);
    expect(run({ involved: [stated] }).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "tagged", since: daysAgo(1) } });
    expect(run({ involved: [stated] }, onlyQuestions).items).toEqual([]);
    expect(run({ involved: [issue(72, [comment(me, "deployed to staging", 1)])] }).items).toEqual([]);
    const both = issue(71, [comment(me, "@bob which shops?", 2, { tags: [tagged("bob")] }), comment(me, "found the logs", 1)]);
    expect(run({ involved: [both] }, onlyQuestions).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "question" } });
  });

  it("WAI-01, WAI-02: an issue I opened waits on whom its opening tags, until someone comments", () => {
    const opened = (messages: Message[], body: string) => issue(70, messages, { title: "Mine", opening: { author: me, createdAt: daysAgo(2), asks: body.includes("?"), tags: [tagged("bob")] } }, me);
    const byTag = opened([], "@bob please take a look");
    expect(run({ involved: [byTag] }).items[0]).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob", since: daysAgo(2) }], wait: { reason: "tagged", since: daysAgo(2) } });
    expect(run({ involved: [byTag] }, onlyQuestions).items).toEqual([]);
    expect(run({ involved: [opened([], "@bob can you take a look?")] }, onlyQuestions).items[0]).toMatchObject({ wait: { reason: "question" } });
    // My comment after it keeps my words going; someone else's ends them.
    expect(run({ involved: [opened([comment(me, "logs attached", 1)], "@bob please take a look")] }).items[0]).toMatchObject({ waitingOn: [{ login: "bob" }] });
    expect(run({ involved: [opened([comment(bob, "on it", 1, { reacted: true })], "@bob please take a look")] }).items).toEqual([]);
    // When older comments weren't fetched, the opening isn't next to my last words.
    expect(run({ involved: [{ ...opened([comment(me, "logs attached", 1)], "@bob please take a look"), complete: false }] }).items).toEqual([]);
  });

  it("WAI-02: a question that tags nobody waits on nobody", () => {
    const [item] = run({ involved: [issue(70, [comment(me, "@bob which shops?", 1)])] }).items;
    expect(item).toMatchObject({ section: "wait_answer", waitingOn: undefined });
  });

  it("ATT-11: after 3 days work waits too long, and stays in Waiting, under whoever it waits on", () => {
    const attention = run({ mine: [pr(1, { ...asked, ...pushed(4) })], involved: [issue(71, [comment(me, "any news?", 5)])] });
    expect(sections(attention.items)).toEqual([
      [1, "wait_review"],
      [71, "wait_answer"],
    ]);
    expect(attention.items.map((item) => item.wait)).toEqual([
      { reason: "review", since: daysAgo(4), tooLong: true },
      { reason: "question", since: daysAgo(5), tooLong: true },
    ]);
    expect(attention.items[0].waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    const fresh = run({ mine: [pr(2, { ...asked, ...pushed(2) })] }).items[0];
    expect(fresh.wait).toEqual({ reason: "review", since: daysAgo(2) });
  });

  it("ATT-08, ATT-11: a nudge on my PR is my latest activity, which brings back a dismissal, but its wait still counts from my push", () => {
    const nudged = { ...asked, ...pushed(4), comments: [comment(me, "@bob any update?", 1)] };
    const [item] = run({ mine: [pr(1, nudged)] }).items;
    expect(item).toMatchObject({ section: "wait_review", mineAt: daysAgo(1), wait: { since: daysAgo(4), tooLong: true } });
    const [quiet] = run({ mine: [pr(1, { ...asked, ...pushed(4) })] }).items;
    expect(quiet.mineAt).toBe(daysAgo(4));
    const [thread] = run({ involved: [issue(70, [comment(me, "@bob which shops?", 2)])] }).items;
    expect(thread.mineAt).toBe(daysAgo(2));
  });

  it("ATT-11, PRS-15: my PR in Doing waits too long on whom I asked only when nudging them is fair", () => {
    const old = { ...asked, ...pushed(5) };
    const approved = run({ mine: [pr(1, { ...old, decision: "approved" })] }).items[0];
    expect(approved).toMatchObject({ section: "ready", wait: { reason: "review", since: daysAgo(5), tooLong: true } });
    const unfair = run({
      mine: [pr(2, old, "failing"), pr(3, { ...old, conflicts: true }), pr(4, { ...old, decision: "approved" }, "pending"), pr(5, old, "pending"), pr(6, old)],
      mentions: [mention(6, [comment(alice, "@me which one?", 0.5)], { kind: "pr" })],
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
    const [item] = run({ involved: [issue(70, [comment(me, "which shops?", 2), comment(alice, "Only **the Danish** one", 0.5)], { title: "Mine" }, me)] }).items;
    expect(item).toMatchObject({ section: "answered", actions: ["reply", "acknowledge"], person: { login: "alice", snippet: "Only the Danish one", since: daysAgo(0.5) }, chips: [] });
    expect(item.person?.comments?.map((c) => c.body)).toEqual(["Only **the Danish** one"]);
    expect(item.othersActivityAt).toBe(daysAgo(0.5));
  });

  it("ATT-16, MEN-02, WAI-01: replying with a question makes it wait again, an untagged statement doesn't; a 👍 on the answer clears it", () => {
    const replied = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, which version?", 0.5)]);
    expect(sections(run({ involved: [replied] }).items)).toEqual([[70, "wait_answer"]]);
    const stated = issue(72, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, looking", 0.5)]);
    expect(run({ involved: [stated] }).items).toEqual([]);
    const reacted = issue(71, [comment(me, "which shops?", 2), comment(alice, "Danish", 1, { reacted: true })]);
    expect(run({ involved: [reacted] }).items).toEqual([]);
  });

  it("ATT-16, MEN-05: a bot commenting after my question doesn't answer it", () => {
    expect(sections(run({ involved: [issue(70, [comment(me, "?", 1), comment(bot, "labelled", 0.5)])] }).items)).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-17: replies on someone else's thread that don't tag me are left out, unless I allow it", () => {
    const thread = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 0.5)]);
    expect(run({ involved: [thread] }).items).toEqual([]);
    expect(run({ involved: [thread] }, follow).items[0]).toMatchObject({ section: "answered", person: { login: "alice" } });
  });

  it("ATT-16, ATT-17: even when allowed, only comments from the last mentionDays count", () => {
    expect(run({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "+1", 40)])] }, follow).items).toEqual([]);
    const [item] = run({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "fixed in 2.4?", 2)])] }, follow).items;
    expect(item).toMatchObject({ section: "answered", person: { login: "bob" } });
    expect(item.person?.comments?.map((c) => c.author)).toEqual(["bob"]);
  });

  it("ATT-16: on my own issue, any recent comment is an update, even if I never commented", () => {
    const mine = issue(70, [comment(alice, "can't reproduce", 1)], { title: "Mine" }, me);
    expect(run({ involved: [mine] }).items[0]).toMatchObject({ section: "answered", person: { login: "alice" } });
    expect(run({ involved: [{ ...mine, comments: [comment(alice, "old", 60)] }] }).items).toEqual([]);
  });

  it("ATT-16: a conversation comment on my PR leads it, with Reply and 👍", () => {
    const thread = issue(1, [comment(bob, "could you split this?", 0.2)], { title: "PR 1", kind: "pr" }, me);
    const [item] = run({ mine: [pr(1, asked)], involved: [thread] }).items;
    expect(item).toMatchObject({ section: "answered", actions: ["reply", "acknowledge"], person: { login: "bob" } });
  });

  it("PRS-08: a PR I handed over stays out, even with comments after mine", () => {
    const thread = issue(1, [comment(bob, "?", 0.2)], { title: "PR 1", kind: "pr" }, me);
    expect(run({ mine: [pr(1, { assignees: [bob] })], involved: [thread] }).items).toEqual([]);
  });

  it("ATT-11: a question on my own issue stays however old; on someone else's, only while fresh", () => {
    const [item] = run({ involved: [issue(70, [comment(me, "still needed?", 45)], { title: "Mine" }, me)] }).items;
    expect(item).toMatchObject({ section: "wait_answer" });
    expect(item.wait).toEqual({ reason: "question", since: daysAgo(45), tooLong: true });
    expect(run({ involved: [issue(71, [comment(me, "still needed?", 45)])] }).items).toEqual([]);
  });

  it("ATT-16: once my comment is out of the last ones on someone else's thread, the conversation has moved on", () => {
    expect(run({ involved: [issue(70, [comment(alice, "", 3), comment(bob, "", 2)])] }).items).toEqual([]);
  });

  it("ATT-16: a thread both searches found is listed once", () => {
    const mine = issue(70, [comment(me, "still needed?", 5)], { title: "Mine" }, me);
    expect(sections(run({ involved: [mine, mine] }).items)).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-03, ATT-16: an answer on an issue my PR closes leads its item", () => {
    const attention = run({
      mine: [pr(1, { ...closes, ...asked })],
      involved: [issue(50, [comment(me, "which shops?", 2), comment(alice, "Danish", 1)], { title: "Issue 50" }, me)],
    });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ kind: "issue", section: "answered", person: { login: "alice" }, actions: ["reply", "acknowledge"] });
  });
});

describe("needs a reviewer", () => {
  it("PRS-12: a PR nobody was asked to review is mine, with Merge once CI passed on the current base", () => {
    const [item] = run({ mine: [pr(1)] }).items;
    expect(item).toMatchObject({ section: "needs_reviewer", actions: ["request_review", "merge"], person: undefined });
    expect(run({ mine: [pr(1, { behindBy: 2 })] }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-12: stays mine while CI runs, and never waits too long", () => {
    expect(run({ mine: [pr(1, {}, "pending")] }).items[0]).toMatchObject({ section: "needs_reviewer", actions: ["request_review"] });
    expect(chips(run({ mine: [pr(1, {}, "pending")] }).items[0])).toContain("CI running");
    expect(sections(run({ mine: [pr(1, pushed(9))] }).items)).toEqual([[1, "needs_reviewer"]]);
  });

  it("WAI-01, PRS-12: a request to a team waits for review, showing the team", () => {
    const [item] = run({ mine: [pr(1, { requested: [team] })] }).items;
    expect(item).toMatchObject({ section: "wait_review", waitingOn: [{ login: "acme/frontend", avatarUrl: "https://avatars/t", team: true }] });
  });

  it("PRS-12: a request I can't see the reviewer of still counts", () => {
    expect(run({ mine: [pr(1, { requested: [null] })] }).items[0].section).toBe("wait_review");
  });

  it("PRS-12: a review that only commented, by a person or a bot, with nobody asked again, is mine to re-request", () => {
    for (const author of [alice, bot]) {
      const reviews = [review(author, "commented", 1)];
      expect(run({ mine: [pr(1, { reviews, mergeBlocked: true })] }).items[0]).toMatchObject({ section: "needs_reviewer", actions: ["request_review"] });
      expect(run({ mine: [pr(1, { reviews })] }).items[0].actions).toEqual(["request_review", "merge"]);
    }
  });

  it("PRS-12: a bot's approval is an approval, when the repo counts it", () => {
    expect(run({ mine: [pr(1, { reviews: [review(bot, "approved", 1)], decision: "approved" })] }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
  });

  it("PRS-12: my own review doesn't count as asking", () => {
    expect(run({ mine: [pr(1, { reviews: [review(me, "commented", 1)] })] }).items[0].section).toBe("needs_reviewer");
  });

  it("ATT-04, PRS-12: the bottom PR decides; a PR above it nobody was asked on says so", () => {
    const top = pr(11, { base: "branch-10" });
    const [item] = run({ mine: [pr(10, asked), top] }).items;
    expect(item.section).toBe("wait_review");
    expect(chips(item.children[0])).toContain("no reviewer");
  });

  it("PRS-12: offers who reviewed or was asked on my PRs in the repo, latest first, without me or bots", () => {
    const reviews = [review(alice, "approved", 3), review(me, "commented", 1), review(bot, "commented", 1)];
    const attention = run({ mine: [pr(1, { reviews }), pr(2, { reviews: [review(bob, "commented", 1)], requested: [alice] })] });
    expect(attention.reviewers?.[REPO]?.map((reviewer) => reviewer.login)).toEqual(["bob", "alice"]);
  });
});

describe("asking to close an issue", () => {
  const merged = (number: number, days: number, fields: Partial<MergedChange> = {}) => mergedChangeModel(key(number), daysAgo(days), { title: `Step ${number}`, url: `u${number}`, ...fields });
  const referenced = (number: number, open: boolean, openChange = false) => ({
    [key(number)]: { key: key(number), repo: REPO, number, title: `Issue ${number}`, url: `u${number}`, open, openChange },
  });

  it("ATT-24, ATT-03: asks about an open issue my merged PRs worked on, whether GitHub links it or a description closes it", () => {
    const asks = classifyCloseAsks({ merged: [merged(62, 1, { closing: [key(60)] }), merged(61, 3, { linked: [key(60)] })], referenced: referenced(60, true) });
    expect(asks.map((ask) => [ask.number, ask.prs.map((pr) => pr.number), ask.mergedAt])).toEqual([[60, [61, 62], daysAgo(1)]]);
  });

  it("ATT-24, ATT-22: the PRs under an issue asked about keep their branch, so a session on one finds its row once it's closed", () => {
    const [ask] = classifyCloseAsks({ merged: [merged(61, 1, { closing: [key(60)], head: "export-csv", mergedBy: personAt("dave") })], referenced: referenced(60, true) });
    const closed = { ...item(`${REPO}#60`, "done", { kind: "issue", closedAt: daysAgo(0), children: ask.prs }) };
    expect(closedBranches({ history: [closed] }).get(`${REPO}\0export-csv`)).toBe(`${REPO}#61`);
    expect(ask.prs[0].mergedBy).toBe("dave");
  });

  it("ATT-24: doesn't ask while anyone's PR is open for it, once it's closed, or about an issue no PR closes", () => {
    const asks = classifyCloseAsks({
      closed: [closedIssueModel(key(57), daysAgo(1), { title: "Done" })],
      merged: [merged(63, 1, { closing: [key(59)] }), merged(64, 1, { closing: [key(58)] }), merged(65, 1, { closing: [key(57)] }), merged(66, 1)],
      referenced: { ...referenced(59, true, true), ...referenced(58, false), ...referenced(56, true), ...referenced(55, true) },
    });
    expect(asks).toEqual([]);
  });
});

describe("history", () => {
  const merged = (number: number, title: string, days: number, fields: Partial<MergedChange> = {}) => mergedChangeModel(key(number), daysAgo(days), { title, url: "u", ...fields });
  const closed = (number: number, title: string, days: number, fields = {}) => closedIssueModel(key(number), daysAgo(days), { title, url: "u", ...fields });

  it("HIS-01: lists closed issues with the PRs that closed them, and lone merged PRs", () => {
    const items = classifyHistory({ closed: [closed(60, "Backups", 1)], merged: [merged(61, "Verify backups", 1, { linked: [key(60)] }), merged(62, "Fix VAT", 2)] });
    expect(items.map((item) => [item.number, item.section, item.closedAt, item.children.map((c) => c.number)])).toEqual([
      [60, "done", daysAgo(1), [61]],
      [62, "done", daysAgo(2), []],
    ]);
  });

  it("HIS-01, ATT-03: puts a merged PR under the closed issue its description closes, not one it only mentions", () => {
    const items = classifyHistory({
      closed: [closed(60, "Backups", 1)],
      merged: [merged(61, "Step", 1, { closing: [key(60)] }), merged(62, "Step", 1, { closing: [key(60)] }), merged(63, "Step", 1)],
    });
    expect(items.map((item) => [item.number, item.children.map((c) => c.number)])).toEqual([
      [60, [61, 62]],
      [63, []],
    ]);
  });

  it("HIS-05: says who merged my PR when it wasn't me", () => {
    const by = (number: number, login: string | null) => merged(number, "Step", 1, { mergedBy: login ? personAt(login) : null });
    const items = classifyHistory({ merged: [by(70, "dave"), by(71, "ME"), by(72, null)] });
    expect(items.map((item) => [item.number, item.mergedBy])).toEqual([
      [70, "dave"],
      [71, undefined],
      [72, undefined],
    ]);
    // Under the issue it closed too.
    const [issue] = classifyHistory({ closed: [closed(60, "Backups", 1)], merged: [{ ...by(61, "dave"), linked: [key(60)] }] });
    expect(issue.children.map((child) => [child.number, child.mergedBy])).toEqual([[61, "dave"]]);
  });

  it("ATT-22: merged PRs carry their branch, alone or under their issue, so a session left on it finds its row", () => {
    const items = classifyHistory({
      closed: [closed(60, "Backups", 1)],
      merged: [merged(61, "Verify", 3, { head: "verify-backups", linked: [key(60)] }), merged(62, "Fix VAT", 2, { head: "fix-vat" })],
    });
    const branches = closedBranches({ history: items });
    expect(branches.get(`${REPO}\0verify-backups`)).toBe(`${REPO}#61`);
    expect(branches.get(`${REPO}\0fix-vat`)).toBe(`${REPO}#62`);
  });

  const reviewed = (number: number, title: string, labels: string[] = []) => ({ key: key(number), repo: REPO, number, title, url: "u", mergedAt: daysAgo(3), mergedBy: null, author: alice, labels });

  it("HIS-02, ATT-19: lists PRs I reviewed apart from my own work, with their author", () => {
    const [item] = classifyHistory({ reviewed: [reviewed(63, "Onboarding")] });
    expect(item).toMatchObject({ section: "reviewed", person: { login: "alice", role: "author" } });
  });

  it("HIS-04: tells each finished item's kind from its type, labels or title, on a chip", () => {
    const items = classifyHistory({
      closed: [
        closed(60, "Backups", 1, { type: "Bug", labels: ["enhancement"] }),
        closed(64, "Notes", 5),
        closed(66, "Planner", 5, { type: "Epic" }),
        closed(67, "fix: renderer", 5, { type: "Spike", labels: ["bug"] }),
      ],
      merged: [merged(61, "chore: tidy", 2), merged(62, "Speed up", 3, { labels: ["kind/feature"] }), merged(63, "Tidy", 4), merged(68, "refactor: one pipeline", 4)],
      reviewed: [reviewed(65, "Onboarding", ["bug"])],
    });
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
    const items = classifyHistory({ closed: [closed(60, "Dark mode", 1, { notPlanned: true })], merged: [merged(61, "Spike dark mode", 2, { linked: [key(60)] })] });
    expect(items.map((item) => [item.number, item.notPlanned, item.children.length])).toEqual([
      [60, true, 0],
      [61, undefined, 0],
    ]);
  });
});

describe("mentions", () => {
  it("MEN-01: lists a thread where a person mentioned me and is waiting", () => {
    const [item] = run({ mentions: [mention(80, [comment(alice, "hey @me can you check the login flow?", 3)])] }).items;
    expect(item).toMatchObject({ section: "reply", actions: ["reply", "acknowledge"], person: { login: "alice", avatarUrl: alice.avatarUrl, bot: false } });
    expect(item.person?.snippet).toContain("@me can you check");
  });

  it("MEN-02: replying, reacting or submitting a review clears a mention", () => {
    const replied = mention(80, [comment(alice, "@me ?", 3), comment(me, "done", 2)]);
    const reacted = mention(81, [comment(alice, "@me ?", 3, { reacted: true })]);
    const reviewed = mention(82, [comment(alice, "@me anything harmful here?", 3)], { kind: "pr", reviews: [{ by: me, at: daysAgo(1) }] });
    expect(run({ mentions: [replied, reacted, reviewed] }).items).toEqual([]);
  });

  it("MEN-02: a review before the mention doesn't clear it", () => {
    const earlier = mention(83, [comment(alice, "@me one more thing", 1)], { kind: "pr", reviews: [{ by: me, at: daysAgo(3) }] });
    expect(run({ mentions: [earlier] }).items).toHaveLength(1);
  });

  it("MEN-05, MEN-06: a bot counts only when it opened an unresolved thread, marked as a bot", () => {
    const opened = mention(84, [comment(bot, "@me deploy finished", 1)], {
      kind: "pr",
      threads: [{ resolved: false, openedBy: bot, messages: [comment(bot, "@me this leaks a token", 1)] }],
    });
    const [item] = run({ mentions: [opened] }).items;
    expect(item).toMatchObject({ number: 84, person: { bot: true, login: "reviewbot" } });
    expect(item.person?.snippet).toContain("leaks a token");
  });

  it("MEN-01: a mention on my own PR makes it a reply", () => {
    const attention = run({ mine: [pr(1, {}, "failing")], mentions: [mention(1, [comment(alice, "@me why?", 1)], { kind: "pr" })] });
    expect(attention.items).toHaveLength(1);
    expect(attention.items[0]).toMatchObject({ section: "reply", actions: ["reply", "acknowledge"] });
  });

  it("MEN-07: offers 👍 for every waiting comment, including a description that mentions me", () => {
    const node = mention(85, [comment(alice, "@me first", 2), comment(bob, "@me and this", 1)], { opening: messageModel(bob, "@me see below", daysAgo(3), { id: "I_85" }) });
    const [item] = run({ mentions: [node] }).items;
    expect(item.actions).toEqual(["reply", "acknowledge"]);
    expect(item.person?.comments?.map((c) => [c.id, c.author])).toEqual([
      ["I_85", "bob"],
      [node.comments[0].id, "alice"],
      [node.comments[1].id, "bob"],
    ]);
  });

  it("MEN-02, MEN-07: a 👍 on the description clears it like one on a comment", () => {
    const node = mention(86, [], { opening: messageModel(alice, "@me please look", daysAgo(5), { id: "I_86", reacted: true }) });
    expect(run({ mentions: [node] }).items).toEqual([]);
  });

  it("MEN-07: without comment ids there is nothing to react to, so only Reply", () => {
    const [item] = run({ mentions: [mention(87, [comment(alice, "@me ?", 1, { id: undefined })])] }).items;
    expect(item.actions).toEqual(["reply"]);
  });
});

describe("next up", () => {
  const nextUp = AttentionConfig.parse({ nextUp: { priority: { field: "Priority" }, effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] }, scope: { field: "Scope" } } });
  const priorities = ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"];
  const options = { Priority: priorities };

  it("NXT-01, NXT-02: orders unclaimed issues by priority, then effort, then age", () => {
    const attention = run(
      {
        unclaimed: [
          pickable(1, { Priority: "🏝 P3 Low", Effort: "🦑 Large (1-2w)" }, created(50), options),
          pickable(2, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, created(5), options),
          pickable(3, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, created(20), options),
          pickable(4, { Priority: "🏔 P1 High", Effort: "🦑 Large (1-2w)" }, {}, options),
          pickable(5, {}),
        ],
      },
      nextUp,
    );
    expect(attention.unclaimed.map((issue) => issue.number)).toEqual([4, 3, 2, 1, 5]);
    expect(attention.unclaimed[0]).toMatchObject({ work: { name: "bug", kind: "bug" }, priority: "🏔 P1 High", effort: "🦑 Large (1-2w)", defaultBranch: "main" });
  });

  it("NXT-15: tells each issue's kind as History does: its type, else its labels, else its title, and a type it doesn't know by name", () => {
    const labelled = (number: number, type: string | undefined, title: string, ...labels: string[]) => pickable(number, {}, { type, title, labels });
    const attention = run(
      {
        unclaimed: [
          labelled(1, undefined, "Calendar drops events", "bug"),
          labelled(2, "Epic", "Planner"),
          labelled(3, undefined, "Old tables", "tech debt"),
          labelled(4, "Spike", "fix: faster PDFs", "bug"),
          labelled(5, undefined, "Devcontainers"),
        ],
      },
      nextUp,
    );
    const work = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.work]));
    expect(work).toEqual({ 1: { name: "bug", kind: "bug" }, 2: { name: "epic", kind: "epic" }, 3: { name: "debt", kind: "debt" }, 4: { name: "spike" }, 5: undefined });
  });

  it("NXT-10: says which open PRs already close an issue, and where its priority ranks", () => {
    const opened = { openChanges: [{ number: 9, url: `https://github.com/${REPO}/pull/9`, author: alice }] };
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }, opened, options), pickable(2, {})] }, nextUp);
    expect(attention.unclaimed[0]).toMatchObject({ priorityRank: 1, openPrs: [{ number: 9, author: "alice" }] });
    expect(attention.unclaimed[1]).toMatchObject({ priorityRank: undefined, openPrs: [] });
  });

  it("NXT-10: tints priority with its org's colors, and leaves the card to rank it where the org colored none", () => {
    const colors = { "🏔 P1 High": "ORANGE" as const, "🏝 P3 Low": "GRAY" as const };
    const priority = (number: number, value: string, colored: boolean) => pickable(number, {}, { fields: [{ name: "Priority", value, options: priorities, ...(colored ? { colors } : {}) }] });
    const shown = (colored: boolean) => run({ unclaimed: [priority(1, "🏔 P1 High", colored), priority(2, "🏝 P3 Low", colored)] }, nextUp).unclaimed.map((issue) => issue.priorityColor);
    expect(shown(true)).toEqual(["ORANGE", "GRAY"]);
    expect(shown(false)).toEqual([undefined, undefined]);
  });

  it("NXT-02: ranks each issue's priority by its own org's order, as two orgs may order the same field differently", () => {
    // globex lists Low first: its Low is its top priority, and acme's High its second.
    const elsewhere = pickable(2, { Priority: "Low" }, { repo: "globex/api", key: "globex/api#2" }, { Priority: ["Low", "High"] });
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }, {}, options), elsewhere] }, nextUp);
    expect(attention.unclaimed.map((issue) => [issue.number, issue.priorityRank])).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  it("NXT-12, NXT-03: puts each issue on its open projects with its Status, and lists those projects with every status in board order", () => {
    const statuses = [
      { name: "Backlog", color: "GRAY" as const },
      { name: "Todo", color: "BLUE" as const },
    ];
    const attention = run({
      unclaimed: [
        pickable(1, {}, { boards: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }] }),
        pickable(2, {}, { boards: [{ id: "P_ideas", title: "Ideas" }] }),
        pickable(3, {}, { boards: [] }),
        // Projects weren't read: unknown, not "on none".
        pickable(4, {}),
      ],
      boardStatuses: { P_todo: statuses, P_ideas: statuses },
    });
    const byNumber = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.projects]));
    expect(byNumber).toEqual({ 1: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }], 2: [{ id: "P_ideas", title: "Ideas" }], 3: [], 4: undefined });
    expect(attention.projects?.map((project) => [project.title, project.statuses.map((status) => status.name)])).toEqual([
      ["Ideas", ["Backlog", "Todo"]],
      ["TODO", ["Backlog", "Todo"]],
    ]);
    // Unknown matches no tick, so a project filter hides it rather than call it on no project.
    expect(Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, projectFilterIds(issue)]))).toEqual({ 1: ["status:P_todo:Todo"], 2: ["nostatus:P_ideas"], 3: ["noproject"], 4: [] });
  });

  it("NXT-06: lists issues assigned to me, ranked the same way", () => {
    const attention = run({ assigned: [pickable(7, { Effort: "Large" }), pickable(8, { Effort: "Tiny" })] }, nextUp);
    expect(attention.assigned.map((issue) => issue.number)).toEqual([8, 7]);
  });

  it("NXT-04: reads only the configured fields", () => {
    const attention = run({ unclaimed: [pickable(1, { Scope: "🔙 Backend", Other: "x" })] }, nextUp);
    expect(attention.unclaimed[0]).toMatchObject({ scope: "🔙 Backend", priority: undefined });
  });

  it("NXT-04: until I choose, uses the fields named Priority, Effort and Scope, whatever their case; null turns one off", () => {
    const lower = { priority: priorities };
    const issues = { unclaimed: [pickable(1, { priority: "🏝 P3 Low", Scope: "🔙 Backend" }, {}, lower), pickable(2, { priority: "🏔 P1 High", Effort: "Small" }, {}, lower)] };
    const auto = run(issues, AttentionConfig.parse({}));
    expect(auto.unclaimed.map((issue) => [issue.number, issue.priority, issue.effort, issue.scope, issue.priorityRank])).toEqual([
      [2, "🏔 P1 High", "Small", undefined, 1],
      [1, "🏝 P3 Low", undefined, "🔙 Backend", 3],
    ]);
    const off = run(issues, AttentionConfig.parse({ nextUp: { priority: null, scope: { field: "Effort" } } }));
    expect(off.unclaimed.map((issue) => [issue.number, issue.priority, issue.scope])).toEqual([
      [1, undefined, undefined],
      [2, undefined, "Small"],
    ]);
  });

  it("NXT-09: keeps each source that found an issue", () => {
    expect(run({ unclaimed: [pickable(1, {}, { sources: ["org:acme", "repo:acme/shop"] })] }).unclaimed[0].sources).toEqual(["org:acme", "repo:acme/shop"]);
  });
});

describe("defaults and activity", () => {
  it("GH-01: refreshes every 15 minutes by default; the screen never forces a fetch", () => {
    expect(AttentionConfig.parse({}).refreshMinutes).toBe(15);
  });

  it("ATT-08: records the latest activity by others for dismissals", () => {
    const [item] = run({ mine: [pr(1, { threads: [thread(alice, 0.25)], comments: [comment(me, "", 0.1)] })] }).items;
    expect(item.othersActivityAt).toBe(daysAgo(0.25));
  });

  it("covers every section with the preview's made-up GitHub", () => {
    const attention = classifier.classify({ data: { ...liveModel(me), ...gitHub.live(NOW, config) }, config, now: NOW });
    const history = classifier.classifyHistory(historyModel(me, gitHub.history(NOW)));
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
