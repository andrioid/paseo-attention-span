import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, HistoryFilter } from "../shared/attention";
import { historyWeeks } from "../shared/history-report";
import { copyParams } from "./copy-picks";
import { cardWhen } from "../shared/item-view";
import { changeModel, closedIssueModel, endedModel, issueModel, mergedChangeModel, personAt } from "../shared/test-builders";
import type { MockHas } from "../server/mock/source";
import type { EndedIssue, Hands, Person } from "../server/model";
import { at, notes, onMock, START } from "../server/test-harness";
import { type App, app } from "./test-app";

// History: what I finished, by week, and what others did to my work, unread until I've seen it [HIS-01…HIS-08]. What the
// server makes of what others did runs on the mock (`onMock`); weeks, their copy and the unread notes run in the app.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const HOUR = 3_600_000;
const key = (number: number) => `acme/shop#${number}`;
const url = (number: number, kind = "pull") => `https://github.com/acme/shop/${kind}/${number}`;
const [me, dave, carol, alice] = ["me", "dave", "carol", "alice"].map((login) => personAt(login));
// A PR of mine `by` merged `hours` ago, as the live lists see it end; an issue assigned to me `by` closed 6h ago.
const ended = (number: number, by = dave, hours = 2) => endedModel(key(number), by, { id: `PR_${number}`, title: `PR ${number}`, mergedAt: at(-hours * HOUR), closedAt: at(-hours * HOUR) });
const issueClosed = (number: number, by = alice, fields: Partial<EndedIssue> = {}): EndedIssue => ({
  ...endedModel(key(number), by),
  id: `I_${number}`,
  closedAt: at(-6 * HOUR),
  reason: "completed",
  ...fields,
});
// What Changed by others says, as of the start; Got it on all of it.
const said = (view: AttentionView) => notes(view).map((note) => cardWhen(note, new Date(START)));
const read = (h: Awaited<ReturnType<typeof onMock>>, view: AttentionView) =>
  h.service.gotIt(
    notes(view).map((note) => note.change!.id),
    true,
  );
const handedOff = (view: AttentionView) => view.history.filter((item) => item.section === "handed_off").map((item) => item.number);
// Who has my PR #7 or my issue #8, as a lookup answers it, and who gave it to or took it from whom.
const event = (kind: "assigned" | "unassigned", by: Person, who: Person, hours: number) => ({ kind, at: at(-hours * HOUR), by, who });
const has = (number: 7 | 8, assignees: Person[], events: Hands["events"]): Record<string, Hands> => {
  const [id, kind] = number === 7 ? (["PR_7", "pr"] as const) : (["I_8", "issue"] as const);
  return { [id]: { ...endedModel(key(number), null), id, kind, state: "open", assignees, events } };
};
const mine7 = (assignee = carol) => changeModel(key(7), me, { id: "PR_7", assignees: [assignee] });

describe("what others did to my work", () => {
  it.each([
    ["someone who takes it took over", has(7, [carol], [event("assigned", carol, carol, 5)]), "carol took over 5h ago"],
    ["someone who gives it to a third person handed it over", has(7, [carol], [event("assigned", dave, carol, 3)]), "dave handed it to carol 3h ago"],
    ["an issue I'm taken off with nobody on it says who unassigned me", has(8, [], [event("unassigned", dave, me, 1)]), "dave unassigned you 1h ago"],
  ])("HIS-07: %s", async (_what, hands, note) => {
    const h = await onMock({ assigned: [issueModel(key(8), { id: "I_8" })], mine: [mine7(me)] });
    h.mock.has.hands = hands;
    expect(said(await h.refresh({ mine: [mine7("I_8" in hands ? me : carol)] }))).toEqual([note]);
  });

  it("HIS-07: a merge or close by someone else is a note, on an issue assigned to me too, as completed or not planned; my own isn't", async () => {
    const h = await onMock({});
    const view = await h.refresh({
      ended: [ended(1), ended(2, me), endedModel(key(3), alice, { id: "PR_3", merged: false, mergedAt: null, closedAt: at(-3 * HOUR) })],
      endedIssues: [issueClosed(11), issueClosed(12, alice, { reason: "not_planned", closedAt: at(-7 * HOUR) }), issueClosed(13, me)],
    });
    expect(said(view)).toEqual(["merged by dave 2h ago", "closed by alice 3h ago, not merged", "closed by alice 6h ago as completed", "closed by alice 7h ago as not planned"]);
  });

  it("HIS-07: a PR of mine seen closed that someone else reopened is a note in the close's place; my own reopen is none", async () => {
    const reopened = async (by: typeof me) => {
      const h = await onMock({});
      const closed = endedModel(key(9), alice, { id: "PR_9", merged: false, mergedAt: null, closedAt: at(-2 * HOUR) });
      expect(said(await h.refresh({ ended: [closed] }))).toEqual(["closed by alice 2h ago, not merged"]);
      h.mock.has.reopenings = { PR_9: { id: "PR_9", title: "PR 9", state: "open", reopened: { by, at: at(-HOUR) } } };
      return said(await h.refresh({}));
    };
    expect([await reopened(personAt("bob")), await reopened(me)]).toEqual([["reopened by bob 1h ago"], []]);
  });

  it("HIS-07: Got it sticks through refreshes and a restart", async () => {
    const h = await onMock({});
    const view = await h.refresh({ ended: [ended(1)] });
    await read(h, view);
    expect([said(await h.refresh({ ended: [ended(1)] })), said(await h.again())]).toEqual([[], []]);
  });

  it("HIS-06: a handover not cleared goes once the work is mine again; cleared, it stays in its week, never as my finished work", async () => {
    const takenBack = async (clear: boolean) => {
      const h = await onMock({});
      h.mock.has.hands = has(7, [carol], [event("assigned", carol, carol, 5)]);
      const view = await h.refresh({ mine: [mine7()] });
      if (clear) await read(h, view);
      return h.refresh({ mine: [mine7(me)] });
    };
    expect(handedOff(await takenBack(false))).toEqual([]);
    const kept = await takenBack(true);
    expect([handedOff(kept), kept.history.filter((item) => item.section === "done").length]).toEqual([[7], 0]);
  });
});

// The app once GitHub has these finished, seconds apart in the order given, so they share this week.
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const merged = (number: number, title: string, fields = {}) => mergedChangeModel(key(number), ago(number * 1000), { title, url: url(number), ...fields });
const closedIssue = (number: number, title: string, fields = {}) => closedIssueModel(key(number), ago(number * 1000), { title, url: url(number, "issues"), ...fields });
const reviewed = (number: number, title: string, labels: string[] = []) => ({ ...merged(number, title, { labels }), author: alice });
const weeks = (a: App, filter: HistoryFilter[] = []) => historyWeeks(a.view().history, filter).weeks;
const copied = (a: App, filter: HistoryFilter[] = []) => weeks(a, filter)[0]?.copy.text.split("\n");

describe("History's weeks", () => {
  it("HIS-01: what I finished is grouped by week, newest first, each from its Monday", async () => {
    const a = await app({ has: { history: { merged: [merged(1, "Now"), merged(2, "Older", { mergedAt: ago(20 * 24 * HOUR) })] } } });
    expect(weeks(a).map((week) => [week.done.map((item) => item.number), week.monday.getDay()])).toEqual([
      [[1], 1],
      [[2], 1],
    ]);
  });

  it("HIS-02, HIS-03: Reviewed shows only when turned on; the copy then has both lists under headings, and never what others closed", async () => {
    const a = await app({
      has: { history: { merged: [merged(1, "Fix rounding", { labels: ["bug"] })], reviewed: [reviewed(3, "Theirs")], closed: [closedIssue(2, "Won't do", { notPlanned: true })] } },
    });
    expect(copied(a)).toEqual([`- 🐞 [Fix rounding](${url(1)})`]);
    expect(copied(a, ["reviewed"])).toEqual(["## Finished", "", `- 🐞 [Fix rounding](${url(1)})`, "", "## Reviewed", "", `- 🔀 [Theirs](${url(3)})`]);
  });

  it("HIS-03: ⌘K's Copy this week copies on History this week's list under the saved filter, once per pick, and nothing from an earlier week", async () => {
    const older = merged(2, "Older", { mergedAt: ago(20 * 24 * HOUR) });
    const a = await app({ has: { history: { merged: [merged(1, "Fix rounding", { labels: ["bug"] }), older], reviewed: [reviewed(3, "Theirs")] } } });
    await a.calls.setHistoryFilter({ filter: ["reviewed"] });
    await a.poll();
    const picked = copyParams("copyWeek");
    expect(a.pick(picked)).toEqual({
      tab: "history",
      text: ["## Finished", "", `- 🐞 [Fix rounding](${url(1)})`, "", "## Reviewed", "", `- 🔀 [Theirs](${url(3)})`].join("\n"),
      said: "Copied 2 links from This week",
    });
    expect(a.pick(picked)).toBeNull();
    const quiet = await app({ has: { history: { merged: [older] } } });
    expect(quiet.pick(copyParams("copyWeek"))).toEqual({ tab: "history", text: "", said: "Nothing finished this week" });
  });

  it("HIS-03, HIS-04: each list goes by kind, epics first and PRs of no kind last, newest first within a kind; issues closed as not planned are left out", async () => {
    const prs: [number, string, string[]?][] = [
      [1, "Plain PR"],
      [2, "fix: rounding"],
      [4, "chore: bump deps"],
      [5, "[WIP] Newer feature", ["enhancement"]],
      [9, "Older feature", ["enhancement"]],
    ];
    const issues: [number, string, Record<string, unknown>][] = [
      [3, "Spike", { type: "Spike" }],
      [6, "Plain issue", {}],
      [7, "Debt", { type: "Debt" }],
      [8, "Epic", { type: "Epic" }],
      [10, "Dropped", { notPlanned: true }],
    ];
    const a = await app({
      has: { history: { merged: prs.map(([n, title, labels = []]) => merged(n, title, { labels })), closed: issues.map(([n, title, fields]) => closedIssue(n, title, fields)) } },
    });
    expect(copied(a)).toEqual([
      `- 🏔️ [Epic](${url(8, "issues")})`,
      `- 🚀 [\\[WIP\\] Newer feature](${url(5)})`,
      `- 🚀 [Older feature](${url(9)})`,
      `- 🐞 [fix: rounding](${url(2)})`,
      `- 🧾 [Debt](${url(7, "issues")})`,
      `- 🔧 [chore: bump deps](${url(4)})`,
      `- [Spike](${url(3, "issues")})`,
      `- [Plain issue](${url(6, "issues")})`,
      `- 🔀 [Plain PR](${url(1)})`,
    ]);
  });

  it("HIS-04: the kind is the issue type's, else the labels' (bug before epic before feature before debt before task), else the title's; never a guess from a mention", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["🐞", { type: "Bug", labels: ["enhancement"], title: "feat: x" }],
      ["", { type: "Research / Spike", labels: ["bug"] }],
      ["🐞", { labels: ["chore", "enhancement", "kind/bug", "epic"] }],
      ["🏔️", { labels: ["enhancement", "epic"] }],
      ["🚀", { labels: ["tech debt", "Enhancement"] }],
      ["🧾", { labels: ["chore", "refactor"] }],
      ["🐞", { labels: ["help wanted"], title: "fix(api)!: drop v1" }],
      ["🔀", { labels: ["not a bug", "debug", "feature-flag"], title: "Make the fix: part two" }],
    ];
    const a = await app({ has: { history: { closed: cases.map(([, fields], n) => closedIssueModel(key(n + 1), ago(1000), { title: `t${n}`, url: url(n + 1, "issues"), ...fields })) } } });
    const lines = copied(a);
    const mark = (n: number) =>
      lines
        .find((line) => line.endsWith(`/${n + 1})`))!
        .split("[")[0]
        .slice(2)
        .trim();
    expect(cases.map((_, n) => mark(n))).toEqual(cases.map(([mark]) => (mark === "🔀" ? "" : mark)));
  });

  it("HIS-05: a PR of mine someone else merged says who on its card, and its copied line is as any other", async () => {
    const a = await app({ has: { history: { merged: [merged(1, "Retry webhooks", { mergedBy: dave })] } } });
    const [card] = weeks(a)[0].done;
    expect([cardWhen(card), copied(a)]).toEqual(["merged 0m ago by dave", [`- 🔀 [Retry webhooks](${url(1)})`]]);
  });
});

describe("unread notes", () => {
  // Two PRs of mine dave merged, unread.
  const twoMerged = (): Partial<MockHas> => ({ live: { ended: [1, 2].map((number) => endedModel(key(number), dave, { id: `PR_${number}`, mergedAt: ago(HOUR), closedAt: ago(HOUR) })) } });

  it("HIS-07: notes sit at the top of History with a dot on its tab until each is Got it or all are marked read", async () => {
    const a = await app({ has: twoMerged() });
    expect(a.screen().notes.length).toBe(2);
    const on = () => a.actions.itemActions(a.view(), a.sessions());
    await a.tap(() => on().act(a.screen().notes[0], "got_it"));
    expect(a.screen().notes.length).toBe(1);
    await a.tap(() => on().gotItAll(a.screen().notes));
    expect(a.screen().notes.length).toBe(0);
  });

  it("HIS-08: History is calm only once a refresh confirmed nothing finished and nothing unread", async () => {
    const empty = await app({ has: {} });
    expect(empty.screen(true).calm.history).toBe(false);
    expect(empty.screen().calm.history).toBe(true);
    const noted = await app({ has: twoMerged() });
    expect(noted.screen().calm.history).toBe(false);
  });
});
