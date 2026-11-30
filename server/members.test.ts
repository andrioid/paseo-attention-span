import { describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { alice, builders, fixture, REPO } from "./fixture";
import type { SearchResult } from "./github-types";
import { doing, finished, harness, never, now, START } from "./test-harness";
import type { Change } from "./source-feeds";

// What I did to a change stays with it, whatever leads its card from one refresh to the next (#81).

const { pr, comment, mention, search } = builders(new Date(START));
const key = (number: number) => `${REPO}#${number}`;
const [A, B, I, J] = [101, 102, 90, 91];
const closes = (number: number) => ({ closingIssuesReferences: { nodes: [{ number, title: `Issue ${number}`, url: `https://github.com/${REPO}/issues/${number}`, repository: { nameWithOwner: REPO } }] } });
const commented = (days: number) => ({ comments: { nodes: [comment(alice, "look", days)] } });
const failing = (number: number, fields = {}) => pr(number, fields, "FAILURE");
const mentionedOn = (number: number, days = 1) => mention(number, [comment(alice, "@me please", days)]);
type Found = Parameters<typeof search>[0];

// GitHub alone, refreshed only as a test says with what it found.
async function onGitHub(first: Found, state: unknown = {}) {
  const h = harness({ refreshMinutes: 60 }, async () => search({}), { state });
  const { details } = fixture(new Date(START));
  const serve = (found: Found) => void h.github.live.mockImplementation(async () => ({ data: search(found) as SearchResult, details: { ...details, issues: {}, mergeState: {} } }));
  serve(first);
  await h.start();
  return {
    ...h,
    async refresh(found: Found) {
      serve(found);
      h.jump(1000);
      return h.service.get("live");
    },
  };
}
// The server started again from what was saved, while no fetch answers.
async function again(h: Awaited<ReturnType<typeof onGitHub>>) {
  const { service, start, github } = harness({}, never, { state: JSON.parse(JSON.stringify(h.saved.at(-1))) });
  github.live.mockImplementation(never);
  await start();
  return now(service);
}
const shown = (view: AttentionView) => doing(view).map((name) => Number(name.split("#")[1])).sort((a, b) => a - b);
const beneath = (view: AttentionView, number: number) => view.doing.flatMap(({ items }) => items).find((item) => item.number === number)?.children.map((child) => child.number);
const chips = (view: AttentionView, number: number) => view.doing.flatMap(({ items }) => items).find((item) => item.number === number)?.chips.map((chip) => chip.text);

describe("a dismissed change", () => {
  it.each([
    ["an issue leads it", [pr(A)], [pr(A, closes(I))]],
    ["another issue leads it", [pr(A, closes(I))], [pr(A, closes(J))]],
    ["no issue leads it any more", [pr(A, closes(I))], [pr(A)]],
    ["its stack has another bottom", [pr(A), pr(B, { baseRefName: `branch-${A}` })], [pr(B)]],
    ["an issue leads each of two that were one's", [pr(A, closes(I)), pr(B, closes(I))], [pr(A, closes(I)), pr(B, closes(J))]],
  ])("ATT-08: stays dismissed when %s, also after a restart, and counts as dismissed", async (_what, before, after) => {
    const h = await onGitHub({ mine: before });
    await h.service.dismiss(doing(await now(h.service))[0]);
    const view = await h.refresh({ mine: after });
    expect(shown(view)).toEqual([]);
    expect(view.dismissed.doing).toBeGreaterThan(0);
    expect(await again(h)).toMatchObject({ doing: [], dismissed: view.dismissed });
  });

  it("ATT-08: two dismissed apart stay dismissed as one, though they said different things then", async () => {
    const h = await onGitHub({ mine: [pr(A, commented(0.1)), failing(B, commented(0.5))] });
    for (const number of [A, B]) await h.service.dismiss(key(number));
    expect(shown(await h.refresh({ mine: [pr(A, { ...closes(I), ...commented(0.1) }), failing(B, { ...closes(I), ...commented(0.5) })] }))).toEqual([]);
  });

  it("ATT-08: shows again when it's grouped with one that wasn't dismissed, or had news before they were", async () => {
    const h = await onGitHub({ mine: [pr(A), pr(B)] });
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

  it("ATT-08: a new one under the issue, or on the stack, brings the card back", async () => {
    for (const more of [pr(B, closes(I)), pr(B, { baseRefName: `branch-${A}` })]) {
      const h = await onGitHub({ mine: [pr(A, closes(I))] });
      await h.service.dismiss(key(I));
      expect(shown(await h.refresh({ mine: [pr(A, closes(I)), more] }))).toEqual([I]);
    }
  });

  it.each([
    ["a comment", { mine: [pr(A, { ...closes(I), ...commented(0.1) })] }],
    ["a push of mine", { mine: [pr(A, { ...closes(I), commits: { nodes: [{ commit: { committedDate: new Date(START).toISOString(), statusCheckRollup: { state: "SUCCESS" } } }] } })] }],
    ["another reason", { mine: [failing(A, closes(I))] }],
    ["a mention on the issue", { mine: [pr(A, closes(I))], mentions: [mentionedOn(I)] }],
  ])("ATT-08: %s brings it back under its new leader", async (_what, found) => {
    const h = await onGitHub({ mine: [pr(A)] });
    await h.service.dismiss(key(A));
    expect(shown(await h.refresh({ mine: [pr(A, closes(I))] }))).toEqual([]);
    expect(shown(await h.refresh(found))).toEqual([I]);
  });

  it("ATT-08: an issue's mention and a change dismissed apart stay so as one, until the mention is new", async () => {
    const h = await onGitHub({ mine: [failing(A)], mentions: [mentionedOn(I, 2)] });
    for (const number of [A, I]) await h.service.dismiss(key(number));
    const together = (days: number) => h.refresh({ mine: [failing(A, closes(I))], mentions: [mentionedOn(I, days)] });
    expect(shown(await together(2))).toEqual([]);
    expect(shown(await together(1))).toEqual([I]);
  });

  it("ATT-08: an issue's own mention stays dismissed once its pull request is gone", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I))], mentions: [mentionedOn(I)] });
    await h.service.dismiss(key(I));
    expect(shown(await h.refresh({ mentions: [mentionedOn(I)] }))).toEqual([]);
  });

  it("ATT-08: is forgotten once it's on no card, not while it is on any", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    await h.refresh({ mine: [pr(B, closes(J))] });
    expect(shown(await h.refresh({ mine: [pr(A), pr(B)] }))).toEqual([A]);
  });

  it("ATT-08: one an earlier version dismissed, by its leader alone, is dismissed with every change it had", async () => {
    const card = [pr(A, closes(I)), pr(B, closes(I))];
    const first = await onGitHub({ mine: card });
    await first.service.dismiss(key(I));
    const { hosts: _, ...saved } = JSON.parse(JSON.stringify(first.saved.at(-1))) as Record<string, unknown>;
    const { at, section, mine } = (saved.dismissed as Record<string, { at: string; section: string; mine: string }>)[key(I)];
    const state = { ...saved, dismissed: { [key(I)]: { at, section, mine } } };
    for (const from of [state, { ...state, live: null }]) {
      const h = await onGitHub({ mine: card }, from);
      expect(shown(await now(h.service))).toEqual([]);
      expect(shown(await h.refresh({ mine: card.map((of) => ({ ...of, ...closes(J) })) }))).toEqual([]);
      expect(shown(await h.service.undismiss(key(I)))).toEqual([J]);
    }
  });
});

describe("taking a dismissal back", () => {
  it.each([
    ["Undo", (h: Awaited<ReturnType<typeof onGitHub>>) => h.service.undismiss(key(I))],
    ["Show again", (h: Awaited<ReturnType<typeof onGitHub>>) => h.service.restoreDismissed("doing")],
  ])("ATT-08: %s brings back every change on the card, also once they've other leaders", async (_what, back) => {
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.refresh({ mine: [pr(A, closes(J)), pr(B)] }))).toEqual([]);
    expect(shown(await back(h))).toEqual([J, B]);
    expect(shown(await again(h))).toEqual([J, B]);
  });

  it("ATT-08: Undo leaves what was dismissed before", async () => {
    const h = await onGitHub({ mine: [pr(A), pr(B)] });
    await h.service.dismiss(key(A));
    await h.refresh({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.service.undismiss(key(I)))).toEqual([I]);
    expect(shown(await h.refresh({ mine: [pr(A), pr(B)] }))).toEqual([B]);
  });

  it("ATT-08: Undo of one card's leaves those the same issue led before", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I))] });
    await h.service.dismiss(key(I));
    await h.refresh({ mine: [pr(A), pr(B, closes(I))] });
    await h.service.dismiss(key(I));
    expect(shown(await h.service.undismiss(key(I)))).toEqual([I]);
  });

  it("ATT-08: dismissed from a screen that shows its old leader, only what it showed is, and Undo takes it back", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(shown(await h.service.dismiss(key(A)))).toEqual([I]);
    expect(shown(await h.refresh({ mine: [pr(A), pr(B)] }))).toEqual([B]);
    expect(shown(await h.service.undismiss(key(A)))).toEqual([A, B]);
  });
});

describe("what I just did", () => {
  const target = (number: number) => ({ kind: "pr" as const, repo: REPO, number });
  const did = (h: Awaited<ReturnType<typeof onGitHub>>, card: number, on: number, change: Change) => h.service.act(key(card), async () => {}, change, target(on));
  const updating: Change = { kind: "chip", chip: { text: "updating", tone: "neutral" } };

  it("FRESH-02: shows on the card its change is on now, not on what that card led before, and Undo finds it", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(chips(await did(h, I, A, updating), I)).toContain("updating");
    const view = await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] });
    expect([chips(view, J)?.includes("updating"), chips(view, I)?.includes("updating")]).toEqual([true, false]);
    expect(chips(await did(h, I, A, null), J)).not.toContain("updating");
  });

  it.each([
    ["merged", { kind: "finished" }, [A]],
    ["closed", { kind: "gone" }, []],
  ] as const)("FRESH-02: one %s stays off under its new leader, which keeps the rest", async (_what, change, history) => {
    const h = await onGitHub({ mine: [pr(A), pr(B)] });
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
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    expect(shown(await did(h, I, A, { kind: "finished" }))).toEqual([]);
    expect(shown(await h.refresh({ mine: [pr(A, closes(J)), pr(B, closes(I))] }))).toEqual([I]);
  });

  it("FRESH-02, HIS-01: merged from a screen that shows its old leader, only it is finished", async () => {
    const h = await onGitHub({ mine: [pr(A, closes(I)), pr(B, closes(I))] });
    const view = await did(h, B, B, { kind: "finished" });
    expect([shown(view), beneath(view, I), finished(view)]).toEqual([[I], [A], [key(B)]]);
  });
});
