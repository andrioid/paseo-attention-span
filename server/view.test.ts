import { describe, expect, it } from "vitest";
import { type AttentionView, type Item, liftActive } from "../shared/attention";
import { cardWhen } from "../shared/item-view";
import { agent, changeModel, closedIssueModel, conversationModel, issueModel, messageModel, personAt } from "../shared/test-builders";
import type { Change, Message, Person } from "./model";
import type { Change as Did } from "./source-feeds";
import { SETTLE_MS } from "./view";
import type { MockHas } from "./mock/source";
import { doing, finished, now, type OnMock, onMock, START } from "./test-harness";

// The screen as the service shows it after taps and refreshes of the mock GitHub: what's dismissed, how Waiting is grouped,
// what I just did until GitHub has it, and History's weeks.

const REPO = "acme/shop";
const key = (number: number) => `${REPO}#${number}`;
const daysAgo = (days: number) => new Date(START - days * 86_400_000).toISOString();
const [me, alice, bob] = [personAt("me"), personAt("alice"), personAt("bob")];
const team: Person = { ...personAt("acme/frontend"), kind: "team" };
const copilot: Person = { ...personAt("copilot"), kind: "bot" };

const pushed = (days: number) => ({ lastCommitAt: daysAgo(days), pushedAt: daysAgo(days) });
// A PR of mine, nobody asked, pushed a day ago, passing unless `checks` says, unless `fields` says otherwise.
const pr = (number: number, fields: Partial<Change> = {}, checks: Change["checks"] = "passing"): Change =>
  changeModel(key(number), me, {
    id: `PR_${number}`,
    title: `PR ${number}`,
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    headCommit: `oid${number}`,
    decision: "undecided",
    ...pushed(1),
    checks,
    ...fields,
  });
const asking = (...who: Person[]) => ({ requested: who });
let comments = 0;
const comment = (author: Person, body: string, days: number, fields: Partial<Message> = {}) => messageModel(author, body, daysAgo(days), { id: `IC_${++comments}`, ...fields });
// alice's issue, where these are the last comments.
const thread = (number: number, messages: Message[]) =>
  conversationModel(key(number), alice, messages, { title: `Issue ${number}`, opening: { author: alice, body: "", createdAt: daysAgo(20), mention: null } });
// My question there tagging `who`, `days` ago.
const asked = (number: number, days: number, ...who: Person[]) => thread(number, [comment(me, "which one?", days, { tags: who })]);
const issue = (number: number, fields = {}) => issueModel(key(number), { id: `I_${number}`, title: `Issue ${number}`, ...fields });

const numbers = (items: { number: number }[]) => items.map((item) => item.number);
const cards = (view: AttentionView) => view.doing.flatMap((section) => section.items);
const card = (view: AttentionView, number: number) => cards(view).find((item) => item.number === number)!;
const groups = (view: AttentionView) => view.waiting.map((group) => [group.who?.login ?? null, numbers(group.items)]);
// The screen once GitHub has `live`.
const shown = async (live: MockHas["live"]) => now((await onMock(live)).service);
const done = (view: AttentionView, number: number) => view.history.find((item) => item.section === "done" && item.number === number);

describe("dismissed", () => {
  it("ATT-08: a card stays hidden, counted as dismissed, until someone else acts on it or its reason changes", async () => {
    const failing = (fields = {}) => pr(1, fields, "failing");
    const h = await onMock({ mine: [failing()] });
    await h.service.dismiss(key(1));
    expect(await h.refresh({ mine: [failing()] })).toMatchObject({ count: 0, doing: [], dismissed: { doing: 1, waiting: 0 } });
    expect(doing(await h.refresh({ mine: [failing({ comments: [comment(alice, "flaky?", 0.1)] })] }))).toEqual([key(1)]);
    await h.service.dismiss(key(1));
    expect((await h.refresh({ mine: [pr(1, { decision: "approved" })] })).doing.map((section) => section.id)).toEqual(["ready"]);
  });

  it("ATT-08, WAI-01: a dismissed wait stays hidden until I push to it", async () => {
    const h = await onMock({ mine: [pr(1, { ...asking(bob), ...pushed(2) })] });
    await h.service.dismiss(key(1));
    expect(await h.refresh({ mine: [pr(1, { ...asking(bob), ...pushed(2) })] })).toMatchObject({ waiting: [], dismissed: { doing: 0, waiting: 1 } });
    expect(groups(await h.refresh({ mine: [pr(1, { ...asking(bob), ...pushed(0.5) })] }))).toEqual([["bob", [1]]]);
  });

  it("ATT-08, PRS-15: each tab counts its own; my Doing PR that waits on whom I asked counts in both and leaves both; Waiting's Show again brings back Waiting's", async () => {
    const h = await onMock({ mine: [pr(1, {}, "failing"), pr(2, { decision: "approved", ...asking(bob) })], involved: [asked(70, 1)] });
    for (const number of [1, 2, 70]) await h.service.dismiss(key(number));
    const view = await h.refresh({ mine: [pr(1, {}, "failing"), pr(2, { decision: "approved", ...asking(bob) })], involved: [asked(70, 1)] });
    expect([view.dismissed, doing(view), view.waiting]).toEqual([{ doing: 2, waiting: 2 }, [], []]);
    const back = await h.service.restoreDismissed("waiting");
    expect([back.dismissed, doing(back), groups(back)]).toEqual([
      { doing: 1, waiting: 0 },
      [key(2)],
      [
        ["bob", [2]],
        [null, [70]],
      ],
    ]);
  });

  it("ATT-09: Doing counts what it shows; Waiting and History have their own lists", async () => {
    const mention = thread(80, [comment(alice, "@me which one?", 0.5)]);
    const h = await onMock({ mine: [pr(1, { draft: true }), pr(2, asking(bob), "pending")], mentions: [mention] });
    h.mock.has.history = { closed: [closedIssueModel(key(90), daysAgo(1))] };
    const view = await h.service.get("history");
    expect(view.count).toBe(2);
    expect(view.doing.map((section) => section.title)).toEqual(["Waiting for your reply", "In progress"]);
    expect(groups(view)).toEqual([["bob", [2]]]);
    expect(finished(view)).toEqual([key(90)]);
  });
});

describe("Waiting", () => {
  it("WAI-01: groups by whom it waits on, whoever blocks the most first, ties by longest wait, each one's work oldest first, the rest last", async () => {
    const view = await shown({ mine: [pr(1, { ...asking(bob), ...pushed(2) }), pr(4, { ...asking(team), ...pushed(1) })], involved: [asked(70, 3, alice, bob), asked(71, 4)] });
    expect(groups(view)).toEqual([
      ["bob", [70, 1]],
      ["alice", [70]],
      ["acme/frontend", [4]],
      [null, [71]],
    ]);
  });

  it("WAI-01, WAI-03: bots come after people, however much they block; a login requested as a bot anywhere is a bot, where only tagged too", async () => {
    const view = await shown({ mine: [pr(1, { ...asking(copilot), ...pushed(2) }), pr(2, { ...asking(copilot), ...pushed(1.5) }), pr(3, asking(bob))], involved: [asked(70, 3, personAt("copilot"))] });
    expect(groups(view)).toEqual([
      ["bob", [3]],
      ["copilot", [70, 1, 2]],
    ]);
    expect(view.waiting[1].who).toMatchObject({ login: "copilot", bot: true });
  });

  it("WAI-01: someone tagged by another spelling of their name is one person; a team is apart from a person of its name", async () => {
    const view = await shown({ mine: [pr(1, { ...asking(alice), ...pushed(2) }), pr(2, asking({ ...personAt("alice"), kind: "team" }))], involved: [asked(70, 3, personAt("Alice"))] });
    expect(view.waiting.map((group) => [group.who?.login.toLowerCase(), group.who?.team, numbers(group.items)])).toEqual([
      ["alice", false, [70, 1]],
      ["alice", true, [2]],
    ]);
  });

  it("WAI-01, PRS-15: my PR in Doing that waits on whom I asked is in Waiting too, mixed in by wait, and counts once in Doing", async () => {
    const view = await shown({ mine: [pr(1, { decision: "approved", ...asking(bob), ...pushed(5) }), pr(2, { ...asking(bob), ...pushed(1) })] });
    expect([view.count, groups(view)]).toEqual([1, [["bob", [1, 2]]]]);
  });

  it("WAI-01: on screen, work with a session that needs me leads, then one that's working; a seen, finished one stays put", async () => {
    const h = await onMock({ mine: [1, 2, 3, 4].map((number) => pr(number, { ...asking(bob), ...pushed(5 - number) })) });
    const [group] = (await h.service.get(undefined, true)).waiting;
    const agents = [agent("b", key(2)), agent("c", key(3), { status: "running" }), agent("d", key(4), { requiresAttention: true })];
    expect(numbers(liftActive(group.items, agents))).toEqual([4, 3, 1, 2]);
  });
});

describe("what I just did", () => {
  // A tap on `number`'s card that the mock GitHub does, as the plugin's server would ask it.
  const tap = async (h: OnMock, number: number, does: (target: Item["target"]) => Promise<void>, change: Did) => {
    const shown = cards(await h.service.get(undefined, true)).find((item) => item.number === number);
    return h.service.act(key(number), () => does(shown?.target ?? { repo: REPO, number, kind: "issue", title: `Issue ${number}`, url: "u" }), change);
  };
  const source = (h: OnMock) => h.mock.source as Required<typeof h.mock.source>;

  it("FRESH-02: a merge leaves Doing and shows in History at once, and once History has it, it isn't there twice", async () => {
    const h = await onMock({ mine: [pr(1, { decision: "approved" }), pr(2, {}, "failing")] });
    const merged = await tap(h, 1, (target) => source(h).merge(target), { kind: "finished" });
    expect([doing(merged), done(merged, 1)?.closedAt]).toEqual([[key(2)], new Date(START).toISOString()]);
    await h.advance(SETTLE_MS);
    expect(finished(await h.service.get(undefined, true))).toEqual([key(1)]);
  });

  it("FRESH-02: a merge History already lists under its issue isn't shown twice", async () => {
    const h = await onMock({ mine: [pr(1, { decision: "approved", linkedIssues: [{ key: key(50), repo: REPO, number: 50, title: "Issue 50", url: "u" }] })] });
    await tap(h, 50, (target) => source(h).merge({ ...target, number: 1 }), { kind: "finished" });
    h.mock.has.history = { ...h.mock.has.history, closed: [closedIssueModel(key(50), daysAgo(0))] };
    const view = await h.service.get("history");
    expect(view.history.map((item) => [item.number, numbers(item.children)])).toEqual([[50, [1]]]);
  });

  it("FRESH-02, HIS-04, NXT-15: until History is fetched, an issue keeps the kind Next up showed, a PR's title prefix tells, and not planned is said once, in its line", async () => {
    const h = await onMock({ mine: [pr(1, { title: "feat: export", decision: "approved" })], assigned: [issue(8, { type: "Bug" }), issue(9)] });
    const { assigned } = await h.service.get(undefined, true);
    await tap(h, 1, (target) => source(h).merge(target), { kind: "finished" });
    await tap(h, 8, (target) => source(h).closeIssue(target, "completed"), { kind: "finished" });
    const view = await tap(h, 9, (target) => source(h).closeIssue(target, "not_planned"), { kind: "finished", notPlanned: true });
    expect(done(view, 1)?.chips.map((chip) => chip.text)).toEqual(["feature"]);
    expect(done(view, 8)?.work).toEqual(assigned.find((one) => one.number === 8)!.work);
    expect(done(view, 9)?.chips).toEqual([]);
    expect(cardWhen(done(view, 9)!, new Date(START))).toMatch(/ as not planned$/);
  });

  it("FRESH-02: a closed item leaves every list; claim and unclaim move the issue", async () => {
    const h = await onMock({ mine: [pr(1, { draft: true })], assigned: [issue(8)], unclaimed: [issue(9), issue(10)] });
    await tap(h, 1, (target) => source(h).close(target), { kind: "gone" });
    await tap(h, 8, (target) => source(h).unclaim(target), { kind: "unclaimed" });
    await tap(h, 9, (target) => source(h).claim(target), { kind: "claimed" });
    const view = await tap(h, 10, (target) => source(h).closeIssue(target, "completed"), { kind: "gone" });
    expect([doing(view), numbers(view.assigned), numbers(view.unclaimed)]).toEqual([[], [9], [8]]);
  });

  it("FRESH-02: one whose outcome is uncertain keeps its card in place with a chip, once however often it's tapped", async () => {
    const h = await onMock({ mine: [pr(1, {}, "failing")] });
    const rerunning: Did = { kind: "chip", chip: { text: "rerunning", tone: "neutral" } };
    await tap(h, 1, (target) => source(h).rerunFailed(target, []), rerunning);
    const view = await tap(h, 1, (target) => source(h).rerunFailed(target, []), rerunning);
    expect([card(view, 1).section, card(view, 1).chips.filter((chip) => chip.text === "rerunning")]).toEqual(["ci", [rerunning.chip]]);
  });
});

describe("History's weeks", () => {
  it("HIS-01: a fetch from before a new week began shows only the weeks it is now, in the device's time zone", async () => {
    const h = await onMock({}, { config: { historyWeeks: 1 } });
    h.mock.has.history = { closed: [closedIssueModel(key(1), "2026-11-09T02:00:00Z"), closedIssueModel(key(2), "2026-11-15T16:00:00Z")] };
    await h.service.get("history");
    // Monday 01:00 in Tokyo, a new week; still Sunday in UTC.
    h.jump(Date.parse("2026-11-15T16:00:00Z") - START);
    const shown = async (timeZone: string) => numbers((await h.service.get(undefined, true, timeZone)).history);
    expect(await shown("Asia/Tokyo")).toEqual([2]);
    expect(await shown("UTC")).toEqual([2, 1]);
  });
});
