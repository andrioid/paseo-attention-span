import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { type ArchiveRow, archiveAllClean, confirmArchive, pressArchive } from "../shared/wrap-up";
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
