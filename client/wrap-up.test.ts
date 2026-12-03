import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import type { PaseoAgentEntry } from "../shared/linked-sessions";
import { mergedChangeModel, paseoAgent } from "../shared/test-builders";
import { mockAdapter, mockHost } from "../server/mock/source";
import { allWrapBusy, wrapBusy } from "../shared/got-it";
import { settle } from "../server/test-harness";
import { type ArchiveRow, archiveAllClean, confirmArchive, pressArchive, unreadChanges } from "../shared/wrap-up";
import { type App, app } from "./test-app";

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

// Wrap up's rows, as the screen shows them, and what archiving from them does in Paseo [ATT-22], or answering "Close #12?"
// on GitHub [ATT-24].

const pull = (number: number) => site.prs.find((one) => one.number === number)!;
const issue = (number: number) => site.issues.find((one) => one.number === number)!;
// Archive on a row, as the screen wires it.
const archive =
  (a: App): ArchiveRow =>
  (item, confirm, terminals) =>
    a.actions.archiveRows([item], confirm, item.key, terminals);
const rows = (a: App) => a.wrap().map((row) => row.key);
const row = (a: App, key: string) => a.wrap().find((one) => one.key === `wrap:${key}`)!;
// History's unread notes, as the screen shows them beside Wrap up.
const unread = (a: App) =>
  unreadChanges(
    a.view().history.filter((item) => item.section === "changed"),
    a.wrap(),
  ).map((note) => note.number);
const archived = (a: App) => a.paseo.agents.filter((agent) => agent.archivedAt).map((agent) => agent.id);

// My PRs merged, each with the sessions `dirty` says (one each, clean, unless said), finished.
async function merged(sessions: Record<number, boolean[]>) {
  for (const number of Object.keys(sessions)) site.pr(Number(number));
  const a = await app();
  for (const [number, dirty] of Object.entries(sessions)) {
    site.closed(pull(Number(number)), "me", { merged: true });
    for (const each of dirty) a.paseo.finished(`acme/shop#${number}`, { dirty: each });
  }
  await a.refresh();
  await a.listSessions();
  return a;
}

describe("archiving from Wrap up", () => {
  it("ATT-22, FRESH-04: a clean session is archived with its worktree at once, and its row is gone when the spinner stops", async () => {
    const a = await merged({ 7: [false] });
    expect(rows(a)).toEqual(["wrap:acme/shop#7"]);
    let shown: unknown;
    await a.tap(() => void pressArchive(row(a, "acme/shop#7"), archive(a), false).then((sheet) => (shown = sheet)));
    expect([shown, archived(a), a.paseo.workspaces.filter((workspace) => workspace.archivedAt).length, rows(a)]).toEqual([undefined, ["a2"], 1, []]);
    expect(a.said()).toEqual(["Archived the session on #7"]);
  });

  it("ATT-22: unsaved work is named, and nothing's archived until I confirm", async () => {
    const a = await merged({ 7: [true] });
    const sheet = await pressArchive(row(a, "acme/shop#7"), archive(a), false);
    expect(sheet).toMatchObject({ kind: "dirty", unsaved: [{ agentId: "a2", uncommitted: true }] });
    expect([archived(a), rows(a)]).toEqual([[], ["wrap:acme/shop#7"]]);
    expect(await confirmArchive(row(a, "acme/shop#7"), archive(a), true, [])).toBeNull();
    expect([archived(a), rows(a)]).toEqual([["a2"], []]);
  });

  it("ATT-22: several sessions open the sheet; archiving them asks about the unsaved one first", async () => {
    const a = await merged({ 7: [false, true] });
    const several = row(a, "acme/shop#7");
    expect(await pressArchive(several, archive(a), false)).toEqual({ kind: "item" });
    expect(await confirmArchive(several, archive(a), false)).toMatchObject({ kind: "dirty", unsaved: [{ agentId: "a4" }] });
    expect(archived(a)).toEqual([]);
    expect(await confirmArchive(several, archive(a), true, [])).toBeNull();
    expect([archived(a).toSorted(), rows(a)]).toEqual([["a2", "a4"], []]);
  });

  it("ATT-22: Archive all clean holds every row's Archive while it runs", async () => {
    const a = await merged({ 7: [false], 9: [false] });
    const keys = rows(a);
    const release = a.hold("attention.archive");
    const all = archiveAllClean(a.wrap(), (clean) => a.actions.archiveRows(clean, false));
    await settle();
    expect(keys.map((key) => wrapBusy(a.busy(), key))).toEqual([true, true]);
    release();
    await all;
  });

  it("ATT-22: a row's Archive holds Archive all clean while it runs, not the other rows", async () => {
    const a = await merged({ 7: [false], 9: [false] });
    const keys = rows(a);
    const release = a.hold("attention.archive");
    const one = pressArchive(row(a, "acme/shop#7"), archive(a), false);
    await settle();
    expect([allWrapBusy(a.busy(), keys), wrapBusy(a.busy(), "wrap:acme/shop#9")]).toEqual([true, false]);
    release();
    await one;
  });

  it("ATT-22: Archive all clean leaves the row with unsaved work, and says nothing of it", async () => {
    const a = await merged({ 7: [false], 9: [true] });
    expect(await archiveAllClean(a.wrap(), (clean) => a.actions.archiveRows(clean, false))).toBeNull();
    expect([archived(a), rows(a)]).toEqual([["a2"], ["wrap:acme/shop#9"]]);
  });
});

describe("asking to close an issue", () => {
  // My PR under #12 merged into another branch than its default, so #12's still open.
  async function asked() {
    site.issue(12, { assignees: ["me"] });
    site.pr(8, { closes: [12], baseRefName: "develop" });
    const a = await app();
    site.closed(pull(8), "me", { merged: true });
    await a.refresh();
    expect(rows(a)).toEqual(["wrap:acme/shop#12"]);
    return a;
  }

  it("ATT-24, ATT-14: Close #12 closes it on GitHub as completed and the row goes; Undo reopens it and asks again", async () => {
    const a = await asked();
    await a.tap(() => a.actions.askActions.onCloseIssue(row(a, "acme/shop#12")));
    expect([issue(12).state, issue(12).stateReason, rows(a), a.undoRows()]).toEqual(["CLOSED", "COMPLETED", [], ["Closed #12 as completed"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([issue(12).state, rows(a)]).toEqual(["OPEN", ["wrap:acme/shop#12"]]);
  });

  it("ATT-24, ATT-14: Keep open stops asking, also after the next poll, and leaves GitHub be; Undo asks again", async () => {
    const a = await asked();
    await a.tap(() => a.actions.askActions.onKeepOpen(row(a, "acme/shop#12")));
    await a.poll();
    expect([rows(a), issue(12).state, a.undoRows()]).toEqual([[], "OPEN", ["Kept #12 open"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(rows(a)).toEqual(["wrap:acme/shop#12"]);
  });
});

describe("an issue asked about", () => {
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  // My PRs #34 and #35 under #12 merged into another branch than its default, 5h and 2h ago, so #12's still open.
  async function twoMerged(session?: (a: App) => void) {
    site = gitHub({ now: Date.now });
    site.issue(12, { assignees: ["me"] });
    site.pr(34, { closes: [12], baseRefName: "develop" });
    site.pr(35, { closes: [12], baseRefName: "develop" });
    const a = await app();
    site.closed(pull(34), "me", { merged: true, when: ago(5) });
    site.closed(pull(35), "dave", { merged: true, when: ago(2) });
    session?.(a);
    await a.refresh();
    await a.listSessions();
    return a;
  }
  const said = (a: App) => a.wrap().map((row) => [row.number, !!row.wrap.ask, row.wrap.finish, row.wrap.sessions.map((one) => one.id)]);

  it("ATT-24: asks with or without a session; the merged PRs' session joins the issue's row, and Archive all clean leaves it for the question", async () => {
    expect(said(await twoMerged())).toEqual([[12, true, "#34 and #35 merged 2h ago", []]]);
    const a = await twoMerged((a) => a.paseo.finished("acme/shop#35"));
    expect(said(a)).toEqual([[12, true, "#34 and #35 merged 2h ago", ["a2"]]]);
    expect(await archiveAllClean(a.wrap(), (clean) => a.actions.archiveRows(clean, false))).toBeNull();
    expect([archived(a), rows(a)]).toEqual([[], ["wrap:acme/shop#12"]]);
  });

  it("ATT-24: a busy session doesn't keep the question away, nor join it", async () => {
    const a = await twoMerged((a) => a.paseo.finished("acme/shop#35"));
    a.paseo.agents[0].status = "running";
    await a.listSessions();
    expect(said(a)).toEqual([[12, true, "#34 and #35 merged 2h ago", []]]);
  });

  it("ATT-24, ATT-22: once it's closed, its session is the usual row to archive", async () => {
    const a = await twoMerged((a) => a.paseo.finished("acme/shop#35"));
    site.closed(issue(12), "me");
    await a.refresh();
    expect(said(a)).toEqual([[12, false, "closed 0m ago", ["a2"]]]);
  });

  it("ATT-24: on GitLab, the merge requests merged under it are told by their own numbers", async () => {
    const REPO = "git.example.com/acme/shop";
    const ISSUE = `${REPO}#5`;
    const merge = (number: number, hours: number) => mergedChangeModel(`${REPO}!${number}`, ago(hours), { closing: [ISSUE] });
    const referenced = { [ISSUE]: { key: ISSUE, repo: REPO, number: 5, title: "Export to CSV", url: "u", open: true, openChange: false } };
    const host = mockHost("gitlab", "git.example.com", Date.now, { has: { login: "me", history: { merged: [merge(7, 5), merge(8, 2)], referenced } } });
    const a = await app({ adapters: [mockAdapter("gitlab", Date.now, { hosts: [host] })] });
    expect(said(a)).toEqual([[5, true, "!7 and !8 merged 2h ago", []]]);
  });

  it("ATT-24, HIS-07: a note on its work stays unread while the question has no session to archive", async () => {
    expect(unread(await twoMerged())).toEqual([35]);
  });
});

describe("what Wrap up shows", () => {
  const HOUR = 3_600_000;
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
  const said = (a: App) => a.wrap().map((row) => `${row.number}: ${row.wrap.finish}${row.wrap.review ? " (review)" : ""} [${row.wrap.sessions.map((session) => session.id).join(",")}]`);
  const agent = (a: App, id: string) => a.paseo.agents.find((one) => one.id === id)!;
  // The app on these PRs of mine, after `then` happened on GitHub, with Paseo's sessions listed.
  async function after(numbers: number[], then: (a: App) => void | Promise<void>) {
    for (const number of numbers) site.pr(number);
    const a = await app();
    await then(a);
    await a.refresh();
    await a.listSessions();
    return a;
  }

  it("ATT-22: a finished item with an idle session is a row saying how it finished, newest first; my own close says it wasn't merged", async () => {
    const a = await after([1, 2, 7], (a) => {
      site.closed(pull(1), "me", { merged: true, when: ago(2) });
      site.closed(pull(2), "dave", { merged: true, when: ago(5) });
      site.closed(pull(7), "me", { when: ago(3) });
      for (const number of [1, 2, 7]) a.paseo.finished(`acme/shop#${number}`);
    });
    expect(said(a)).toEqual(["1: merged 2h ago [a2]", "7: closed 3h ago, not merged [a6]", "2: merged 5h ago by dave [a4]"]);
  });

  it("FRESH-03, ATT-22: a merge History hasn't fetched yet is a row from the live feed, and stays one row once it has", async () => {
    site.pr(8);
    const a = await app();
    site.closed(pull(8), "dave", { merged: true, when: ago(1) });
    a.paseo.finished("acme/shop#8");
    await a.calls.getAttention({ refresh: "live" });
    await a.poll();
    await a.listSessions();
    expect(said(a)).toEqual(["8: merged 1h ago by dave [a2]"]);
    await a.refresh();
    expect(said(a)).toEqual(["8: merged 1h ago by dave [a2]"]);
  });

  it("ATT-22: a session working, needing me, or with a sub-agent still working keeps its row out until it's idle", async () => {
    const a = await after([1, 2, 3, 4], (a) => {
      for (const number of [1, 2, 3, 4]) {
        site.closed(pull(number), "me", { merged: true });
        a.paseo.finished(`acme/shop#${number}`);
      }
    });
    const [one, two, three, four] = a.paseo.agents.map((one) => one.id);
    agent(a, one).status = "running";
    agent(a, two).requiresAttention = true;
    const sub = (id: string, parent: string, fields: Partial<PaseoAgentEntry>) => a.paseo.agents.push(paseoAgent(id, { labels: { "paseo.parent-agent-id": parent }, ...fields }));
    sub("s3", three, { status: "running" });
    // A sub-agent of a sub-agent, finished but flagged, doesn't; nor one that failed.
    sub("s4", four, { requiresAttention: true, attentionReason: "finished" });
    sub("s5", "s4", { requiresAttention: true, attentionReason: "error" });
    await a.listSessions();
    expect(a.wrap().map((row) => row.number)).toEqual([4]);
    for (const attentionReason of ["permission", null, "something new"]) {
      agent(a, "s5").attentionReason = attentionReason;
      await a.listSessions();
      expect(a.wrap()).toEqual([]);
    }
    for (const id of [one, "s3", "s5"]) agent(a, id).status = "idle";
    agent(a, "s5").requiresAttention = false;
    agent(a, two).requiresAttention = false;
    await a.listSessions();
    expect(
      a
        .wrap()
        .map((row) => row.number)
        .toSorted((x, y) => x - y),
    ).toEqual([1, 2, 3, 4]);
  });

  it("ATT-22, ATT-04: a merged stack member stays out while its open sibling is active, remembered from the open stack", async () => {
    site.pr(1, { headRefName: "a" });
    site.pr(2, { headRefName: "b", baseRefName: "a" });
    const a = await app();
    site.closed(pull(1), "me", { merged: true });
    a.paseo.finished("acme/shop#1");
    await a.refresh();
    await a.listSessions();
    expect([a.view().history.map((item) => item.number), rows(a)]).toEqual([[1], []]);
    site.closed(pull(2), "me", { merged: true });
    await a.refresh();
    expect(rows(a)).toEqual(["wrap:acme/shop#1"]);
  });

  it("ATT-22, FRESH-03: an issue and its PR are one row once every session is idle, and no row while one isn't", async () => {
    site.issue(40, { assignees: ["me"] });
    site.pr(41, { closes: [40] });
    const a = await app();
    site.closed(pull(41), "me", { merged: true });
    a.paseo.finished("acme/shop#40");
    a.paseo.finished("acme/shop#41");
    await a.refresh();
    await a.listSessions();
    expect(said(a)).toEqual([expect.stringMatching(/^40: closed .* \[a2,a4\]$/)]);
    agent(a, "a2").status = "running";
    await a.listSessions();
    expect(a.wrap()).toEqual([]);
  });

  it("ATT-22: a review session says so, and work someone took over is a row saying who", async () => {
    site.pr(190, { author: "alice", reviews: [site.review("me", "APPROVED")] });
    site.issue(186, { assignees: ["me"] });
    const a = await app();
    site.closed(pull(190), "alice", { merged: true, when: ago(1) });
    site.assigned(issue(186), "phil", "me", false, ago(5));
    site.assigned(issue(186), "phil", "phil", true, ago(5));
    a.paseo.finished("acme/shop#190");
    a.paseo.finished("acme/shop#186");
    await a.refresh();
    await a.listSessions();
    expect(said(a)).toEqual(["190: merged 1h ago by alice (review) [a2]", "186: phil took over 5h ago [a4]"]);
  });

  it("ATT-22: a PR reopened by someone else isn't cleanup", async () => {
    const a = await after([181], (a) => {
      site.closed(pull(181), "me");
      site.reopened(pull(181), "bob");
      a.paseo.finished("acme/shop#181");
    });
    expect(a.wrap()).toEqual([]);
  });

  it("ATT-22: Archive all clean takes only rows of one session Paseo calls clean; one that can't say what's ahead isn't", async () => {
    const a = await after([1, 2, 3, 4], (a) => {
      for (const number of [1, 2, 3, 4]) site.closed(pull(number), "me", { merged: true });
      a.paseo.finished("acme/shop#1");
      a.paseo.finished("acme/shop#2", { dirty: true });
      a.paseo.finished("acme/shop#3");
      a.paseo.finished("acme/shop#3");
      a.paseo.finished("acme/shop#4");
    });
    a.paseo.workspaces.at(-1)!.gitRuntime = { currentBranch: "b", isDirty: false };
    await a.listSessions();
    expect(await archiveAllClean(a.wrap(), (clean) => a.actions.archiveRows(clean, false))).toBeNull();
    expect(rows(a).toSorted()).toEqual(["wrap:acme/shop#2", "wrap:acme/shop#3", "wrap:acme/shop#4"]);
  });

  it("HIS-07: a note about work in Wrap up waits there; others stay unread", async () => {
    const a = await after([183, 188], (a) => {
      for (const number of [183, 188]) site.closed(pull(number), "dave", { merged: true });
      a.paseo.finished("acme/shop#183");
    });
    expect(unread(a)).toEqual([188]);
  });
});
