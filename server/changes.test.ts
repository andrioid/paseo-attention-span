import { describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../shared/attention";
import { changeText } from "../shared/changes";
import { changeModel, closedIssueModel, endedModel, issueModel, mergedChangeModel, personAt } from "../shared/test-builders";
import type { EndedChange, EndedIssue, Hands, Reopening } from "./model";
import type { Source } from "./source";
import { finished, notes, now, type OnMock, onMock, settle, START } from "./test-harness";

// Changed by others, as the screen shows it: what someone else did to my work, found by refreshes of the mock GitHub, said
// in History until Got it or an archive, kept over a restart, and asked of GitHub no more than it needs [HIS-06, HIS-07].

const NOW = new Date(START);
const DAY = 86_400_000;
const hoursAgo = (hours: number) => new Date(START - hours * 3_600_000).toISOString();
const who = (login: string | null) => (login ? personAt(login) : null);
const me = personAt("me");
const key = (number: number) => `acme/shop#${number}`;

type Event = Hands["events"][number];
const assigned = (assignee: string, actor: string | null, hours: number): Event => ({ kind: "assigned", at: hoursAgo(hours), by: who(actor), who: who(assignee) });
const unassigned = (assignee: string, actor: string | null, hours: number): Event => ({ ...assigned(assignee, actor, hours), kind: "unassigned" });

// Who has #7 now, and who gave it to or took it from whom lately, as GitHub answers a lookup.
const PR = "PR_7";
const ISSUE = "I_8";
function hands(kind: Hands["kind"], assignees: string[], events: Event[], state: Hands["state"] = "open"): Hands {
  const number = kind === "pr" ? 7 : 8;
  return {
    id: kind === "pr" ? PR : ISSUE,
    kind,
    key: key(number),
    repo: "acme/shop",
    number,
    title: "Work",
    url: `https://github.com/acme/shop/${number}`,
    state,
    assignees: assignees.map((login) => personAt(login)),
    events,
  };
}
// An open PR of mine, #7 unless said, assigned as said.
const openPr = (assignees: string[] = [], number = 7) => changeModel(key(number), me, { id: `PR_${number}`, assignees: assignees.map((login) => personAt(login)) });
const assignedIssue = () => issueModel(key(8), { id: ISSUE });
// A PR of mine dave merged 2h ago, unless `fields` says otherwise; closed unmerged by `by`.
const mergedPr = (number: number, fields: Partial<EndedChange> = {}): EndedChange =>
  endedModel(key(number), personAt("dave"), { id: `PR_${number}`, title: "Retry webhooks", mergedAt: hoursAgo(2), closedAt: hoursAgo(2), ...fields });
const closedPr = (number: number, by: string | null, fields: Partial<EndedChange> = {}) => mergedPr(number, { merged: false, mergedAt: null, by: who(by), ...fields });
// An issue assigned to me that alice closed 6h ago as completed, unless `fields` says otherwise.
const closedIssue = (fields: Partial<EndedIssue> = {}): EndedIssue => ({
  id: "I_11",
  key: key(11),
  repo: "acme/shop",
  number: 11,
  title: "Export fails",
  url: "https://github.com/acme/shop/issues/11",
  closedAt: hoursAgo(6),
  by: personAt("alice"),
  reason: "completed",
  ...fields,
});
const reopening = (fields: Partial<Reopening> = {}): Reopening => ({ id: "PR_9", title: "Retry webhooks", state: "open", reopened: { by: personAt("bob"), at: hoursAgo(1) }, ...fields });

// What Changed by others says, newest first, in its words.
const said = (view: AttentionView) => notes(view).map((note) => changeText(note.change!, NOW));
const handedOff = (view: AttentionView) => view.history.filter((item) => item.section === "handed_off").map((item) => [item.number, item.change?.kind]);
const gotIt = (h: OnMock, view: AttentionView) =>
  h.service.gotIt(
    notes(view).map((note) => note.change!.id),
    true,
  );
// What GitHub is asked to look up, by id, for who has what or whether it's reopened.
const watched = (h: OnMock) => {
  const source = h.mock.source as Required<Pick<Source, "hands" | "reopenings">>;
  return { hands: vi.spyOn(source, "hands"), reopenings: vi.spyOn(source, "reopenings") };
};
const askedAbout = (spy: { mock: { calls: [string[], ...unknown[]][] } }, id: string) => spy.mock.calls.filter(([ids]) => ids.includes(id)).length;

describe("who took my work out of my hands", () => {
  // What Changed by others says once GitHub answers who has my PR, assigned as `assignees` say, or my issue once it left my
  // list.
  async function handedNotes(subject: Hands) {
    const h = await onMock(subject.kind === "pr" ? {} : { assigned: [assignedIssue()] });
    h.mock.has.hands = { [subject.id]: subject };
    return said(await h.refresh(subject.kind === "pr" ? { mine: [openPr(subject.assignees.map(({ login }) => login))] } : {}));
  }

  it.each([
    ["someone who unassigns me and assigns themselves took over", hands("pr", ["phil"], [assigned("me", "me", 30), unassigned("me", "phil", 5), assigned("phil", "phil", 5)]), "phil took over 5h ago"],
    [
      "someone who moves it to a third person handed it over, and who took me off is named",
      hands("issue", ["carol"], [assigned("me", "me", 30), assigned("carol", "dave", 6), unassigned("me", "alice", 5)]),
      "alice handed it to carol 5h ago",
    ],
    ["my PR with nobody on it, assigned to another, was handed over by whoever assigned them", hands("pr", ["carol"], [assigned("carol", "dave", 3)]), "dave handed it to carol 3h ago"],
    ["an issue I'm taken off with nobody on it says who unassigned me", hands("issue", [], [assigned("me", "me", 30), unassigned("me", "bob", 72)]), "bob unassigned you 3d ago"],
    ["nobody is named when it isn't said who", hands("issue", [], [unassigned("me", null, 1)]), "unassigned you 1h ago"],
    [
      "a PR I took myself off is mine until someone takes it, who's named, when they took it",
      hands("pr", ["carol"], [assigned("me", "me", 50), unassigned("me", "me", 40), assigned("carol", "carol", 3)]),
      "carol took over 3h ago",
    ],
    ["an earlier removal by another isn't who took it", hands("pr", ["carol"], [unassigned("me", "dave", 40), assigned("carol", "carol", 3)]), "carol took over 3h ago"],
    [
      "a removal from an earlier round doesn't name who took it this time",
      hands("issue", ["carol"], [unassigned("me", "dave", 90), assigned("me", "me", 60), unassigned("me", "alice", 4), assigned("carol", "alice", 4)]),
      "alice handed it to carol 4h ago",
    ],
  ])("HIS-07: %s", async (_what, subject, note) => {
    expect(await handedNotes(subject)).toEqual([note]);
  });

  it.each([
    ["my own doing", hands("pr", ["carol"], [unassigned("me", "me", 2), assigned("carol", "me", 2)])],
    ["work still mine", hands("pr", ["me", "carol"], [assigned("carol", "dave", 2)])],
    ["a PR of mine nobody has", hands("pr", [], [unassigned("me", "dave", 2)])],
    ["an issue that left my list without my being taken off it", hands("issue", [], [])],
    ["an issue closed by now", hands("issue", [], [unassigned("me", "bob", 2)], "closed")],
  ])("HIS-07: says nothing for %s", async (_what, subject) => {
    expect(await handedNotes(subject)).toEqual([]);
  });

  it("HIS-07, GH-01: who has my PR is asked once for each change of hands, and the next one is said too", async () => {
    const h = await onMock({});
    const asked = watched(h).hands;
    h.mock.has.hands = { [PR]: hands("pr", ["carol"], [assigned("carol", "dave", 3)]) };
    for (let i = 0; i < 3; i++) expect(said(await h.refresh({ mine: [openPr(["carol"])] }))).toEqual(["dave handed it to carol 3h ago"]);
    expect(askedAbout(asked, PR)).toBeLessThanOrEqual(1);
    h.mock.has.hands = { [PR]: hands("pr", ["erin"], [assigned("carol", "dave", 3), assigned("erin", "erin", 1)]) };
    expect(said(await h.refresh({ mine: [openPr(["erin"])] }))).toEqual(["erin took over 1h ago", "dave handed it to carol 3h ago"]);
  });

  it("HIS-07: a note stays over a restart, and an issue that left my list while it couldn't be looked up is checked again after one", async () => {
    const h = await onMock({ assigned: [assignedIssue()] });
    h.mock.has.hands = { [PR]: hands("pr", ["phil"], [unassigned("me", "phil", 5), assigned("phil", "phil", 5)]) };
    h.mock.has.unreadable = [ISSUE];
    expect(said(await h.refresh({ mine: [openPr(["phil"])] }))).toEqual(["phil took over 5h ago"]);
    expect(said(await h.again())).toEqual(["phil took over 5h ago"]);

    const later = await onMock({ mine: [openPr(["phil"])] }, { state: JSON.parse(JSON.stringify(h.saved.at(-1))) });
    later.mock.has.hands = { [ISSUE]: hands("issue", [], [unassigned("me", "bob", 1)]) };
    expect(said(await later.refresh({ mine: [openPr(["phil"])] }))).toEqual(["bob unassigned you 1h ago", "phil took over 5h ago"]);
  });
});

describe("my work others ended", () => {
  it("HIS-07: a merge or a close by someone else is a note; my own isn't", async () => {
    const h = await onMock({});
    const ended = [mergedPr(1), mergedPr(2, { by: personAt("Me") }), closedPr(3, "alice", { closedAt: hoursAgo(3) }), closedPr(4, "me")];
    expect(said(await h.refresh({ ended }))).toEqual(["merged by dave 2h ago", "closed by alice 3h ago, not merged"]);
  });

  it("HIS-07: an issue assigned to me someone else closed is a note, completed or not planned; my own close isn't", async () => {
    const h = await onMock({});
    const endedIssues = [
      closedIssue(),
      closedIssue({ id: "I_12", key: key(12), number: 12, reason: "not_planned", closedAt: hoursAgo(7) }),
      closedIssue({ id: "I_13", key: key(13), number: 13, by: me }),
    ];
    expect(said(await h.refresh({ endedIssues }))).toEqual(["closed by alice 6h ago as completed", "closed by alice 7h ago as not planned"]);
  });

  it.each([
    ["handed over before it ended is a handover, not a merge", 5, ["carol took over 5h ago"]],
    ["assigned after it ended is still my merge", 1, ["merged by carol 2h ago"]],
    ["someone else has, not looked up yet, waits a refresh", null, []],
  ])("HIS-07: a PR of mine %s", async (_what, hours, note) => {
    const h = await onMock({});
    if (hours === null) h.mock.has.unreadable = ["PR_1"];
    else h.mock.has.hands = { PR_1: { ...hands("pr", ["carol"], [assigned("carol", "carol", hours)], "merged"), id: "PR_1", key: key(1), number: 1 } };
    expect(said(await h.refresh({ ended: [mergedPr(1, { assignees: [personAt("carol")], by: personAt("carol") })] }))).toEqual(note);
  });

  it("HIS-07: a merge or issue close someone else did fills its week at once, in the finished words, and once History has it, it's there once", async () => {
    const h = await onMock({});
    const view = await h.refresh({ ended: [mergedPr(1)], endedIssues: [closedIssue({ reason: "not_planned" })] });
    expect(view.history.filter((item) => item.section === "done").map((item) => [item.number, item.mergedBy, item.closedBy, item.notPlanned])).toEqual([
      [1, "dave", undefined, undefined],
      [11, undefined, "alice", true],
    ]);
    h.mock.has.history = { merged: [mergedChangeModel(key(1), hoursAgo(2), { mergedBy: personAt("dave") })], closed: [closedIssueModel(key(11), hoursAgo(6))] };
    expect(finished(await h.service.get("history")).toSorted()).toEqual([key(1), key(11)]);
  });

  it("ATT-22, FRESH-03: my own unmerged closes and my merged PRs, with their branch, are finished work for Wrap up; others' closes aren't", async () => {
    const h = await onMock({});
    const view = await h.refresh({ ended: [closedPr(1, "me", { head: "spike" }), closedPr(2, "alice"), mergedPr(3), mergedPr(4, { by: personAt("ME") })] });
    expect(view.ownClosed?.map((item) => [item.number, item.closedUnmerged, item.mergedBy, item.target.headRefName])).toEqual([
      [1, true, undefined, "spike"],
      [3, undefined, "dave", undefined],
      [4, undefined, undefined, undefined],
    ]);
  });
});

describe("reopened by others", () => {
  // A PR of mine alice closed 2h ago, seen closed.
  async function seenClosed() {
    const h = await onMock({});
    expect(said(await h.refresh({ ended: [closedPr(9, "alice")] }))).toEqual(["closed by alice 2h ago, not merged"]);
    return h;
  }

  it("HIS-07: a PR seen closed and reopened by someone else has a note in its close's place, once it can be looked up", async () => {
    const h = await seenClosed();
    h.mock.has.unreadable = ["PR_9"];
    expect(said(await h.refresh({}))).toEqual(["closed by alice 2h ago, not merged"]);
    h.mock.has.unreadable = [];
    h.mock.has.reopenings = { PR_9: reopening({ state: "closed", reopened: null }) };
    expect(said(await h.refresh({}))).toEqual(["closed by alice 2h ago, not merged"]);
    h.mock.has.reopenings = { PR_9: reopening() };
    expect(said(await h.refresh({}))).toEqual(["reopened by bob 1h ago"]);
    expect(said(await h.refresh({}))).toEqual(["reopened by bob 1h ago"]);
  });

  it("HIS-07: my own reopen is no note, and the close it undid leaves its week", async () => {
    const h = await seenClosed();
    await gotIt(h, await now(h.service));
    expect(handedOff(await now(h.service))).toEqual([[9, "closed"]]);
    h.mock.has.reopenings = { PR_9: reopening({ reopened: { by: me, at: hoursAgo(1) } }) };
    const view = await h.refresh({});
    expect([said(view), handedOff(view)]).toEqual([[], []]);
  });

  it("HIS-07, GH-01: one still listed closed, merged since, or closed before the window isn't asked about again", async () => {
    const listed = await seenClosed();
    const asked = watched(listed).reopenings;
    await listed.refresh({ ended: [closedPr(9, "alice")] });
    expect(askedAbout(asked, "PR_9")).toBe(0);

    const merged = await seenClosed();
    const mergedAsked = watched(merged).reopenings;
    merged.mock.has.reopenings = { PR_9: reopening({ state: "merged", reopened: null }) };
    for (let i = 0; i < 3; i++) await merged.refresh({});
    expect(askedAbout(mergedAsked, "PR_9")).toBeLessThanOrEqual(1);

    const old = await seenClosed();
    const oldAsked = watched(old).reopenings;
    old.mock.has.reopenings = { PR_9: reopening({ state: "closed", reopened: null }) };
    old.jump(40 * DAY);
    for (let i = 0; i < 3; i++) await old.refresh({});
    expect(askedAbout(oldAsked, "PR_9")).toBeLessThanOrEqual(1);
  });
});

describe("keeping and clearing", () => {
  it("HIS-07: catches up only within mentionDays, says each once however often it's seen, and Got it sticks over refreshes and a restart", async () => {
    const h = await onMock({});
    const ended = [mergedPr(1), mergedPr(9, { mergedAt: hoursAgo(24 * 40), closedAt: hoursAgo(24 * 40) })];
    expect(said(await h.refresh({ ended }))).toEqual(["merged by dave 2h ago"]);
    expect(said(await h.refresh({ ended }))).toEqual(["merged by dave 2h ago"]);
    expect(said(await gotIt(h, await now(h.service)))).toEqual([]);
    expect(said(await h.refresh({ ended }))).toEqual([]);
    expect(said(await h.again())).toEqual([]);
  });

  it("HIS-07: a Got it taken back while a refresh ran stays taken back", async () => {
    const h = await onMock({});
    const view = await h.refresh({ ended: [mergedPr(1)] });
    await gotIt(h, view);
    const held = h.mock.hold("live");
    const refreshing = h.refresh({ ended: [mergedPr(1)] });
    await settle();
    await h.service.gotIt(
      notes(view).map((note) => note.change!.id),
      false,
    );
    held.release();
    expect(said(await refreshing)).toEqual(["merged by dave 2h ago"]);
  });

  it("HIS-07: a note leaves the unread ones once older than mentionDays", async () => {
    const h = await onMock({}, { config: { mentionDays: 2 } });
    expect(said(await h.refresh({ ended: [mergedPr(1)] }))).toEqual(["merged by dave 2h ago"]);
    h.jump(2 * DAY);
    expect(said(await now(h.service))).toEqual([]);
  });

  it("HIS-07: unread notes sit in History with Got it, count for nothing and never touch Doing; cleared, a merge is the week's finished work, the rest are under their week", async () => {
    const h = await onMock({});
    h.mock.has.hands = { [PR]: hands("pr", ["carol"], [assigned("carol", "carol", 5)]) };
    const view = await h.refresh({ mine: [openPr(["carol"])], ended: [mergedPr(1), closedPr(3, "alice", { closedAt: hoursAgo(30) })] });
    expect([view.doing, view.count]).toEqual([[], 0]);
    expect(notes(view).map((item) => [item.change?.kind, item.actions])).toEqual([
      ["merged", ["got_it"]],
      ["took_over", ["got_it"]],
      ["closed", ["got_it"]],
    ]);
    const cleared = await gotIt(h, view);
    expect(notes(cleared)).toEqual([]);
    expect(finished(cleared)).toEqual([key(1)]);
    expect(handedOff(cleared)).toEqual([
      [7, "took_over"],
      [3, "closed"],
    ]);
  });

  it("HIS-06, HIS-07: a handover not cleared goes once the work is mine again; cleared, it stays in its week, and a later merge by another is a merge", async () => {
    const takenBack = async (clear: boolean) => {
      const h = await onMock({});
      h.mock.has.hands = { [PR]: hands("pr", ["carol"], [assigned("carol", "carol", 5)]) };
      const view = await h.refresh({ mine: [openPr(["carol"])] });
      expect(said(view)).toEqual(["carol took over 5h ago"]);
      if (clear) await gotIt(h, view);
      return [h, await h.refresh({ mine: [openPr(["me"])] })] as const;
    };
    const [, back] = await takenBack(false);
    expect([said(back), handedOff(back)]).toEqual([[], []]);
    const [h, kept] = await takenBack(true);
    expect([said(kept), handedOff(kept)]).toEqual([[], [[7, "took_over"]]]);
    expect(said(await h.refresh({ ended: [mergedPr(7, { mergedAt: hoursAgo(1), closedAt: hoursAgo(1) })] }))).toEqual(["merged by dave 1h ago"]);
  });

  it("HIS-06: work out of my hands isn't my finished work, nor listed under the finished issue it closed", async () => {
    const h = await onMock({});
    h.mock.has.hands = { [PR]: hands("pr", ["carol"], [assigned("carol", "carol", 5)]) };
    await h.refresh({ mine: [openPr(["carol"])] });
    await h.refresh({ ended: [mergedPr(7, { assignees: [personAt("carol")], by: personAt("carol"), mergedAt: hoursAgo(1), closedAt: hoursAgo(1) })] });
    h.mock.has.history = { merged: [mergedChangeModel(key(7), hoursAgo(1), { linked: [key(40)] })], closed: [closedIssueModel(key(40), hoursAgo(1))] };
    const view = await h.service.get("history");
    expect(finished(view)).toEqual([key(40)]);
    expect(view.history.find((item) => item.number === 40)?.children).toEqual([]);
  });
});

describe("archiving", () => {
  it("ATT-22: an archive clears exactly the notes on its work", async () => {
    const h = await onMock({});
    await h.refresh({ ended: [mergedPr(1), mergedPr(2, { mergedAt: hoursAgo(3), closedAt: hoursAgo(3) })], endedIssues: [closedIssue()] });
    expect(said(await h.service.acknowledge([key(1)]))).toEqual(["merged by dave 3h ago", "closed by alice 6h ago as completed"]);
    expect(said(await h.service.acknowledge([key(999)]))).toEqual(["merged by dave 3h ago", "closed by alice 6h ago as completed"]);
  });

  it("HIS-07, ATT-22: an archive in Paseo leaves what others did after it unread", async () => {
    const h = await onMock({});
    await h.refresh({ ended: [mergedPr(1)] });
    expect(said(await h.service.acknowledge([key(1)], hoursAgo(3)))).toEqual(["merged by dave 2h ago"]);
    expect(said(await h.service.acknowledge([key(1)], hoursAgo(2)))).toEqual([]);
  });
});
