import { describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { changeModel, conversationModel, issue, personAt } from "../shared/test-builders";
import type { Change as ChangeModel, Message } from "./model";
import { doing, finished, MINUTE, now, type OnMock, onMock, START } from "./test-harness";
import type { Change } from "./source-feeds";

// What I did to a change stays with it, whatever leads its card from one refresh to the next (#81).

const REPO = "acme/shop";
const key = (number: number) => `${REPO}#${number}`;
const url = (number: number) => `https://github.com/${REPO}/issues/${number}`;
const [A, B, I, J] = [101, 102, 90, 91];
const [me, alice] = [personAt("me"), personAt("alice")];
const daysAgo = (days: number) => new Date(START - days * 86_400_000).toISOString();
let comments = 0;
const said = (body: string, days: number): Message => ({
  id: `IC_${++comments}`,
  author: alice,
  body,
  createdAt: daysAgo(days),
  url: `${url(1)}#c${comments}`,
  reacted: false,
  asks: false,
  tags: [],
  mention: body.startsWith("@me") ? { text: body, at: 0 } : null,
});
// A pull request of mine, waiting for review, pushed a day ago, with its checks passing unless they're failing.
const pr = (number: number, fields: Partial<ChangeModel> = {}, checks: ChangeModel["checks"] = "passing"): ChangeModel =>
  changeModel(key(number), me, {
    id: `PR_${number}`,
    title: `PR ${number}`,
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    head: `branch-${number}`,
    headCommit: `oid${number}`,
    lastCommitAt: daysAgo(1),
    pushedAt: daysAgo(1),
    checks,
    decision: "undecided",
    ...fields,
  });
const closes = (number: number) => ({ linkedIssues: [{ key: key(number), repo: REPO, number, title: `Issue ${number}`, url: url(number) }] });
const commented = (days: number) => ({ comments: [said("look", days)] });
const pushed = (days: number) => ({ lastCommitAt: daysAgo(days), pushedAt: daysAgo(days) });
const failing = (number: number, fields = {}) => pr(number, fields, "failing");
const above = (number: number) => ({ base: `branch-${number}` });
const mentionedOn = (number: number, days = 1) => {
  const { complete: _, ...conversation } = conversationModel(key(number), alice, [said("@me please", days)], { title: `Issue ${number}`, url: url(number) });
  return { ...conversation, opening: { author: alice, body: "no mention here", createdAt: daysAgo(5), url: url(number), mention: null } };
};

const shown = (view: AttentionView) =>
  doing(view)
    .map((name) => Number(name.split("#")[1]))
    .sort((a, b) => a - b);
const beneath = (view: AttentionView, number: number) =>
  view.doing
    .flatMap(({ items }) => items)
    .find((item) => item.number === number)
    ?.children.map((child) => child.number);
const chips = (view: AttentionView, number: number) =>
  view.doing
    .flatMap(({ items }) => items)
    .find((item) => item.number === number)
    ?.chips.map((chip) => chip.text);

describe("a dismissed change", () => {
  it.each([
    ["an issue leads it", [pr(A)], [pr(A, closes(I))]],
    ["another issue leads it", [pr(A, closes(I))], [pr(A, closes(J))]],
    ["no issue leads it any more", [pr(A, closes(I))], [pr(A)]],
    ["its stack has another bottom", [pr(A), pr(B, above(A))], [pr(B)]],
    ["an issue leads each of two that were one's", [pr(A, closes(I)), pr(B, closes(I))], [pr(A, closes(I)), pr(B, closes(J))]],
  ])("ATT-08: stays dismissed when %s, also after a restart, and counts as dismissed", async (_what, before, after) => {
    const h = await onMock({ mine: before });
    await h.service.dismiss(doing(await now(h.service))[0]);
    const view = await h.refresh({ mine: after });
    expect(shown(view)).toEqual([]);
    expect(view.dismissed.doing).toBeGreaterThan(0);
    expect(await h.again()).toMatchObject({ doing: [], dismissed: view.dismissed });
  });

  it("ATT-08: two dismissed apart stay dismissed as one, though they said different things then", async () => {
    const h = await onMock({ mine: [pr(A, commented(0.1)), failing(B, commented(0.5))] });
    for (const number of [A, B]) await h.service.dismiss(key(number));
    expect(shown(await h.refresh({ mine: [pr(A, { ...closes(I), ...commented(0.1) }), failing(B, { ...closes(I), ...commented(0.5) })] }))).toEqual([]);
  });

  it("ATT-08: shows again when it's grouped with one that wasn't dismissed, or had news before they were", async () => {
    const h = await onMock({ mine: [pr(A), pr(B)] });
    await h.service.dismiss(key(A));
    expect(shown(await h.refresh({ mine: [pr(A, closes(I)), pr(B, closes(I))] }))).toEqual([I]);
    // Alone again, it's as it was.
    expect(shown(await h.refresh({ mine: [pr(A, closes(I)), pr(B)] }))).toEqual([B]);
    // One commented on since, though the other was, and dismissed, later still.
    await h.refresh({ mine: [pr(A, commented(0.5)), pr(B, commented(0.4))] });
    await h.service.dismiss(key(B));
    expect(shown(await now(h.service))).toEqual([A]);
    expect(shown(await h.refresh({ mine: [pr(A, { ...closes(I), ...commented(0.5) }), pr(B, { ...closes(I), ...commented(0.4) })] }))).toEqual([I]);
  });

  it("ATT-08: news on one, dismissed apart from the other, brings back their stack, though the other was dismissed later than it", async () => {
    const h = await onMock({ mine: [pr(A, commented(0.1)), failing(B, commented(1))] });
    for (const number of [A, B]) await h.service.dismiss(key(number));
    const stacked = (days: number) => [pr(A, commented(0.1)), failing(B, { ...above(A), ...commented(days) })];
    expect(shown(await h.refresh({ mine: stacked(1) }))).toEqual([]);
    expect(shown(await h.refresh({ mine: stacked(0.5) }))).toEqual([A]);
  });

  it("ATT-08: one above stays dismissed as the bottom one, though its push was later than the bottom one's", async () => {
    const h = await onMock({ mine: [pr(A, pushed(3)), pr(B, { ...above(A), ...pushed(2) })] });
    await h.service.dismiss(key(A));
    expect(shown(await h.refresh({ mine: [pr(B, pushed(2))] }))).toEqual([]);
    expect(shown(await h.refresh({ mine: [pr(B, pushed(1))] }))).toEqual([B]);
  });

  it("ATT-08: each stays dismissed for its own reason once split, and together while the card's is the same", async () => {
    const draft = (number: number, fields = {}) => pr(number, { draft: true, ...fields });
    const h = await onMock({ mine: [failing(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.refresh({ mine: [failing(A, closes(I)), draft(B, closes(I))] }))).toEqual([]);
    expect(shown(await h.refresh({ mine: [failing(A, closes(I)), pr(B)] }))).toEqual([]);
    expect(shown(await h.refresh({ mine: [failing(A, closes(I)), draft(B)] }))).toEqual([B]);
  });

  it("ATT-08: another reason on one, dismissed apart, brings back their card, though the other has the one it was dismissed for", async () => {
    const h = await onMock({ mine: [failing(A), failing(B)] });
    for (const number of [A, B]) await h.service.dismiss(key(number));
    expect(shown(await h.refresh({ mine: [failing(A, closes(I)), pr(B, closes(I))] }))).toEqual([I]);
  });

  it("ATT-08: a new one under the issue, or on the stack, brings the card back", async () => {
    for (const more of [pr(B, closes(I)), pr(B, above(A))]) {
      const h = await onMock({ mine: [pr(A, closes(I))] });
      await h.service.dismiss(key(I));
      expect(shown(await h.refresh({ mine: [pr(A, closes(I)), more] }))).toEqual([I]);
    }
  });

  it.each([
    ["a comment", { mine: [pr(A, { ...closes(I), ...commented(0.1) })] }],
    ["a push of mine", { mine: [pr(A, { ...closes(I), ...pushed(0) })] }],
    ["another reason", { mine: [failing(A, closes(I))] }],
    ["a mention on the issue", { mine: [pr(A, closes(I))], mentions: [mentionedOn(I)] }],
  ])("ATT-08: %s brings it back under its new leader", async (_what, found) => {
    const h = await onMock({ mine: [pr(A)] });
    await h.service.dismiss(key(A));
    expect(shown(await h.refresh({ mine: [pr(A, closes(I))] }))).toEqual([]);
    expect(shown(await h.refresh(found))).toEqual([I]);
  });

  it("ATT-08: an issue's mention and a change dismissed apart stay so as one, until the mention is new", async () => {
    const h = await onMock({ mine: [failing(A)], mentions: [mentionedOn(I, 2)] });
    for (const number of [A, I]) await h.service.dismiss(key(number));
    const together = (days: number) => h.refresh({ mine: [failing(A, closes(I))], mentions: [mentionedOn(I, days)] });
    expect(shown(await together(2))).toEqual([]);
    expect(shown(await together(1))).toEqual([I]);
  });

  it("ATT-08: an issue's own mention stays dismissed once its pull request is gone", async () => {
    const h = await onMock({ mine: [pr(A, closes(I))], mentions: [mentionedOn(I)] });
    await h.service.dismiss(key(I));
    expect(shown(await h.refresh({ mentions: [mentionedOn(I)] }))).toEqual([]);
  });

  it("ATT-08: is forgotten once it's on no card, not while it is on any", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    await h.refresh({ mine: [pr(B, closes(J))] });
    expect(shown(await h.refresh({ mine: [pr(A), pr(B)] }))).toEqual([A]);
  });

  it.each([
    ["older than History's weeks is forgotten", 90, [A]],
    ["no older isn't yet", 1, []],
  ])("ATT-08: one that's on no card once the last lists are gone, and %s", async (_what, days, later) => {
    const old = pushed(days);
    const first = await onMock({ mine: [pr(A, old)] });
    await first.service.dismiss(key(A));
    const state = { ...JSON.parse(JSON.stringify(first.saved.at(-1))), live: null, history: null };
    const h = await onMock({}, { state });
    expect(shown(await h.refresh({ mine: [pr(A, old)] }))).toEqual(later);
    // One that's still there stays dismissed, however old.
    expect(shown(await now((await onMock({ mine: [pr(A, old)] }, { state })).service))).toEqual([]);
  });

  it("ATT-08: an account's come back with it, however old", async () => {
    const h = await onMock({ mine: [pr(A, pushed(90))] });
    await h.service.dismiss(key(A));
    const as = async (login: string, number: number) => {
      h.serve({ mine: [pr(number, pushed(90))] });
      h.mock.has.login = login;
      h.jump(MINUTE);
      return h.service.get("live");
    };
    for (let fetch = 0; fetch < 2; fetch++) await as("someone", B);
    expect(shown(await as("me", A))).toEqual([]);
  });

  it.each([
    ["an issue leads", [pr(A), pr(B)], [A, B], [pr(A, closes(I)), pr(B, closes(I))]],
    ["are a stack", [pr(A, commented(1)), failing(B, commented(0.5))], [A, B], [pr(A, commented(1)), failing(B, { ...above(A), ...commented(0.5) })]],
  ])("ATT-08: those %s since stay dismissed in an earlier version, and here after it, unless taken back before", async (_what, apart, dismissed, together) => {
    // It knows each card by its leader, and reads and saves these of an entry only.
    const leader = together[0].linkedIssues.length ? I : A;
    const earlier = async (h: OnMock) => {
      const saved = JSON.parse(JSON.stringify(h.saved.at(-1)));
      const { at, section, mine } = saved.dismissed[key(leader)] ?? {};
      return onMock({ mine: together }, { state: { ...saved, dismissed: at ? { [key(leader)]: { at, section, mine } } : {} } });
    };
    const h = await onMock({ mine: apart });
    for (const number of dismissed) await h.service.dismiss(key(number));
    expect(shown(await h.refresh({ mine: together }))).toEqual([]);
    const after = await earlier(h);
    expect(shown(await now(after.service))).toEqual([]);
    expect(shown(await after.refresh({ mine: together }))).toEqual([]);
    // Here each is only what it was, after a restart too: news since its own brings it back, and taken back it's gone.
    const restarted = () => onMock({ mine: together }, { state: JSON.parse(JSON.stringify(h.saved.at(-1))) });
    expect(shown(await (await restarted()).refresh({ mine: [{ ...together[0], ...commented(0.7) }, together[1]] }))).toEqual([leader]);
    const again = await restarted();
    for (const number of dismissed) await again.service.undismiss(key(number));
    expect(shown(await now(again.service))).toEqual([leader]);
    expect(shown(await now((await earlier(again)).service))).toEqual([leader]);
  });

  it("ATT-08: a stack shown again because one of it was taken back shows in an earlier version too, and here after it", async () => {
    const stack = [pr(A), pr(B, above(A))];
    const h = await onMock({ mine: [pr(A), pr(B)] });
    for (const number of [A, B]) await h.service.dismiss(key(number));
    expect(shown(await h.refresh({ mine: stack }))).toEqual([]);
    expect(shown(await h.service.undismiss(key(B)))).toEqual([A]);
    const saved = JSON.parse(JSON.stringify(h.saved.at(-1)));
    // What it goes by there: others' activity since, on the card its leader's entry is for.
    const [card] = saved.live.attention.items;
    const { at, section, mine } = saved.dismissed[key(A)];
    expect(card.othersActivityAt > at).toBe(true);
    expect(shown(await now((await onMock({ mine: stack }, { state: { ...saved, dismissed: { [key(A)]: { at, section, mine } } } })).service))).toEqual([A]);
    // Here A is still dismissed by itself.
    expect(shown(await (await onMock({ mine: stack }, { state: saved })).refresh({ mine: [pr(A), pr(B)] }))).toEqual([B]);
  });

  it("ATT-08: one an earlier version dismissed, by its leader alone, is dismissed with every change it had", async () => {
    const card = [pr(A, closes(I)), pr(B, closes(I))];
    const first = await onMock({ mine: card });
    await first.service.dismiss(key(I));
    const { hosts: _, ...saved } = JSON.parse(JSON.stringify(first.saved.at(-1))) as Record<string, unknown>;
    const { at, section, mine } = (saved.dismissed as Record<string, { at: string; section: string; mine: string }>)[key(A)];
    const state = { ...saved, dismissed: { [key(I)]: { at, section, mine } } };
    for (const from of [state, { ...state, live: null }]) {
      const h = await onMock({ mine: card }, { state: from });
      expect(shown(await now(h.service))).toEqual([]);
      expect(shown(await h.refresh({ mine: card.map((of) => ({ ...of, ...closes(J) })) }))).toEqual([]);
      expect(shown(await h.service.undismiss(key(I)))).toEqual([J]);
      const again = await onMock({ mine: card }, { state: from });
      await again.service.restoreDismissed("doing");
      expect(shown(await again.refresh({ mine: card }))).toEqual([I]);
    }
  });
});

describe("taking a dismissal back", () => {
  it.each([
    ["Undo", (h: OnMock) => h.service.undismiss(key(I))],
    ["Show again", (h: OnMock) => h.service.restoreDismissed("doing")],
  ])("ATT-08: %s brings back every change on the card, also once they've other leaders", async (_what, back) => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.refresh({ mine: [pr(A, closes(J)), pr(B)] }))).toEqual([]);
    expect(shown(await back(h))).toEqual([J, B]);
    expect(shown(await h.again())).toEqual([J, B]);
  });

  it("ATT-08: Undo of one card's leaves those the same issue led before", async () => {
    const h = await onMock({ mine: [pr(A, closes(I))] });
    await h.service.dismiss(key(I));
    await h.refresh({ mine: [pr(A), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.service.undismiss(key(I)))).toEqual([I]);
  });

  it("ATT-08: dismissed from Waiting, it leaves whom it waits on and counts there alone; Waiting's show them again brings back only Waiting's", async () => {
    const asked = pr(A, { requested: [personAt("bob")], decision: "undecided" });
    const h = await onMock({ mine: [asked, failing(B)] });
    const waitsOnBob = (view: AttentionView) => view.waiting.filter(({ who }) => who?.login === "bob").flatMap(({ items }) => items.map((item) => item.number));
    expect(waitsOnBob(await now(h.service))).toEqual([A]);
    await h.service.dismiss(key(B));
    const dismissed = await h.service.dismiss(key(A));
    expect([waitsOnBob(dismissed), dismissed.dismissed]).toEqual([[], { doing: 1, waiting: 1 }]);
    const back = await h.service.restoreDismissed("waiting");
    expect([waitsOnBob(back), shown(back), back.dismissed]).toEqual([[A], [], { doing: 1, waiting: 0 }]);
  });

  it("ATT-08: dismissed from a screen that shows its old leader, only what it showed is, and Undo takes it back", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(shown(await h.service.dismiss(key(A)))).toEqual([I]);
    expect(shown(await h.refresh({ mine: [pr(A), pr(B)] }))).toEqual([B]);
    expect(shown(await h.service.undismiss(key(A)))).toEqual([A, B]);
  });
});

describe("what I just did", () => {
  const target = (number: number) => ({ key: key(number), repo: REPO });
  const did = (h: OnMock, card: number, on: number, change: Change) => h.service.act(key(card), async () => {}, change, target(on));
  const updating: Change = { kind: "chip", chip: { text: "updating", tone: "neutral" } };

  it("FRESH-02: shows on the card its change is on now, not on what that card led before, and Undo finds it", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(chips(await did(h, I, A, updating), I)).toContain("updating");
    const view = await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] });
    expect([chips(view, J)?.includes("updating"), chips(view, I)?.includes("updating")]).toEqual([true, false]);
    expect(chips(await did(h, I, A, null), J)).not.toContain("updating");
  });

  it.each([
    ["merged", { kind: "finished" }, [A]],
    ["closed", { kind: "gone" }, []],
  ] as const)("FRESH-02: one %s stays off under its new leader, which keeps the rest", async (_what, change, history) => {
    const h = await onMock({ mine: [pr(A), pr(B)] });
    await did(h, A, A, change);
    const alone = await h.refresh({ mine: [pr(A, closes(I)), pr(B)] });
    expect(shown(alone)).toEqual([B]);
    const view = await h.refresh({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(shown(view)).toEqual([I]);
    expect(beneath(view, I)).toEqual([B]);
    expect(finished(view).map((name) => Number(name.split("#")[1]))).toEqual(history);
    expect(shown(await did(h, A, A, null))).toEqual([I]);
    expect(beneath(await now(h.service), I)).toEqual([A, B]);
    // Nothing is offered on the one that's merged.
    expect((await did(h, A, A, change)).doing.flatMap(({ items }) => items)[0].actions).toEqual([]);
  });

  it("FRESH-02: one merged from a card that's split since takes off its own part of it", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(shown(await did(h, I, A, { kind: "finished" }))).toEqual([]);
    expect(shown(await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] }))).toEqual([I]);
  });

  it("FRESH-02, ATT-08: one merged no longer counts for whether the rest of its card was dismissed", async () => {
    const h = await onMock({ mine: [pr(A), pr(B)] });
    await h.service.dismiss(key(B));
    await did(h, A, A, { kind: "finished" });
    expect(shown(await h.refresh({ mine: [pr(A, closes(I)), pr(B, closes(I))] }))).toEqual([]);
  });

  it("FRESH-02: one done to the other of a card that's split since leaves what was done to the first", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await did(h, I, A, { kind: "finished" });
    await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] });
    for (const view of [await did(h, I, B, updating), await h.again()]) expect([shown(view), chips(view, I)?.includes("updating"), view.pending]).toEqual([[I], true, 2]);
  });

  it("FRESH-02, ATT-14: taken back from its new leader's card, it's off there", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await did(h, I, A, updating);
    expect(chips(await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] }), J)).toContain("updating");
    const view = await did(h, J, A, null);
    expect([chips(view, J)?.includes("updating"), view.pending]).toEqual([false, 0]);
  });

  it.each([
    ["by its card", (entry: object) => ({ [key(I)]: entry })],
    ["by its card, with the change", (entry: object) => ({ [key(I)]: { ...entry, on: key(A) } })],
  ])("FRESH-02: an earlier version's, kept %s, shows, moves with its change and can be taken back", async (_what, pending) => {
    const first = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await did(first, I, A, updating);
    const saved = JSON.parse(JSON.stringify(first.saved.at(-1)));
    for (const { target: of } of saved.live.attention.items) delete of.key;
    const { at, effect } = saved.pending[key(I)];
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] }, { state: { ...saved, pending: pending({ at, effect }) } });
    expect(chips(await now(h.service), I)).toContain("updating");
    expect(chips(await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] }), J)).toContain("updating");
    expect((await did(h, J, A, null)).pending).toBe(0);
  });

  it("FRESH-02: in an earlier version, what I just did shows on the card its change is on now, and a merge takes no other card off", async () => {
    const [before, after] = [
      [pr(A, closes(I)), pr(B, closes(I))],
      [pr(A, closes(J)), pr(B, closes(I))],
    ];
    // It looks by a card's key alone.
    const there = async (change: Change) => {
      const h = await onMock({ mine: before });
      await did(h, I, A, change);
      await h.refresh({ mine: after });
      const { pending } = JSON.parse(JSON.stringify(h.saved.at(-1))) as { pending: object };
      return [I, J].map((number) => key(number) in pending);
    };
    expect([await there(updating), await there({ kind: "finished" })]).toEqual([
      [false, true],
      [false, false],
    ]);
  });

  it("FRESH-02: an issue an earlier version claimed stays mine, though a pull request is grouped under it", async () => {
    const first = await onMock({ mine: [pr(A, closes(I))] });
    await did(first, I, A, updating);
    const saved = JSON.parse(JSON.stringify(first.saved.at(-1)));
    for (const { target: of } of saved.live.attention.items) delete of.key;
    saved.live.attention.unclaimed = [issue(key(I))];
    const h = await onMock({ mine: [pr(A, closes(I))] }, { state: { ...saved, pending: { [key(I)]: { at: saved.pending[key(I)].at, effect: { kind: "claimed" } } } } });
    const { assigned, unclaimed } = await now(h.service);
    expect([assigned.map((one) => one.number), unclaimed.map((one) => one.number)]).toEqual([[I], []]);
  });

  it("FRESH-02, HIS-01: merged from a screen that shows its old leader, only it is finished", async () => {
    const h = await onMock({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    const view = await did(h, B, B, { kind: "finished" });
    expect([shown(view), beneath(view, I), finished(view)]).toEqual([[I], [A], [key(B)]]);
  });
});
