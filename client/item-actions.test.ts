import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Item } from "../shared/attention";
import { check, gitHub } from "../server/github/fake";
import { settle } from "../server/test-harness";
import { allNotesBusy, noteBusy } from "../shared/got-it";
import { viewQuery } from "./view-query";
import { type App, app, card, cards, nextUp } from "./test-app";

// What a tap on the screen does: what it sends, what reached GitHub and Paseo, and what the screen shows once its spinner
// stops, with nothing left for a later fetch to fix or undo [FRESH-04].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (command: string, args: string[]) => {
    if (command !== "gh") throw new Error(`${command} ran`);
    return site.spawn(args);
  },
}));

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const pull = (number: number) => site.prs.find((one) => one.number === number)!;
const issue = (number: number) => site.issues.find((one) => one.number === number)!;
const on = (a: App) => a.actions.itemActions(a.view(), a.sessions());
const shown = (a: App, number: number) => card(a.view(), number)!;
const chips = (a: App, number: number) => shown(a, number).chips.map(({ text }) => text);
const notes = (view: AttentionView): Item[] => view.history.filter((item) => item.section === "changed");

describe("a change from a card", () => {
  it("PRS-04, FRESH-04: Merge shows nothing done while it runs; once it's done the card's gone and the PR merged, and a view fetched before can't bring it back", async () => {
    site.pr(1, { decision: "APPROVED" });
    const a = await app();
    const before = await a.calls.getAttention({ cached: true });
    const release = a.hold("pr.merge");
    const tapped = a.tap(() => on(a).confirm(shown(a, 1), "merge"));
    await settle();
    expect([!!card(a.view(), 1), a.busy().has("acme/shop#1"), pull(1).state]).toEqual([true, true, "OPEN"]);
    release();
    await tapped;
    expect([card(a.view(), 1), pull(1).state, a.said()]).toEqual([undefined, "MERGED", ["PR 1 merged"]]);
    // A poll answered before the merge, landing now.
    await a.queryClient.fetchQuery({ ...viewQuery(async () => before), staleTime: 0 });
    expect(card(a.view(), 1)).toBeUndefined();
  });

  it("PRS-04: a merge GitHub refuses says why, and leaves the card as it was", async () => {
    site.pr(1, { decision: "APPROVED" });
    const a = await app();
    pull(1).commits.push(site.commit(new Date().toISOString()));
    await a.tap(() => on(a).confirm(shown(a, 1), "merge"));
    expect(a.errors()).toEqual([expect.stringMatching(/^Merge failed: .*Head branch was modified/)]);
    expect([shown(a, 1).section, pull(1).state, a.busy().size]).toEqual(["ready", "OPEN", 0]);
  });

  it("ATT-08: Dismiss takes the card away with an Undo row, and Undo brings it back, also after the next poll", async () => {
    site.pr(3);
    const a = await app();
    await a.tap(() => on(a).dismiss(shown(a, 3)));
    expect([card(a.view(), 3), a.view().dismissed.doing, a.undoRows()]).toEqual([undefined, 1, ["Dismissed “PR 3”"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([!!card(a.view(), 3), a.view().dismissed.doing, a.undoRows()]).toEqual([true, 0, []]);
    await a.poll();
    expect(card(a.view(), 3)).toBeDefined();
  });

  it("ATT-08: Show dismissed brings back the tab's, and its Undo rows go", async () => {
    site.pr(3);
    site.pr(4);
    const a = await app();
    for (const number of [3, 4]) await a.tap(() => on(a).dismiss(shown(a, number)));
    await a.tap(() => a.actions.restoreDismissed("doing"));
    expect([
      cards(a.view())
        .map((item) => item.number)
        .toSorted((x, y) => x - y),
      a.undoRows(),
    ]).toEqual([[3, 4], []]);
  });

  it("PRS-12, ATT-14: asking a reviewer asks on GitHub and the card says so; Undo takes the request back", async () => {
    site.pr(3);
    const a = await app();
    expect(shown(a, 3).actions).toContain("request_review");
    await a.tap(() => on(a).requestReviewers(shown(a, 3), ["bob"]));
    expect([pull(3).reviewRequests, chips(a, 3), a.undoRows()]).toEqual([[{ reviewer: "bob" }], expect.arrayContaining(["review requested"]), ["Asked bob to review PR 3"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([pull(3).reviewRequests, chips(a, 3)]).toEqual([[], expect.not.arrayContaining(["review requested"])]);
  });

  it("PRS-11, ATT-14: Ready for review marks the draft ready on GitHub and the card says so; Undo makes it a draft again", async () => {
    site.pr(2, { isDraft: true });
    const a = await app();
    await a.tap(() => on(a).act(shown(a, 2), "ready"));
    expect([pull(2).isDraft, chips(a, 2), a.undoRows()]).toEqual([false, expect.arrayContaining(["ready for review"]), ["PR 2 is ready for review"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([pull(2).isDraft, shown(a, 2).section, chips(a, 2)]).toEqual([true, "drafts", expect.not.arrayContaining(["ready for review"])]);
  });

  it("PRS-09: Rerun pressed before the sheet had the failing checks finds them, reruns only those, and the card says so", async () => {
    const run = site.run();
    site.pr(6, { commits: [site.commit(undefined, [check("unit", "FAILURE", { run: run.id }), check("lint", "SUCCESS", { run: run.id })])] });
    const a = await app();
    await a.tap(() => on(a).rerun(shown(a, 6)));
    expect([run.attempt, pull(6).commits[0].checks.map(({ name, status }) => `${name} ${status}`)]).toEqual([2, ["unit QUEUED", "lint COMPLETED"]]);
    expect([chips(a, 6), a.errors()]).toEqual([expect.arrayContaining(["rerunning"]), []]);
  });

  it("PRS-09: Rerun with nothing failed to rerun says so, and reruns nothing", async () => {
    site.pr(6, { commits: [site.commit(undefined, [check("unit", "FAILURE")])] });
    const a = await app();
    await a.tap(() => on(a).rerun(shown(a, 6)));
    expect(a.errors()).toEqual(["Rerun failed: no failed GitHub Actions jobs to rerun"]);
  });

  it("PRS-07: closing a PR with a comment closes it on GitHub, says why there, and the card goes", async () => {
    site.pr(3);
    const a = await app();
    await a.tap(() => on(a).confirm(shown(a, 3), "close", "Superseded by #4"));
    expect([pull(3).state, pull(3).comments.map(({ body }) => body), card(a.view(), 3)]).toEqual(["CLOSED", ["Superseded by #4"], undefined]);
  });
});

describe("Changed by others", () => {
  // Two of my PRs merged by others since the screen opened.
  async function twoNotes() {
    site.pr(5);
    site.pr(6);
    const a = await app();
    site.closed(pull(5), "alice", { merged: true });
    site.closed(pull(6), "bob", { merged: true });
    await a.refresh();
    expect(
      notes(a.view())
        .map((note) => note.number)
        .toSorted((x, y) => x - y),
    ).toEqual([5, 6]);
    return a;
  }

  it("HIS-07: Got it clears that note, and its Undo brings it back", async () => {
    const a = await twoNotes();
    const [first, second] = notes(a.view());
    await a.tap(() => on(a).act(first, "got_it"));
    expect([notes(a.view()).map((note) => note.key), a.undoRows()]).toEqual([[second.key], [`Cleared the note on “${first.title}”`]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(notes(a.view())).toHaveLength(2);
  });

  it("HIS-07: Got it all clears every note at once, and one Undo brings them all back", async () => {
    const a = await twoNotes();
    await a.tap(() => on(a).gotItAll(notes(a.view())));
    expect([notes(a.view()), a.undoRows()]).toEqual([[], ["Cleared 2 notes on changes by others"]]);
    await a.poll();
    expect(notes(a.view())).toEqual([]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(notes(a.view())).toHaveLength(2);
  });

  it("HIS-07: Got it on a note and Got it all wait for each other while either runs", async () => {
    const a = await twoNotes();
    const keys = notes(a.view()).map((note) => note.key);
    let release = a.hold("attention.got-it");
    const all = a.tap(() => on(a).gotItAll(notes(a.view())));
    await settle();
    expect(keys.map((key) => noteBusy(a.busy(), key))).toEqual([true, true]);
    release();
    await all;
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    release = a.hold("attention.got-it");
    const one = a.tap(() => on(a).act(notes(a.view())[0], "got_it"));
    await settle();
    expect([allNotesBusy(a.busy(), keys), noteBusy(a.busy(), notes(a.view())[1].key)]).toEqual([true, false]);
    release();
    await one;
  });
});

describe("Next up's issues", () => {
  it("NXT-07, ATT-14: Claim assigns it to me on GitHub and moves it to mine; Undo gives it back", async () => {
    site.issue(11);
    const a = await app();
    const unclaimed = () => a.view().unclaimed.map((one) => one.number);
    const assigned = () => a.view().assigned.map((one) => one.number);
    await a.tap(() => a.actions.issueActions.onClaim(nextUp(a.view())[0], true));
    expect([issue(11).assignees, assigned(), unclaimed(), a.undoRows()]).toEqual([["me"], [11], [], ["Claimed #11"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([issue(11).assignees, assigned(), unclaimed()]).toEqual([[], [], [11]]);
  });

  it("NXT-11, ATT-14: closing as not planned with a comment closes it so on GitHub and it leaves Next up; Undo reopens it, the comment stays", async () => {
    site.issue(11, { assignees: ["me"] });
    const a = await app();
    await a.tap(() => a.actions.issueActions.onCloseIssue(nextUp(a.view())[0], "not_planned", "Won't do: covered by #3"));
    expect([issue(11).state, issue(11).stateReason, issue(11).comments.map(({ body }) => body)]).toEqual(["CLOSED", "NOT_PLANNED", ["Won't do: covered by #3"]]);
    expect([nextUp(a.view()), a.undoRows()]).toEqual([[], ["Closed #11 as not planned"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([issue(11).state, issue(11).comments, nextUp(a.view()).map((one) => one.number)]).toEqual(["OPEN", [expect.objectContaining({ body: "Won't do: covered by #3" })], [11]]);
  });
});

describe("a session started from a card", () => {
  it("SES-01, SES-10, FRESH-04: Review checks the PR out in a new worktree, and the card offers the session once the spinner stops", async () => {
    site.pr(4, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    const a = await app();
    await a.listSessions();
    await a.tap(() => on(a).act(shown(a, 4), "review"));
    expect(a.paseo.workspaces.map((workspace) => workspace.source)).toEqual([
      expect.objectContaining({ kind: "worktree", action: "checkout", cwd: "/src/acme/shop", checkoutSource: { kind: "change_request", forge: "github", number: 4 } }),
    ]);
    expect(a.sessions().map(({ itemKey, kind }) => [itemKey, kind])).toEqual([["acme/shop#4", "review"]]);
    expect(a.said()).toEqual(["Session started on #4"]);
  });

  it("NXT-05, SES-07, FRESH-04: Claim & start assigns the issue, then branches off its default branch, and it's mine when the spinner stops", async () => {
    site.issue(11, { title: "Export fails" });
    const a = await app();
    await a.listSessions();
    await a.tap(() => a.actions.issueActions.onStart(nextUp(a.view())[0], true));
    expect([issue(11).assignees, a.view().assigned.map((one) => one.number)]).toEqual([["me"], [11]]);
    expect(a.paseo.workspaces.map((workspace) => workspace.source)).toEqual([expect.objectContaining({ action: "branch-off", baseBranch: "main", branchName: "issue-11-export-fails" })]);
    expect(a.sessions().map(({ itemKey }) => itemKey)).toEqual(["acme/shop#11"]);
  });

  it("SES-07: an issue whose code no Paseo project has asks where it lives first, and isn't claimed meanwhile", async () => {
    site.issue(11);
    const a = await app({ config: { nextUp: { repos: ["acme/shop"] } }, projects: [] });
    await a.tap(() => a.actions.issueActions.onStart(nextUp(a.view())[0], true));
    expect([a.actions.state().placing?.missing, issue(11).assignees, a.paseo.workspaces]).toEqual(["acme/shop", [], []]);
  });
});
