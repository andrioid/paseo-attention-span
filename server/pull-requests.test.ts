import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Item } from "../shared/attention";
import { closeQuestion, mainAction } from "../shared/item-view";
import { changeModel, conversationModel, issueModel, messageModel, personAt, sheetActions, sheetCloses, sheetDetail } from "../shared/test-builders";
import type { Change, Review } from "./model";
import type { MockHas } from "./mock/source";
import { at, now, onMock } from "./test-harness";
import { type App, app, card, cards } from "../client/test-app";

// My pull requests, what upstream asks of them, and reviews asked of me [PRS-01…PRS-15, UPS-01…UPS-07, REV-01, REV-02]: where
// the server puts each card and what its sheet offers, on the mock; what a tap reaches, in the app over a made-up GitHub.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const REPO = "acme/shop";
const key = (number: number) => `${REPO}#${number}`;
const daysAgo = (days: number) => at(-days * 86_400_000);
const [me, alice, bob] = [personAt("me"), personAt("alice"), personAt("bob")];
const bot = { ...personAt("reviewbot"), kind: "bot" as const };
// A PR of mine, undecided, passing and current, pushed a day ago, unless `fields` says otherwise.
const pr = (number: number, fields: Partial<Change> = {}) =>
  changeModel(key(number), me, {
    id: `PR_${number}`,
    title: `PR ${number}`,
    decision: "undecided",
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    lastCommitAt: daysAgo(1),
    pushedAt: daysAgo(1),
    ...fields,
  });
const review = (by: typeof me, state: Review["state"], days: number, commit?: string): Review => ({ by, state, at: daysAgo(days), ...(commit ? { commit } : {}) });
const approved = { decision: "approved" as const };
const shown = async (live: MockHas["live"], config: Record<string, unknown> = {}) => now((await onMock(live, { config: { orgs: ["acme"], ...config } })).service);
// My one PR's card, made of `fields`, and its section, offers and chips.
const mine = async (fields: Partial<Change>, config: Record<string, unknown> = {}) => cards(await shown({ mine: [pr(1, fields)] }, config))[0];
const seen = (item: Item) => [item.section, sheetActions(item), item.chips.map(({ text }) => text)];
const waitingUnder = (view: AttentionView) => view.waiting.map((group) => [group.who?.login, group.items.map((item) => item.number)]);
// The app over a made-up GitHub with these PRs of mine, and a tap's way to card #`number`.
const withMine = (...prs: Change[]) => app({ has: { live: { mine: prs } } });
const on = (a: App) => a.actions.itemActions(a.view(), a.sessions());
const at1 = (a: App) => card(a.view(), 1)!;
const onGitHub = (a: App) => a.github.has.live.mine?.find((one) => one.number === 1);
// What the card says once the spinner stops, and once the host's lists are fetched again.
const chipsOf = (a: App) => at1(a).chips.map(({ text }) => text);
const refreshed = async (a: App) => (await a.refresh(), at1(a));

describe("my pull requests in Doing", () => {
  it("PRS-01, PRS-09: failing CI needs me, with Fix CI and Rerun beside it", async () => {
    expect(seen(await mine({ checks: "failing" }))).toEqual(["ci", ["Fix CI", "Rerun failed jobs"], ["CI failing"]]);
  });

  it("PRS-02: unresolved comments need me; once I answered, or pushed after changes were asked, it waits on that reviewer", async () => {
    const thread = (by: typeof me) => ({ resolved: false, openedBy: by, messages: [{ author: by, body: "", createdAt: daysAgo(1), asks: false, tags: [] }] });
    expect(seen(await mine({ threads: [thread(alice)] })).slice(0, 2)).toEqual(["changes", ["Address comments"]]);
    expect((await mine({ reviews: [review(alice, "commented", 1.5)], threads: [thread(me)], requested: [alice] })).section).toBe("wait_reviewer");
    const pushed = await mine({ decision: "changes_requested", reviews: [review(alice, "changes_requested", 1.5)] });
    expect([pushed.section, pushed.waitingOn?.map((who) => who.login)]).toEqual(["wait_reviewer", ["alice"]]);
  });

  it("PRS-03, PRS-04: approved and passing against its current base, it's ready with Merge, by the method config.json names", async () => {
    expect(seen(await mine(approved))).toEqual(["ready", ["Merge"], ["approved", "CI passed"]]);
    expect(sheetDetail(await mine({ ...approved, mergeMethods: ["merge", "rebase"] }, { mergeMethods: { [REPO]: "rebase" } }), "merge")).toBe("Merges #1 into main (rebase) now");
  });

  it("PRS-03: nobody asked and no review required, or none it can tell of, passing and free to merge, it's ready with Merge; Request review is only in its sheet", async () => {
    for (const reviewRequired of [false, undefined]) {
      const item = await mine({ reviewRequired });
      expect([...seen(item), mainAction(item)]).toEqual(["ready", ["Merge", "Request review"], ["CI passed"], "merge"]);
    }
  });

  it("PRS-03, PRS-10: needing no review with CI running, it waits in CI running, with Auto-merge where the repo allows it", async () => {
    expect(seen(await mine({ checks: "pending", autoMergeAllowed: true }))).toEqual(["wait_ci", ["Auto-merge", "Request review"], ["CI running"]]);
    const plain = await mine({ checks: "pending" });
    expect([plain.section, mainAction(plain)]).toEqual(["wait_ci", undefined]);
  });

  it("PRS-03, PRS-13: needing no review but blocked by the repo's rules, it waits, without Merge", async () => {
    expect(seen(await mine({ mergeBlocked: true }))).toEqual(["wait_review", ["Request review"], ["blocked by repo rules"]]);
  });

  it("PRS-04: behind its base it's updated first, unless its provider says it may merge as it is", async () => {
    expect(seen(await mine({ ...approved, behindBy: 3, mergesBehind: false }))).toEqual(["ready", ["Update branch"], ["approved", "3 behind main"]]);
    expect(sheetActions(await mine({ ...approved, behindBy: 3, mergesBehind: true }))).toEqual(["Merge"]);
  });

  it("PRS-04: with its checks, conflicts, block or behind not read, nothing offers Merge nor says it passed", async () => {
    for (const fact of ["checks", "conflicts", "mergeBlocked", "behindBy"] as const) expect([fact, ...seen(await mine({ ...approved, [fact]: undefined }))]).toEqual([fact, "ready", [], ["approved"]]);
  });

  it("PRS-04: Merge merges on the host, and the card's gone once the spinner stops", async () => {
    const a = await withMine(pr(1, approved));
    await a.tap(() => on(a).confirm(at1(a), "merge"));
    expect([card(a.view(), 1), a.github.has.history.merged?.map(({ number }) => number), a.said()]).toEqual([undefined, [1], ["PR 1 merged"]]);
  });

  it("PRS-05, PRS-07: my drafts come last; one untouched for long says so and offers Refresh and Close", async () => {
    expect(cards(await shown({ mine: [pr(1, { draft: true }), pr(2, { checks: "failing" })] })).map((item) => item.section)).toEqual(["ci", "drafts"]);
    const stale = await mine({ draft: true, updatedAt: daysAgo(60), conflicts: true });
    expect([mainAction(stale), sheetActions(stale), sheetCloses(stale), stale.chips.map(({ text }) => text)]).toEqual([
      "refresh",
      ["Refresh draft"],
      "Close draft",
      expect.arrayContaining(["untouched 2 months"]),
    ]);
  });

  it("PRS-07: closing a draft closes it on the host, and its card goes", async () => {
    const a = await withMine(pr(1, { draft: true, updatedAt: daysAgo(60) }));
    await a.tap(() => on(a).confirm(at1(a), "close", "Superseded by #4"));
    expect([card(a.view(), 1), a.github.has.live.ended?.map(({ number, merged }) => [number, merged])]).toEqual([undefined, [[1, false]]]);
  });

  it("PRS-06: someone else's draft shows only where it asks something of me", async () => {
    const thread = {
      key: key(90),
      repo: REPO,
      number: 90,
      title: "Draft",
      url: "u",
      kind: "pr" as const,
      opening: { author: alice, createdAt: daysAgo(3) },
      comments: [],
      complete: true,
      threads: [],
      reviews: [],
    };
    expect(cards(await shown({ reviews: [pr(90, { author: alice, draft: true })] })).map((item) => item.section)).toEqual(["review"]);
    expect(cards(await shown({ involved: [thread] }))).toEqual([]);
  });

  it("PRS-08: one assigned to someone else is left out, also to my login on another host; one shared with me stays", async () => {
    const view = await shown({ mine: [pr(1, { assignees: [alice] }), pr(2, { assignees: [alice, me] }), pr(3, { assignees: [personAt("me", "gitlab.com")] })] });
    expect(cards(view).map((item) => item.number)).toEqual([2]);
  });
});

describe("taps on my pull requests", () => {
  it("PRS-09: Rerun reruns the failed jobs on the host, and the card says so at once", async () => {
    const a = await withMine(pr(1, { checks: "failing" }));
    await a.tap(() => on(a).rerun(at1(a), [{ pr: 1, checks: [{ name: "unit", rerunnable: true }], runs: [{ id: 7, attempt: 1 }] }]));
    expect([onGitHub(a)?.checks, chipsOf(a), a.errors()]).toEqual(["pending", expect.arrayContaining(["rerunning"]), []]);
  });

  it("PRS-10: approved with CI running it offers Auto-merge, which turns it on there and waits in CI running", async () => {
    const a = await withMine(pr(1, { ...approved, checks: "pending", autoMergeAllowed: true }));
    expect(sheetActions(at1(a))).toEqual(["Auto-merge"]);
    await a.tap(() => on(a).act(at1(a), "automerge"));
    expect([onGitHub(a)?.autoMerge, at1(a).section, sheetActions(at1(a)), chipsOf(a)]).toEqual([true, "wait_ci", [], expect.arrayContaining(["auto-merge on"])]);
  });

  it("PRS-10, FRESH-04: Undo of Auto-merge puts the card back where it was, offering Auto-merge again, before any fetch (#114)", async () => {
    const a = await withMine(pr(1, { ...approved, checks: "pending", autoMergeAllowed: true }));
    const before = [at1(a).section, sheetActions(at1(a))];
    await a.tap(() => on(a).act(at1(a), "automerge"));
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([onGitHub(a)?.autoMerge, at1(a).section, sheetActions(at1(a))]).toEqual([false, ...before]);
  });

  it("PRS-11: a healthy draft is made ready and asked of reviewers in one go, and waits on them", async () => {
    const a = await withMine(pr(1, { draft: true, reviewRequired: true, updatedAt: new Date().toISOString() }));
    expect([sheetActions(at1(a)), sheetDetail(at1(a), "ready", a.view())]).toEqual([["Ready for review"], "Takes #1 out of draft, then asks who should review it"]);
    await a.tap(() => on(a).act(at1(a), "ready"));
    expect([onGitHub(a)?.draft, at1(a).section]).toEqual([false, "needs_reviewer"]);
    await a.tap(() => on(a).requestReviewers(at1(a), ["bob"]));
    expect([onGitHub(a)?.requested.map((who) => who?.login), at1(a).section, at1(a).waitingOn?.map((who) => who.login)]).toEqual([["bob"], "wait_review", ["bob"]]);
  });

  it("PRS-11, FRESH-04: a draft made ready stays out of drafts when another tap follows before a fetch (#118)", async () => {
    const a = await withMine(pr(1, { ...approved, draft: true, behindBy: 3, mergesBehind: false }));
    await a.tap(() => on(a).act(at1(a), "ready"));
    expect(sheetActions(at1(a))).toEqual(["Update branch"]);
    await a.tap(() => on(a).act(at1(a), "update"));
    expect([at1(a).section, chipsOf(a)]).toEqual(["ready", expect.arrayContaining(["updating"])]);
  });

  it("PRS-11: a draft is never offered Merge or Auto-merge, approved and passing or not (7dee50f)", async () => {
    for (const checks of ["passing", "pending"] as const) expect(sheetActions(await mine({ ...approved, draft: true, checks, autoMergeAllowed: true }))).toEqual(["Ready for review"]);
  });

  it("PRS-12: where a review is required and nobody's asked, it's mine, with Request review; asking someone waits on them, Undo takes it back", async () => {
    const required = { reviewRequired: true };
    expect(seen(await mine(required))).toEqual(["needs_reviewer", ["Request review", "Merge"], []]);
    expect(sheetActions(await mine({ ...required, checks: "pending" }))).toEqual(["Request review"]);
    const a = await withMine(pr(1, required));
    await a.tap(() => on(a).requestReviewers(at1(a), ["bob"]));
    expect([onGitHub(a)?.requested.map((who) => who?.login), at1(a).section, a.undoRows()]).toEqual([["bob"], "wait_review", ["Asked bob to review PR 1"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([onGitHub(a)?.requested, at1(a).section, (await refreshed(a)).section]).toEqual([[], "needs_reviewer", "needs_reviewer"]);
  });
});

describe("closing what I no longer need", () => {
  const issue50 = { key: key(50), repo: REPO, number: 50, title: "Issue 50", url: "https://github.com/acme/shop/issues/50" };

  it("PRS-16: any PR of mine, in Doing or Waiting, offers Close in its sheet but never on its card; one only asking my review doesn't", async () => {
    const view = await shown({ mine: [pr(1, { checks: "failing" }), pr(2, { requested: [bob] })], reviews: [pr(9, { author: alice })] });
    expect([1, 2, 9].map((number) => [card(view, number)!.section, mainAction(card(view, number)!), sheetCloses(card(view, number)!, view)])).toEqual([
      ["ci", "fix", "Close #1"],
      ["wait_review", undefined, "Close #2"],
      ["review", "review", undefined],
    ]);
  });

  // That my reason is posted is seen on a host's own fake (bitbucket.test.ts).
  it("PRS-16, ATT-14: Close closes a PR waiting on others, and its card goes; Undo reopens it", async () => {
    const a = await withMine(pr(1, { requested: [bob] }));
    expect(closeQuestion(at1(a), a.view()).text).not.toMatch(/can't be undone/);
    await a.tap(() => on(a).confirm(at1(a), "close", "We went another way"));
    expect([card(a.view(), 1), a.github.has.live.mine, a.undoRows()]).toEqual([undefined, [], ["PR 1 closed"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect((await refreshed(a)).section).toBe("wait_review");
  });

  it("PRS-16: in a stack, Close closes only its top, and the card stays with the rest, offering it no more; where the top isn't mine, there's none", async () => {
    const a = await withMine(pr(10, { head: "a" }), pr(11, { base: "a", head: "b" }));
    const stack = card(a.view(), 10)!;
    expect(sheetCloses(stack, a.view())).toBe("Close #11");
    await a.tap(() => on(a).confirm(stack, "close"));
    const after = card(a.view(), 10)!;
    expect([a.github.has.live.mine?.map(({ number }) => number), after.children.map(({ number }) => number), sheetCloses(after, a.view())]).toEqual([[10], [], undefined]);
    const [theirs] = cards(await shown({ mine: [pr(3, { head: "c" })], reviews: [pr(4, { author: alice, base: "c" })] }));
    expect(sheetCloses(theirs)).toBeUndefined();
  });

  // My PRs #1 and #2 under issue #50, #2 failing so the card acts on it, #50 assigned to me unless `assigned` is false.
  const underIssue = (assigned = true) =>
    app({
      has: {
        live: {
          mine: [pr(1, { linkedIssues: [issue50], requested: [bob] }), pr(2, { linkedIssues: [issue50], checks: "failing" })],
          ...(assigned ? { assigned: [issueModel(key(50))] } : {}),
        },
      },
    });
  const open = (a: App) => [a.github.has.live.mine?.map(({ number }) => number), a.github.has.live.assigned?.map(({ number }) => number)];

  it("PRS-16: under an issue, unticked, only its PR closes, and the card stays with the issue's other PR", async () => {
    const a = await underIssue();
    await a.tap(() => on(a).confirm(card(a.view(), 50)!, "close"));
    expect([open(a), card(a.view(), 50)?.children.map(({ number }) => number)]).toEqual([[[1], [50]], [1]]);
  });

  it("PRS-16, ATT-14: under an issue, ticked, the issue closes too as not planned, naming its PR that stays open; Undo reopens both", async () => {
    const a = await underIssue();
    const issue = card(a.view(), 50)!;
    expect(closeQuestion(issue, a.view()).option).toEqual({ label: "Also close #50", note: "#1 stays open" });
    await a.tap(() => on(a).confirm(issue, "close", "Wrong approach", true));
    expect([open(a), a.github.has.live.endedIssues?.map(({ number, reason }) => [number, reason]), a.undoRows()]).toEqual([[[1], []], [[50, "not_planned"]], ["PR 2 and #50 closed"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(open(a)).toEqual([[1, 2], [50]]);
  });

  it("PRS-16, ATT-14: a PR closed before its issue couldn't be keeps its Undo, and says the issue failed", async () => {
    const a = await underIssue(false);
    await a.tap(() => on(a).confirm(card(a.view(), 50)!, "close", "", true));
    expect([open(a)[0], a.undoRows(), a.errors()]).toEqual([[1], ["PR 2 closed"], [expect.stringMatching(/^Close failed: .*#50/)]]);
  });

  it("PRS-16: an issue whose thread waits on me still offers closing its PR", async () => {
    const thread = conversationModel(key(50), alice, [messageModel(alice, "@me is this still needed?", daysAgo(0.5), { id: "c1" })], { title: "Issue 50" });
    const view = await shown({ mine: [pr(1, { linkedIssues: [issue50] })], mentions: [thread] });
    const issue = card(view, 50)!;
    expect([issue.section, sheetCloses(issue, view)]).toEqual(["reply", "Close #1"]);
  });
});

describe("what holds a merge up", () => {
  it("PRS-13: approved and green but blocked by the repo's rules, it waits, without Merge, on nobody", async () => {
    const view = await shown({ mine: [pr(1, { ...approved, mergeBlocked: true, requested: [bob] })] });
    expect([...seen(cards(view)[0]), waitingUnder(view)]).toEqual(["wait_review", [], ["approved", "blocked by repo rules"], [[undefined, [1]]]]);
  });

  it("PRS-14: optional checks failing or running don't hold it up where the repo requires others; a required one failing does", async () => {
    expect(seen(await mine({ ...approved, checks: "failing", requiredChecks: { required: 2, failing: 0, pending: 0 } }))).toEqual(["ready", ["Merge"], ["approved", "optional checks failing"]]);
    expect(sheetActions(await mine({ ...approved, checks: "pending", requiredChecks: { required: 1, failing: 0, pending: 0 } }))).toEqual(["Merge"]);
    expect((await mine({ ...approved, checks: "failing", requiredChecks: { required: 2, failing: 1, pending: 0 } })).section).toBe("ci");
  });

  it("PRS-15: an approved PR stays ready, names whom I asked that hasn't reviewed (not bots), and is in Waiting under them", async () => {
    const view = await shown({ mine: [pr(1, { ...approved, reviews: [review(alice, "approved", 1)], requested: [bob, bot] })] });
    const [doing] = cards(view);
    expect([doing.section, sheetActions(doing), doing.waitingOn?.map((who) => who.login), waitingUnder(view)]).toEqual(["ready", ["Merge"], ["bob"], [["bob", [1]]]]);
  });
});

describe("upstream", () => {
  it("UPS-01: one that conflicts with its base needs upstream, with Rebase", async () => {
    expect(seen(await mine({ conflicts: true, behindBy: 2307 }))).toEqual(["upstream", ["Rebase"], ["conflicts", "2307 behind main"]]);
  });

  it("UPS-02, UPS-04: a PR of a stack behind its parent puts the stack under upstream, with Rebase stack, saying which", async () => {
    const [stack] = cards(await shown({ mine: [pr(10, { head: "a" }), pr(11, { base: "a", head: "b", behindBy: 3 })] }));
    expect([stack.section, sheetActions(stack), stack.children[0].chips.map(({ text }) => text)]).toEqual(["upstream", ["Rebase stack"], expect.arrayContaining(["3 behind #10"])]);
  });

  it("UPS-03: Update brings a conflict-free one up to date on the host, and Merge is next", async () => {
    const a = await withMine(pr(1, { ...approved, behindBy: 2, mergesBehind: false }));
    await a.tap(() => on(a).act(at1(a), "update"));
    expect([onGitHub(a)?.behindBy, chipsOf(a)]).toEqual([0, expect.arrayContaining(["updating"])]);
    expect(sheetActions(await refreshed(a))).toEqual(["Merge"]);
  });

  it("UPS-05, UPS-06: Rebase's agent pushes a clean result itself, and after resolving conflicts only once I reply push", async () => {
    const a = await withMine(pr(1, { conflicts: true }));
    await a.tap(() => on(a).act(at1(a), "rebase"));
    const prompt = a.paseo.agents.at(-1)?.prompt;
    expect(prompt).toMatch(/no conflicts, push .*--force-with-lease/);
    expect(prompt).toContain('reply "push"');
  });

  it("UPS-07: being behind alone keeps a PR out of Doing, and the chip neutral", async () => {
    const shownBehind = await mine({ requested: [bob], behindBy: 400 });
    expect([shownBehind.section, shownBehind.chips.find(({ text }) => text.includes("behind"))?.tone]).toEqual(["wait_review", "neutral"]);
  });
});

describe("reviews asked of me", () => {
  it("REV-01: a PR asking for my review by name is under Review, by its author", async () => {
    const [shownReview] = cards(await shown({ reviews: [pr(9, { author: alice })] }));
    expect([...seen(shownReview), shownReview.person?.login, shownReview.person?.role]).toEqual(["review", ["Review"], [], "alice", "author"]);
  });

  it("REV-02: asked again after my review, it's Review again, and its session looks at what changed since my last review", async () => {
    const a = await app({ has: { live: { reviews: [pr(9, { author: alice, reviews: [review(me, "commented", 2, "old")], askedAgain: {} }), pr(8, { author: alice })] } } });
    expect([9, 8].map((number) => seen(card(a.view(), number)!))).toEqual([
      ["review", ["Review again"], ["review again"]],
      ["review", ["Review"], []],
    ]);
    const told = async (number: number) => (await a.tap(() => on(a).act(card(a.view(), number)!, "review")), a.paseo.agents.at(-1)?.prompt);
    expect([(await told(9))?.includes("what changed since your last review"), (await told(8))?.includes("since your last review")]).toEqual([true, false]);
  });
});
