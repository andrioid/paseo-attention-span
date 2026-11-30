import { describe, expect, it } from "vitest";
import { changeText } from "../shared/changes";
import { changeModel, endedModel, issueModel, personAt } from "../shared/test-builders";
import { REPO } from "./fixture";
import { at, both, type Both, deferred, doing, found, HOST, MINUTE, never, notes, now, ours, restarted, settle, START } from "./test-harness";
import type { Change, Hands, Reopening } from "./model";
import type { LiveFound } from "./source";

// What one source's answers mean from one refresh to the next, on a host beside GitHub (#81).

describe("what a source reports of others", () => {
  const P = ours(`${REPO}#77`);
  const I = ours(`${REPO}#78`);
  const [mine, carol, bob] = ["me", "carol", "bob"].map((login) => personAt(login, HOST));
  const hands = (key: string, fields: Partial<Hands>): Hands => ({ ...endedModel(key, null), kind: "pr", state: "open", events: [], ...fields, id: key });
  const tookOver = { [P]: hands(P, { state: "merged", assignees: [carol], events: [{ kind: "assigned", at: at(-MINUTE), by: carol, who: carol }] }) };
  const reopened = { [P]: { id: P, title: "Again", state: "open", reopened: { by: carol, at: at(0) } } } satisfies Record<string, Reopening>;
  const unassigned = { [I]: hands(I, { kind: "issue", events: [{ kind: "unassigned", at: at(0), by: bob, who: mine }] }) };
  const merged = { ended: [endedModel(P, carol, { assignees: [carol], mergedAt: at(0) })] };
  const closed = { ended: [endedModel(P, bob, { merged: false, mergedAt: null, closedAt: at(0) })] };
  // Refreshes of the other host, each finding `facts`; what's asked about and not `known` couldn't be looked up. Answers
  // with the notes shown.
  async function refreshes() {
    const h = await both({ state: {} });
    const answers = <T>(known: Record<string, T>) => async (ids: string[]) => new Map(ids.flatMap((id) => (id in known ? [[id, known[id]] as const] : [])));
    return {
      ...h,
      async refresh(facts: Partial<LiveFound["data"]>, known: { hands?: Record<string, Hands | null>; reopenings?: Record<string, Reopening | null> } = {}) {
        h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, () => facts));
        h.source.hands = answers(known.hands ?? {});
        h.source.reopenings = answers(known.reopenings ?? {});
        return notes(await h.service.get("live")).map((note) => changeText(note.change!, new Date(START)));
      },
    };
  }

  const left = "closed by bob 0m ago, not merged";
  it.each([
    ["a merge of what someone else has is their handover if that came first", merged, merged, { hands: tookOver }, [], "carol took over 1m ago"],
    ["a merge of one that's gone was still mine", merged, merged, { hands: { [P]: null } }, [], "merged by carol 0m ago"],
    ["an issue off my list was taken from me", { assigned: [issueModel(I, { id: I })] }, { assigned: [] }, { hands: unassigned }, [], "bob unassigned you 0m ago"],
    ["a change off the closed list was reopened", closed, {}, { reopenings: reopened }, [left], "reopened by carol 0m ago"],
    ["a closed change that's gone stays closed", closed, {}, { reopenings: { [P]: null } }, [left], left],
  ])("HIS-07: %s, said once looked up however often that fails, and not asked about again", async (_what, first, after, known, meanwhile, said) => {
    const { refresh } = await refreshes();
    await refresh(first);
    for (let i = 0; i < 2; i++) expect(await refresh(after)).toEqual(meanwhile);
    expect(await refresh(after, known)).toEqual([said]);
    expect(await refresh(after, { hands: tookOver, reopenings: reopened })).toEqual([said]);
  });

  it("HIS-07, ATT-22: where the source doesn't say who, nobody is said to have done it, and it's still finished work; a deleted account is someone else", async () => {
    const { refresh, service } = await refreshes();
    const ended = (by: null | undefined) => [endedModel(P, by), endedModel(I, by, { merged: false, mergedAt: null })];
    const issues = (by: null | undefined) => [{ ...endedModel(ours(`${REPO}#79`), null), by }];
    expect(await refresh({ ended: ended(undefined), endedIssues: issues(undefined) })).toEqual([]);
    expect((await now(service)).ownClosed?.map((item) => [item.key, item.mergedBy])).toEqual([[P, undefined], [I, undefined]]);
    expect(await refresh({ ended: ended(null), endedIssues: issues(null) })).toHaveLength(3);
    expect((await now(service)).ownClosed?.map((item) => item.key)).toEqual([P]);
  });

  it("HIS-07: a Got it tapped while a refresh looks things up counts", async () => {
    const { refresh, service, source } = await refreshes();
    await refresh(closed);
    const held = deferred<Map<string, Hands | null>>();
    source.hands = () => held.promise;
    const refreshing = service.get("live");
    await settle();
    await service.gotIt([notes(await now(service))[0].change!.id], true);
    held.resolve(new Map());
    expect(notes(await refreshing)).toEqual([]);
  });
});

describe("pushes a source doesn't date", () => {
  const P = ours(`${REPO}#77`);
  const [mine, bob] = ["me", "bob"].map((login) => personAt(login, HOST));
  const asked = (ms: number) => ({ reviews: [{ by: bob, state: "changes_requested" as const, at: at(ms) }] });
  // Changes requested after its last commit, on head `headCommit`.
  const change = (headCommit: string, fields: Partial<Change> = {}) => changeModel(P, mine, { headCommit, lastCommitAt: at(-MINUTE), decision: "changes_requested", ...asked(0), ...fields });
  // Where it's shown after a refresh of the other host, a minute after the last, finding it so.
  async function section(h: Both, seen: Change, viewer = mine) {
    h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, (data) => ({ viewer: { ...data.viewer, login: viewer.login }, mine: [seen] })));
    h.jump(MINUTE);
    const { doing, waiting } = await h.service.get("live");
    return [...doing, ...waiting].flatMap(({ items }) => items).find((item) => item.key === P)?.section;
  }

  it("PRS-02: a head that changed since it was last seen answers requested changes, though its commit kept its date, until they're asked for again", async () => {
    const h = await both();
    expect(await section(h, change("a"))).toBe("changes");
    expect(await section(h, change("b"))).toBe("wait_reviewer");
    expect(await section(h, change("b"))).toBe("wait_reviewer");
    expect(await section(h, change("b", asked(4 * MINUTE)))).toBe("changes");
    expect(await section(h, change("c", asked(4 * MINUTE)))).toBe("wait_reviewer");
  });

  it("PRS-02: the last commit's date counts when it's later, and a source's own push time before both", async () => {
    const h = await both();
    await section(h, change("a"));
    expect(await section(h, change("b", { ...asked(80 * MINUTE), lastCommitAt: at(90 * MINUTE) }))).toBe("wait_reviewer");
    expect(await section(h, change("c", { pushedAt: at(-2 * MINUTE) }))).toBe("changes");
  });

  it("ATT-08: a new head on a change asking for my review brings it back after I dismissed it", async () => {
    const h = await both();
    const shown = async (headCommit: string) => {
      h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, () => ({ mine: [], reviews: [changeModel(P, bob, { headCommit, lastCommitAt: at(0) })] })));
      h.jump(MINUTE);
      return doing(await h.service.get("live")).includes(P);
    };
    expect(await shown("a")).toBe(true);
    await h.service.dismiss(P);
    expect(await shown("a")).toBe(false);
    expect(await shown("b")).toBe(true);
  });

  it("PRS-02, PRIV-01: one pushed while the server was down is noticed after a restart; one another account saw isn't", async () => {
    const h = await both();
    await section(h, change("a"));
    const again = await restarted(h);
    again.publish(); // both answer again
    again.source.history.mockImplementation(never); // not to say who I am first
    expect(await section(again, change("b"))).toBe("wait_reviewer");
    const someone = personAt("someone", HOST);
    expect(await section(again, { ...change("c"), author: someone }, someone)).toBe("changes");
  });
});
