import { describe, expect, it, vi } from "vitest";
import { type AttentionView, loginAt } from "../shared/attention";
import { historyClear, isClear, nextUpClear, waitingClear } from "../shared/still";
import { changeModel, endedModel, issueModel, paseoAgent, personAt, startedAgent } from "../shared/test-builders";
import { EMPTY_LEDGER } from "./changes";
import type { AttentionService } from "./service";
import { builders, fixture, fixtureChanges, REPO } from "./fixture";
import { liveData } from "./github-adapter";
import { checksDone, deferred, fixtureSource, harness, MINUTE, noted, onHost, settle, START, stateBefore } from "./test-harness";
import type { Change, Hands, Person, Reopening } from "./model";
import type { LiveFound, Source } from "./source";
import { SETTLE_MS } from "./view";

// Two sources: GitHub, and one made up with the same repositories, numbers and people on another host (#81). Neither may
// notice how the other is doing.

const HOST = "git.example.com";
const SETTLES = 5_000;
const ours = (key: string) => `${HOST}/${key}`;
const KEY = `${REPO}#102`; // a PR of mine in Doing
const OTHER_KEY = ours(KEY);
const at = (ms: number) => new Date(START + ms).toISOString();

function other(): Source & { live: ReturnType<typeof vi.fn<Source["live"]>>; history: ReturnType<typeof vi.fn<Source["history"]>> } {
  const source = fixtureSource(HOST, SETTLES);
  return { ...source, live: vi.fn(source.live), history: vi.fn(source.history) };
}

// What the other source finds, changed by `change`.
function found(now: Date, change: (data: LiveFound["data"]) => Partial<LiveFound["data"]> = () => ({})): LiveFound {
  const { data, details } = fixture(now);
  const live = onHost(HOST, liveData(data, details));
  return { data: { ...live, ...change(live) } };
}

// Both sources, on an hourly schedule with no checks running, so only what a test does refreshes them. Others did things on
// the other host before. With `signedIn`, the other is listed while its adapter answers with it; without, always.
type Both = { config?: Record<string, unknown>; state?: unknown; start?: boolean; signedIn?: (source: Source) => Promise<Source[]> };
async function both({ config = {}, state = { hosts: { [HOST]: { changes: onHost(HOST, noted) } } }, start = true, signedIn }: Both = {}) {
  const source = other();
  const h = harness(Object.assign(config, { refreshMinutes: 60 }), undefined, { ...(signedIn ? { adapters: [() => signedIn(source)] } : { others: [source] }), state });
  h.github.live.mockImplementation(async (_config, now) => checksDone(fixture(now)));
  source.live.mockImplementation(async ({ now }) => {
    const { data, details } = checksDone(fixture(now));
    return { data: onHost(HOST, liveData(data, details)) };
  });
  if (start) await h.start();
  return { ...h, source };
}

const now = (service: AttentionService) => service.get(undefined, true);
const doing = (view: AttentionView) => view.doing.flatMap((section) => section.items.map((item) => item.key));
const chips = (view: AttentionView, key: string) => view.doing.flatMap((section) => section.items).find((item) => item.key === key)?.chips.map((chip) => chip.text);
const onGitHub = (keys: string[]) => keys.filter((key) => !key.includes(HOST));
const updating = { kind: "chip", chip: { text: "updating", tone: "neutral" } } as const;

describe("one view of two sources", () => {
  it("ATT-01, FRESH-01: shows both, each in the order it has alone", async () => {
    const alone = harness({ refreshMinutes: 60 });
    alone.github.live.mockImplementation(async (_config, when) => checksDone(fixture(when)));
    await alone.start();
    const expected = await now(alone.service);
    const { service } = await both();
    const view = await now(service);
    const keys = doing(expected);
    expect(onGitHub(doing(view))).toEqual(keys);
    expect(doing(view).filter((key) => key.startsWith(HOST))).toEqual(keys.map(ours));
    expect(onGitHub(view.history.map((item) => item.key))).toEqual(expected.history.map((item) => item.key));
    expect([view.login, view.count]).toEqual(["me", 2 * keys.length]);
    expect(onGitHub(view.newIssue.repos)).toEqual(expected.newIssue.repos);
  });

  it("NXT-02, NXT-06: Next up ranks by priority, effort, then age across both", async () => {
    const { service, source } = await both({ config: { nextUp: { effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] } } }, start: false });
    const pick = (number: number, priority: string | undefined, effort: string | undefined, createdAt: string) => ({
      key: ours(`${REPO}#${number}`), repo: ours(REPO), number, title: "t", url: "u", createdAt, labels: [], sources: ["org:acme"], openChanges: [],
      fields: [
        { name: "Priority", value: priority, options: ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"] },
        { name: "Effort", value: effort, options: ["🐟 Tiny (< 4h)", "🐇 Small (0.5-2d)", "🐂 Medium (2-5d)", "🦑 Large (1-2w)"] },
      ],
    });
    // GitHub's, in order: P3s 161 tiny, 162 small (30 days old), 163 small (8 days old), 164 large, then 166 medium and 165.
    source.live.mockImplementation(async ({ now: when }) =>
      found(when, () => ({ unclaimed: [pick(1, "🏝 P3 Low", "🐇 Small (0.5-2d)", at(-20 * 86_400_000)), pick(2, "🏝 P3 Low", "🐂 Medium (2-5d)", at(0)), pick(3, undefined, undefined, at(-999 * 86_400_000))] })),
    );
    await service.start();
    await settle();
    const view = await now(service);
    const order = view.unclaimed.map(({ key, number }) => (key.startsWith(HOST) ? `other ${number}` : number));
    expect(order.slice(order.indexOf(161))).toEqual([161, 162, "other 1", 163, "other 2", 164, 166, "other 3", 165]);
    // Its source and board ids can't be taken for GitHub's in the filter.
    expect(view.unclaimed.find(({ key }) => key === ours(`${REPO}#1`))!.sources).toEqual([`${HOST}/org:acme`]);
  });
});

describe("people on two hosts", () => {
  it("WAI-01, WAI-03: the same login in Waiting is two people, each with the work that waits on them there", async () => {
    const { service } = await both();
    const { waiting } = await now(service);
    const groups = waiting.filter((group) => group.who && !group.who.team && group.who.login === "bob");
    expect(groups.map((group) => group.who!.host).sort()).toEqual([HOST, undefined]);
    const [github, theirs] = [groups.find((group) => !group.who!.host)!, groups.find((group) => group.who!.host)!];
    expect(github.items.length).toBeGreaterThan(0);
    expect(theirs.items.map((item) => item.key)).toEqual(github.items.map((item) => ours(item.key)));
    // Still most blocked first, and whoever can't be nudged last.
    const people = waiting.filter((group) => group.who && !group.who.bot).map((group) => group.items.length);
    expect(people).toEqual([...people].sort((a, b) => b - a));
    expect(waiting.filter((group) => !group.who)).toHaveLength(1);
  });

  it("ATT-20, PRS-12: who I am is the item's own source's account, and so are its repository's reviewers", async () => {
    const { service, source } = await both({ start: false });
    source.live.mockImplementation(async ({ now: when }) => found(when, (data) => ({ viewer: { ...data.viewer, login: "acme" } })));
    source.history.mockImplementation(async () => ({ merged: [], reviewed: [], closed: [], referenced: {} }));
    await service.start();
    await settle();
    const view = await now(service);
    expect([view.login, view.logins]).toEqual(["me", { [HOST]: "acme" }]);
    expect([loginAt(view, REPO), loginAt(view, ours(REPO)), loginAt(view, "elsewhere.example/acme/shop")]).toEqual(["me", "acme", null]);
    expect([service.reviewers(REPO).login, service.reviewers(ours(REPO)).login]).toEqual(["me", "acme"]);
  });

  it("ATT-20: GitHub unknown, the other's account isn't taken for mine there", async () => {
    const { service, github } = await both({ start: false });
    github.live.mockRejectedValue(new Error("down"));
    await service.start();
    await settle();
    expect(await now(service)).toMatchObject({ login: null, logins: { [HOST]: "me" } });
  });
});

describe("one source failing", () => {
  it.each(["github", "other"] as const)("FRESH-01, ATT-18: %s failing keeps its last items while the other updates, says which, and is never calm", async (failing) => {
    const { service, github, source, jump } = await both();
    const before = doing(await now(service));
    const down = () => Promise.reject(new Error("down"));
    const name = failing === "github" ? "github.com" : HOST;
    if (failing === "github") github.live.mockImplementation(down);
    else source.live.mockImplementation(down);
    jump(MINUTE);
    const view = await service.get("live");
    expect(doing(view).sort()).toEqual(before.sort());
    expect(view.feeds.live).toMatchObject({ error: `${name}: down`, fetchedAt: at(0), refreshing: false });
    expect(view.feeds.history).toMatchObject({ error: null });
    expect([isClear({ ...view, doing: [] }), waitingClear({ ...view, waiting: [] })]).toEqual([false, false]);
    // Back again, it's calm only as of the older of the two.
    if (failing === "github") github.live.mockImplementation(async (_config, when) => fixture(when));
    else source.live.mockImplementation(async ({ now: when }) => found(when));
    const again = await service.get("live");
    expect(again.feeds.live).toMatchObject({ error: null, fetchedAt: at(MINUTE) });
    expect(isClear({ ...again, doing: [] })).toBe(true);
  });

  it("ATT-18: one never fetched yet shows the other's items, and isn't calm", async () => {
    const { service, source } = await both({ start: false });
    source.live.mockRejectedValue(new Error("down"));
    source.history.mockRejectedValue(new Error("down"));
    await service.start();
    await settle();
    const view = await now(service);
    expect(doing(view)).toContain(KEY);
    expect(view.feeds.live.fetchedAt).toBeNull();
    expect(isClear({ ...view, doing: [] })).toBe(false);
  });

  it("SET-01: a broken config.json fails them all alike, and is said once, as with one source", async () => {
    const { service, store } = await both();
    store.loadConfig = () => Promise.reject(new Error("config.json is invalid"));
    expect((await service.get("live")).feeds.live.error).toBe("config.json is invalid");
  });

  it("ATT-08: a source that fails or lists nothing prunes nothing of the other's", async () => {
    const { service, source, jump, saved } = await both();
    await service.dismiss(KEY);
    await service.dismiss(OTHER_KEY);
    jump(MINUTE);
    source.live.mockImplementation(async ({ now: when }) => found(when, () => ({ mine: [], reviews: [], mentions: [], involved: [] })));
    source.history.mockImplementation(async () => ({ merged: [], reviewed: [], closed: [], referenced: {} }));
    await service.get("live");
    await service.get("history");
    expect(Object.keys(saved.at(-1)!.dismissed)).toEqual([KEY]);
    expect(saved.at(-1)!.hosts[HOST].dismissed).toEqual({});
  });

  it("ATT-08: GitHub listing nothing leaves the other's dismissals and groups", async () => {
    const { service, github, jump, saved } = await both();
    await service.dismiss(OTHER_KEY);
    jump(MINUTE);
    const none = { nodes: [] };
    github.live.mockImplementation(async (_config, when) => {
      const { data, details } = fixture(when);
      return { data: { ...data, mine: none, reviews: none, mentions: none, involved: none, asked: none, opened: none }, details };
    });
    const groups = structuredClone(saved.at(-1)!.hosts[HOST].groups);
    expect(Object.keys(groups).length).toBeGreaterThan(0);
    const view = await service.get("live");
    expect(onGitHub(doing(view))).toEqual([]);
    expect(Object.keys(saved.at(-1)!.hosts[HOST].dismissed)).toEqual([OTHER_KEY]);
    expect(Object.keys(saved.at(-1)!.hosts[HOST].groups)).toEqual(Object.keys(groups));
  });
});

describe("one source answering late", () => {
  it("FRESH-01, FRESH-02: GitHub's refresh shows meanwhile, and the late answer changes nothing of it", async () => {
    const { service, github, source, advance, jump } = await both();
    jump(MINUTE);
    const held = deferred<LiveFound>();
    source.live.mockImplementationOnce(() => held.promise);
    const pressed = service.get("live");
    await settle();
    expect((await now(service)).feeds.live).toMatchObject({ refreshing: true, fetchedAt: at(0) });
    // ⟳ waits for both, but not for ever.
    await advance(10_000);
    expect((await pressed).feeds.live.refreshing).toBe(true);
    // GitHub goes on: an action there settles, and is settled, while the other still hasn't answered.
    const acted = await service.act(KEY, async () => {}, updating);
    expect(acted.pending).toBe(1);
    await advance(SETTLE_MS);
    expect([github.live.mock.calls.length, source.live.mock.calls.length, (await now(service)).pending]).toEqual([3, 2, 0]);
    const before = onGitHub(doing(await now(service)));
    held.resolve(found(new Date(START + MINUTE)));
    await settle();
    const view = await now(service);
    expect([view.feeds.live.refreshing, onGitHub(doing(view))]).toEqual([false, before]);
    expect(view.feeds.live.fetchedAt).toBe(at(MINUTE));
  });

  it("FRESH-01: the list isn't held up by a source that never answers", async () => {
    const { service, source, jump, advance } = await both();
    source.live.mockImplementation(() => new Promise(() => {}));
    jump(61 * MINUTE);
    const asked = service.get();
    await settle();
    await advance(10_000);
    expect(doing(await asked)).toContain(KEY);
    // Asked again while it still hasn't, it's answered at once.
    expect(doing(await service.get())).toContain(KEY);
  });
});

describe("an action on one", () => {
  it.each([
    ["GitHub", KEY, OTHER_KEY, SETTLE_MS],
    ["the other", OTHER_KEY, KEY, SETTLES],
  ])("FRESH-02: on %s only its own later fetch ends it, after its own settling time, and only it is fetched", async (_name, key, notKey, settles) => {
    const { service, github, source, advance, jump } = await both();
    const calls = () => [github.live.mock.calls.length, source.live.mock.calls.length];
    const [own, not] = key === KEY ? [0, 1] : [1, 0];
    jump(MINUTE);
    const acted = await service.act(key, async () => {}, updating);
    expect([acted.pending, chips(acted, key)?.includes("updating"), chips(acted, notKey)?.includes("updating")]).toEqual([1, true, false]);
    await advance(settles - 1);
    expect(calls()).toEqual([1, 1]);
    // The source it's on fails its follow-up; the other, fetched all it likes, doesn't end it.
    if (own === 0) github.live.mockRejectedValueOnce(new Error("down"));
    else source.live.mockRejectedValueOnce(new Error("down"));
    await advance(1);
    expect([calls()[own], calls()[not]]).toEqual([2, 1]);
    if (own === 0) github.live.mockRejectedValueOnce(new Error("down"));
    else source.live.mockRejectedValueOnce(new Error("down"));
    expect((await service.get("live")).pending).toBe(1);
    expect((await service.get("live")).pending).toBe(0);
  });

  it("FRESH-02: GitHub's fetch, however late, isn't waited for by an action on the other, nor the reverse", async () => {
    const { service, advance, jump } = await both();
    jump(MINUTE);
    await service.act(KEY, async () => {}, updating);
    await service.act(OTHER_KEY, async () => {}, updating);
    await advance(SETTLES);
    const view = await now(service);
    expect([view.pending, chips(view, KEY)?.includes("updating"), chips(view, OTHER_KEY)?.includes("updating")]).toEqual([1, true, false]);
    await advance(SETTLE_MS);
    expect((await now(service)).pending).toBe(0);
  });

  it("FRESH-03, HIS-01: a merge on the other goes to History beside GitHub's PR of its number, fetching only its own", async () => {
    const { service, github, source, advance } = await both();
    const view = await service.act(OTHER_KEY, async () => {}, { kind: "finished" });
    expect(view.history.map((item) => item.key)).toContain(OTHER_KEY);
    expect([doing(view).includes(KEY), doing(view).includes(OTHER_KEY)]).toEqual([true, false]);
    await advance(MINUTE);
    expect([github.live, github.history, source.live, source.history].map((asked) => asked.mock.calls.length)).toEqual([1, 1, 2, 2]);
  });

  it("SAFE-01: each host does its own, whatever provider it runs, and one that isn't listed is refused by name", async () => {
    const { service, source } = await both();
    source.defaultBranch = async () => "theirs";
    const branch = (repo: string) => service.source(repo).defaultBranch(repo);
    expect([await branch(REPO), await branch(ours(REPO))]).toEqual(["main", "theirs"]);
    expect(() => service.source("elsewhere.example/acme/shop")).toThrow("Attention Span doesn't work with elsewhere.example yet.");
  });

  it("SAFE-01: on a host that isn't listed, it's refused before anything is changed", async () => {
    const { service } = await both();
    const work = vi.fn(async () => {});
    await expect(service.act("elsewhere.example/acme/shop#101", work, updating)).rejects.toThrow("elsewhere.example");
    expect(work).not.toHaveBeenCalled();
  });
});

describe("what others did", () => {
  const bothNoted = () =>
    both({ state: { changes: noted, hosts: { [HOST]: { changes: onHost(HOST, noted) } } } });
  const notes = (view: AttentionView) => view.history.filter((item) => item.section === "changed").map((item) => item.change!.id);

  it("HIS-07: Got it on either one's note leaves the other's, though their providers' ids are the same; GitHub's are saved bare", async () => {
    const { service, saved } = await bothNoted();
    const all = notes(await now(service));
    const [mine, theirs] = [all.filter((id) => !id.startsWith(`${HOST}/`)), all.filter((id) => id.startsWith(`${HOST}/`))];
    expect(theirs).toEqual(mine.map((id) => `${HOST}/${id}`));
    // Newest first, whoever's.
    const times = (await now(service)).history.filter((item) => item.section === "changed").map((item) => item.closedAt!);
    expect(times).toEqual([...times].sort().reverse());
    const cleared = await service.gotIt([theirs[0]], true);
    expect(notes(cleared).sort()).toEqual(all.filter((id) => id !== theirs[0]).sort());
    expect([saved.at(-1)!.changes.gotIt, saved.at(-1)!.hosts[HOST].changes.gotIt]).toEqual([[], [mine[0]]]);
    await service.gotIt([theirs[0]], false);
    await service.gotIt([mine[0]], true);
    expect([saved.at(-1)!.changes.gotIt, saved.at(-1)!.hosts[HOST].changes.gotIt]).toEqual([[mine[0]], []]);
    expect(saved.at(-1)!.changes.events.map((event) => event.id)).toEqual(fixtureChanges(new Date(START)).map((event) => event.id));
  });

  it("ATT-22, HIS-07: archiving acknowledges only what happened on that source's work", async () => {
    const { service, saved } = await bothNoted();
    const key = `${REPO}#183`;
    await service.acknowledge([ours(key)]);
    expect([saved.at(-1)!.changes.gotIt, saved.at(-1)!.hosts[HOST].changes.gotIt.length]).toEqual([[], 1]);
    await service.acknowledge([key]);
    expect(saved.at(-1)!.changes.gotIt).toEqual(saved.at(-1)!.hosts[HOST].changes.gotIt);
  });

  it("HIS-06: work out of my hands on one is still my finished work on the other", async () => {
    const handed = fixtureChanges(new Date(START)).filter((event) => event.kind === "took_over");
    const key = handed[0].key;
    const { service, github, source } = await both({ state: { changes: { ...EMPTY_LEDGER, events: handed } }, start: false });
    const merged = { number: handed[0].number, title: "Split", url: "u", mergedAt: at(-MINUTE), repository: { nameWithOwner: REPO }, closingIssuesReferences: { nodes: [] } };
    github.history.mockImplementation(async () => ({ viewer: { login: "me", id: "U" }, merged: { nodes: [merged] }, reviewed: { nodes: [] }, closed: { nodes: [] } }));
    source.history.mockImplementation(async () => ({
      merged: [{ key: ours(key), repo: ours(REPO), number: handed[0].number, title: "Split", url: "u", mergedAt: at(-MINUTE), mergedBy: null, labels: [], linked: [], closing: [] }],
      reviewed: [], closed: [], referenced: {},
    }));
    await service.start();
    await settle();
    const done = (await now(service)).history.filter((item) => item.section === "done").map((item) => item.key);
    expect([done.includes(key), done.includes(ours(key))]).toEqual([false, true]);
  });
});

describe("the ledger from what a source reports", () => {
  const P = ours(`${REPO}#77`);
  const I = ours(`${REPO}#78`);
  const [mine, carol, bob] = ["me", "carol", "bob"].map((login) => personAt(login, HOST));
  const gave = (who: Person, by: Person, when: number) => ({ kind: "assigned" as const, at: at(when), by, who });
  const took = (who: Person, by: Person, when: number) => ({ ...gave(who, by, when), kind: "unassigned" as const });
  const hands = (key: string, fields: Partial<Hands>): Hands => ({ ...endedModel(key, null), kind: "pr", state: "open", events: [], ...fields, id: fields.id ?? key });
  // Refreshes of the other host, each finding `facts`, its lookups answering `known` by id, or all failing.
  async function refreshes() {
    const h = await both({ state: {} });
    const asked = { hands: vi.spyOn(h.source, "hands"), reopenings: vi.spyOn(h.source, "reopenings") };
    return {
      ...h,
      asked,
      async refresh(facts: Partial<LiveFound["data"]>, known: { hands?: Record<string, Hands | null>; reopenings?: Record<string, Reopening | null> } = {}) {
        h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, () => facts));
        asked.hands.mockImplementationOnce(async () => new Map(Object.entries(known.hands ?? {})));
        asked.reopenings.mockImplementationOnce(async () => new Map(Object.entries(known.reopenings ?? {})));
        h.jump(MINUTE);
        const view = await h.service.get("live");
        const { changes } = h.saved.at(-1)!.hosts[HOST];
        return { view, changes, events: changes.events.map(({ id, actor, to }) => [id, actor, to]), hands: asked.hands.mock.lastCall![0], reopenings: asked.reopenings.mock.lastCall![0] };
      },
    };
  }

  it("HIS-07, GH-01: a merge of what someone else has waits for its lookup, is their handover if that came first, and is looked up once", async () => {
    const { refresh } = await refreshes();
    const merged = { ended: [endedModel(P, carol, { assignees: [carol], mergedAt: at(0) })] };
    expect(await refresh(merged)).toMatchObject({ hands: [P], events: [] });
    const known = { hands: { [P]: hands(P, { state: "merged", assignees: [carol], events: [gave(carol, carol, -MINUTE)] }) } };
    expect(await refresh(merged, known)).toMatchObject({ hands: [P], events: [[`took_over:${P}:${at(-MINUTE)}`, "carol", "carol"]] });
    expect(await refresh(merged)).toMatchObject({ hands: [], events: [[`took_over:${P}:${at(-MINUTE)}`, "carol", "carol"]] });
  });

  it.each([
    ["given away only after it merged", { [P]: hands(P, { state: "merged", assignees: [carol], events: [gave(carol, carol, MINUTE)] }) }],
    ["gone or hidden by now", { [P]: null }],
  ])("HIS-07: one %s was still mine, merged by someone else", async (_name, known) => {
    const { refresh } = await refreshes();
    const merged = { ended: [endedModel(P, carol, { assignees: [carol], mergedAt: at(0) })] };
    expect(await refresh(merged, { hands: known })).toMatchObject({ events: [[`merged:${P}:${at(0)}`, "carol", undefined]] });
    expect((await refresh(merged)).hands).toEqual([]);
  });

  it("HIS-07: an issue that left my list is only said to be taken from me once looked up, however often that fails", async () => {
    const { refresh } = await refreshes();
    expect((await refresh({ assigned: [issueModel(I, { id: "I" })] })).changes.assigned).toEqual({ I });
    expect(await refresh({ assigned: [] })).toMatchObject({ hands: ["I"], events: [] });
    const known = { I: hands(I, { id: "I", kind: "issue", events: [took(mine, bob, 0)] }) };
    expect(await refresh({ assigned: [] }, { hands: known })).toMatchObject({ hands: ["I"], events: [[`unassigned:I:${at(0)}`, "bob", undefined]] });
    expect((await refresh({ assigned: [] })).hands).toEqual([]);
  });

  it("HIS-07, GH-01: a close by someone else gives way to its reopening, asked about once it's off the list until a lookup answers", async () => {
    const { refresh } = await refreshes();
    const closed = { ended: [endedModel(P, bob, { merged: false, mergedAt: null, closedAt: at(0) })] };
    expect(await refresh(closed)).toMatchObject({ reopenings: [], events: [[`closed:${P}:${at(0)}`, "bob", undefined]] });
    expect(await refresh({})).toMatchObject({ reopenings: [P], events: [[`closed:${P}:${at(0)}`, "bob", undefined]] });
    const again: Reopening = { id: P, title: "Again", state: "open", reopened: { by: carol, at: at(MINUTE) } };
    const { events, view } = await refresh({}, { reopenings: { [P]: again } });
    expect(events).toEqual([[`reopened:${P}:${at(MINUTE)}`, "carol", undefined]]);
    expect(view.history.find((item) => item.change?.kind === "reopened")).toMatchObject({ key: expect.stringContaining(HOST), title: "Again" });
    expect((await refresh({})).reopenings).toEqual([]);
  });

  it("HIS-07: a closed change that's gone isn't asked about again, and leaves its close in its week", async () => {
    const { refresh } = await refreshes();
    await refresh({ ended: [endedModel(P, bob, { merged: false, mergedAt: null, closedAt: at(0) })] });
    expect(await refresh({}, { reopenings: { [P]: null } })).toMatchObject({ events: [[`closed:${P}:${at(0)}`, "bob", undefined]] });
    expect((await refresh({})).reopenings).toEqual([]);
  });

  it("HIS-07, GH-01: both lookups run at once, and a Got it tapped meanwhile counts", async () => {
    const { refresh, service, source, saved, asked } = await refreshes();
    const { changes } = await refresh({ ended: [endedModel(P, bob, { mergedAt: at(0) })] });
    const held = deferred<Map<string, Hands | null>>();
    source.live.mockImplementationOnce(async ({ now: when }) => found(when));
    asked.hands.mockImplementationOnce(() => held.promise);
    const before = asked.reopenings.mock.calls.length;
    const refreshing = service.get("live");
    await settle();
    expect(asked.reopenings.mock.calls.length).toBe(before + 1);
    await service.gotIt([`${HOST}/${changes.events[0].id}`], true);
    held.resolve(new Map());
    await refreshing;
    expect(saved.at(-1)!.hosts[HOST].changes.gotIt).toEqual([changes.events[0].id]);
  });

  it("HIS-07: GitHub's lookups say the same: one left out failed, a null one is gone", async () => {
    const h = harness();
    const ended = { id: "PR_77", number: 77, title: "T", url: "u", merged: true, mergedAt: at(0), closedAt: at(0), repository: { nameWithOwner: REPO }, mergedBy: { login: "carol" }, assignees: { nodes: [{ login: "carol" }] }, timelineItems: { nodes: [] } };
    h.github.live.mockImplementation(async (_config, when) => {
      const { data, details } = fixture(when);
      return { data: { ...data, ended: { nodes: [ended] } }, details };
    });
    await h.start();
    expect([h.github.hands.mock.lastCall, h.saved.at(-1)!.changes.events]).toEqual([[["PR_77"]], []]);
    h.github.hands.mockImplementationOnce(async () => new Map([["PR_77", null]]));
    await h.service.get("live");
    expect(h.saved.at(-1)!.changes).toMatchObject({ events: [{ id: `merged:PR_77:${at(0)}`, actor: "carol" }], handed: { PR_77: "carol" } });
  });

  it("ATT-22, FRESH-03: what ended is finished work, as a card, with its branch and whoever merged it", async () => {
    const { refresh } = await refreshes();
    const own = endedModel(ours(`${REPO}#79`), mine, { merged: false, mergedAt: null });
    const { view } = await refresh({ ended: [endedModel(P, bob, { head: "fix-77" }), own, endedModel(ours(`${REPO}#80`), bob, { merged: false, mergedAt: null })] });
    expect(view.ownClosed).toMatchObject([
      { key: P, mergedBy: "bob", target: { headRefName: "fix-77" } },
      { key: own.key, closedUnmerged: true },
    ]);
  });
});

describe("pushes a source doesn't date", () => {
  const P = ours(`${REPO}#77`);
  const [mine, bob] = ["me", "bob"].map((login) => personAt(login, HOST));
  const reviews = [{ by: bob, state: "changes_requested" as const, at: at(0) }];
  // Changes requested after its last commit, on head `headCommit`.
  const change = (headCommit: string, fields: Partial<Change> = {}) => changeModel(P, mine, { headCommit, lastCommitAt: at(-MINUTE), decision: "changes_requested", reviews, ...fields });
  // A refresh of the other host, a minute after the last, finding these changes of mine.
  async function refreshed(h: Awaited<ReturnType<typeof both>>, ...changes: Change[]) {
    h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, () => ({ mine: changes })));
    h.jump(MINUTE);
    await h.service.get("live");
    const { live, heads } = h.saved.at(-1)!.hosts[HOST];
    return { item: live!.attention.items.find((item) => item.key === P), heads };
  }

  it("PRS-02: a head that changed since it was last seen is a push, though its commit kept its date, on every refresh after", async () => {
    const h = await both();
    expect((await refreshed(h, change("a"))).item).toMatchObject({ section: "changes", mineAt: at(-MINUTE) });
    for (let i = 0; i < 2; i++) expect((await refreshed(h, change("b"))).item).toMatchObject({ section: "wait_reviewer", mineAt: at(2 * MINUTE) });
    // Asked for changes again since.
    const again = [{ ...reviews[0], at: at(4 * MINUTE) }];
    expect((await refreshed(h, change("b", { reviews: again }))).item?.section).toBe("changes");
    expect((await refreshed(h, change("c", { reviews: again }))).item?.section).toBe("wait_reviewer");
  });

  it("PRS-02: the later of the last commit's date and the changed head counts, and a source's own push time before both", async () => {
    const h = await both();
    await refreshed(h, change("a"));
    expect((await refreshed(h, change("b", { lastCommitAt: at(90 * MINUTE) }))).item?.mineAt).toBe(at(90 * MINUTE));
    expect((await refreshed(h, change("c", { pushedAt: at(-2 * MINUTE) }))).item).toMatchObject({ section: "changes", mineAt: at(-2 * MINUTE) });
  });

  it("ATT-08: a new head on a change asking for my review is its author's activity", async () => {
    const h = await both();
    const asked = async (headCommit: string) => {
      h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, () => ({ mine: [], reviews: [changeModel(P, bob, { headCommit, lastCommitAt: at(0) })] })));
      h.jump(MINUTE);
      return (await h.service.get("live")).doing.flatMap(({ items }) => items).find((item) => item.key === P)?.othersActivityAt;
    };
    expect([await asked("a"), await asked("a"), await asked("b")]).toEqual([at(0), at(0), at(3 * MINUTE)]);
  });

  it("PRIV-01: heads are saved only of what's listed, outlive a restart, and go with the account", async () => {
    const h = await both();
    expect((await refreshed(h, change("a"), changeModel(ours(`${REPO}#78`), mine))).heads).toEqual({ [P]: { head: "a" }, [ours(`${REPO}#78`)]: { head: "oid" } });
    expect((await refreshed(h, change("a"))).heads).toEqual({ [P]: { head: "a" } });
    const state = JSON.parse(JSON.stringify(h.saved.at(-1))) as unknown;
    const restarted = await both({ state, start: false });
    restarted.source.live.mockImplementation(async ({ now: when }) => found(when, () => ({ mine: [change("b")] })));
    restarted.jump(5 * MINUTE);
    await restarted.service.start();
    await settle();
    await restarted.service.get("live");
    expect(restarted.saved.at(-1)!.hosts[HOST].heads).toEqual({ [P]: { head: "b", pushedAt: at(5 * MINUTE) } });
    const someone = found(new Date(START), (data) => ({ viewer: { ...data.viewer, login: "someone" }, mine: [change("c")] }));
    restarted.source.live.mockImplementation(async () => someone);
    restarted.source.history.mockImplementation(async () => ({ viewer: personAt("someone", HOST), merged: [], reviewed: [], closed: [], referenced: {} }));
    await restarted.service.get("live");
    expect(restarted.saved.at(-1)!.hosts[HOST].heads).toEqual({ [P]: { head: "c" } });
    expect((await refreshed(h)).heads).toBeUndefined();
  });

  it("PRS-02, PRIV-01: GitHub's commit date is its push, so a head that changed alone isn't one, and none is saved", async () => {
    const h = harness();
    const { pr, commit } = builders(new Date(START));
    const latestReviews = { nodes: [{ author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: at(0) }] };
    const sections = [];
    for (const headRefOid of ["a", "b"]) {
      h.github.live.mockImplementation(async (_config, when) => {
        const { data, details } = fixture(when);
        return { data: { ...data, mine: { nodes: [pr(77, { headRefOid, reviewDecision: "CHANGES_REQUESTED", latestReviews, commits: commit("SUCCESS", 1) })] } }, details };
      });
      await (headRefOid === "a" ? h.start() : h.service.get("live"));
      sections.push(h.saved.at(-1)!.live!.attention.items.find((item) => item.key === `${REPO}#77`)?.section);
    }
    expect([sections, h.saved.at(-1)!.heads]).toEqual([["changes", "changes"], undefined]);
  });
});

describe("extra refreshes", () => {
  const paseo = {} as Parameters<AttentionService["turnEnded"]>[0];
  const calls = ({ github, source }: Awaited<ReturnType<typeof both>>) => [github.live.mock.calls.length, source.live.mock.calls.length];

  it("FRESH-04: a turn in a session on one's item refreshes only that one, after its own settling time", async () => {
    const h = await both();
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a1", KEY), startedAgent("a2", OTHER_KEY), paseoAgent("none")], workspaces: [] });
    await h.service.turnEnded(paseo, { id: "a2", parentAgentId: null });
    await h.advance(SETTLES);
    expect(calls(h)).toEqual([1, 2]);
    await h.service.turnEnded(paseo, { id: "a1", parentAgentId: null });
    await h.advance(SETTLE_MS);
    expect(calls(h)).toEqual([2, 2]);
  });

  it("GH-01, FRESH-04: each has a budget of its own: one's extra refresh doesn't put off the other's, nor meet its turn", async () => {
    const h = await both();
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a1", KEY), startedAgent("a2", OTHER_KEY)], workspaces: [] });
    await h.service.turnEnded(paseo, { id: "a1", parentAgentId: null });
    await h.advance(SETTLE_MS);
    await h.service.turnEnded(paseo, { id: "a1", parentAgentId: null });
    // GitHub's next waits for its gap; the other's doesn't.
    await h.service.turnEnded(paseo, { id: "a2", parentAgentId: null });
    await h.advance(SETTLE_MS);
    expect(calls(h)).toEqual([2, 2]);
    await h.advance(5 * MINUTE);
    expect(calls(h)).toEqual([3, 2]);
  });

  it.each(["github", "other"] as const)("FRESH-01: checks running on %s refresh only it, until none do", async (running) => {
    const h = await both({ start: false });
    if (running === "github") h.github.live.mockImplementationOnce(async (_config, when) => fixture(when));
    else h.source.live.mockImplementationOnce(async ({ now: when }) => found(when));
    await h.start();
    await h.advance(5 * MINUTE);
    expect(calls(h)).toEqual(running === "github" ? [2, 1] : [1, 2]);
    await h.advance(30 * MINUTE);
    expect(calls(h)).toEqual(running === "github" ? [2, 1] : [1, 2]);
  });

  it("FRESH-01, GH-01: a verdict the other is still working out refreshes only it, on the budget checks have, until it's known", async () => {
    const h = await both({ start: false });
    const checking = (data: LiveFound["data"]) => ({ mine: data.mine.map((pr) => ({ ...pr, checks: "passing" as const, checking: pr.key === OTHER_KEY })) });
    for (let i = 0; i < 2; i++) h.source.live.mockImplementationOnce(async ({ now: when }) => found(when, checking));
    await h.start();
    await h.advance(5 * MINUTE);
    expect(calls(h)).toEqual([1, 2]);
    await h.advance(45 * MINUTE);
    expect(calls(h)).toEqual([1, 3]);
  });

  it("FRESH-01: the schedule, ⟳ and the screen opening refresh both", async () => {
    const h = await both();
    await h.service.get("live");
    expect(calls(h)).toEqual([2, 2]);
    h.jump(5 * MINUTE);
    await h.service.get(undefined, false, undefined, true);
    await settle();
    expect(calls(h)).toEqual([3, 3]);
    await h.advance(60 * MINUTE);
    expect(calls(h)).toEqual([4, 4]);
  });

  it("FRESH-03: a merge seen live on the other has only its History fetched", async () => {
    const h = await both();
    h.source.live.mockImplementation(async ({ now: when }) => ({
      ...found(when, () => ({ ended: [endedModel(ours(`${REPO}#77`), personAt("me", HOST), { closedAt: at(0), mergedAt: at(0) })] })),
    }));
    await h.service.get("live");
    await h.advance(SETTLES);
    expect([h.github.history.mock.calls.length, h.source.history.mock.calls.length]).toEqual([1, 2]);
  });
});

describe("another account on a host", () => {
  const as = (login: string) => async ({ now: when }: { now: Date }) => found(when, (data) => ({ viewer: { ...data.viewer, login }, mine: [], reviews: [], mentions: [], involved: [] }));
  const historyAs = (login: string) => async () => ({ viewer: { host: HOST, login }, merged: [], reviewed: [], closed: [], referenced: {} });

  it("PRIV-01, ATT-08: drops what's cached, pending and noted from the last one, keeps dismissals, and leaves the other source alone", async () => {
    const { service, source, github, saved } = await both();
    await service.dismiss(KEY);
    await service.dismiss(OTHER_KEY);
    await service.act(KEY, async () => {}, updating);
    await service.act(OTHER_KEY, async () => {}, updating);
    const before = structuredClone(saved.at(-1)!);
    expect(before.hosts[HOST].changes.events.length).toBeGreaterThan(0);
    const listing = source.live.getMockImplementation()!;
    source.live.mockImplementation(as("someone"));
    source.history.mockImplementation(historyAs("someone"));
    const view = await service.get("live");
    await settle();
    const after = saved.at(-1)!;
    expect(after.hosts[HOST]).toMatchObject({ account: "someone", pending: {}, changes: { events: [], assigned: {} }, dismissed: before.hosts[HOST].dismissed, groups: before.hosts[HOST].groups });
    expect(after.hosts[HOST].history!.items).toEqual([]);
    expect([view.logins, view.pending]).toEqual([{ [HOST]: "someone" }, 1]);
    expect([after.pending, after.dismissed, after.account, after.history]).toEqual([before.pending, before.dismissed, "me", before.history]);
    expect([source.history.mock.calls.length, github.history.mock.calls.length]).toEqual([2, 1]);
    // Its own refreshes don't prune the last account's dismissals: back as me, what I dismissed still is.
    await service.get("live");
    source.live.mockImplementation(listing);
    source.history.mockImplementation(historyAs("me"));
    const back = await service.get("live");
    expect([back.dismissed.doing, doing(back).includes(OTHER_KEY)]).toEqual([2, false]);
  });

  it("PRIV-01: the same login in other case, or a failed fetch, is no change", async () => {
    const { service, source, saved } = await both();
    await service.act(OTHER_KEY, async () => {}, updating);
    const { changes } = saved.at(-1)!.hosts[HOST];
    source.live.mockRejectedValueOnce(new Error("signed out"));
    await service.get("live");
    source.live.mockImplementationOnce(async ({ now: when }) => found(when, (data) => ({ viewer: { ...data.viewer, login: "ME" } })));
    const view = await service.get("live");
    await settle();
    expect([view.pending, source.history.mock.calls.length]).toEqual([1, 1]);
    expect(saved.at(-1)!.hosts[HOST].changes).toEqual(changes);
  });

  it("PRIV-01: seen by History first, an answer still on its way from the last account is dropped, and asked again", async () => {
    const { service, source, saved } = await both();
    const held = deferred<LiveFound>();
    source.live.mockImplementationOnce(() => held.promise);
    const slow = service.get("live");
    await settle();
    source.live.mockImplementation(as("someone"));
    source.history.mockImplementation(historyAs("someone"));
    await service.get("history");
    held.resolve(found(new Date(START)));
    await slow;
    await settle();
    expect(saved.at(-1)!.hosts[HOST].account).toBe("someone");
    expect(saved.at(-1)!.hosts[HOST].live!.attention).toMatchObject({ login: "someone", items: [] });
    expect(source.live).toHaveBeenCalledTimes(3);
    // Nothing of the new account's was dropped for it.
    expect(saved.at(-1)!.hosts[HOST].history).not.toBeNull();
    expect(source.history).toHaveBeenCalledTimes(2);
  });

  it("GH-01: two feeds that never agree on the account don't fetch each other for ever", async () => {
    const { service, source } = await both();
    source.history.mockImplementation(historyAs("someone"));
    await service.get("live");
    await service.get("history");
    await settle();
    expect(source.live.mock.calls.length + source.history.mock.calls.length).toBeLessThan(8);
  });

  it("PRIV-01: an old state's account is its live feed's, so another's first answer drops what's from it; with none known nothing is", async () => {
    const restart = async (state: unknown) => {
      const h = harness({ refreshMinutes: 60 }, undefined, { state });
      h.github.live.mockImplementation(async (_config, when) => {
        const { data, details } = fixture(when);
        return { data: { ...data, viewer: { ...data.viewer, login: "someone" } }, details };
      });
      h.github.history.mockRejectedValue(new Error("down"));
      await h.start();
      await h.service.get("live");
      return h.saved.at(-1)!;
    };
    const changed = await restart(stateBefore);
    expect([changed.account, changed.pending, changed.changes.events, changed.history, changed.closedAsks]).toEqual(["someone", {}, [], null, {}]);
    expect([changed.dismissed, changed.keptOpen, changed.kept]).toEqual([stateBefore.dismissed, stateBefore.keptOpen, stateBefore.kept]);
    const unknown = await restart({ ...stateBefore, live: null });
    expect([unknown.account, unknown.history, unknown.changes.events.length]).toEqual(["someone", stateBefore.history, stateBefore.changes.events.length]);
  });

  // Someone else signs in on the other host while `change` is still on its way there.
  async function actedAcross(change: Parameters<AttentionService["act"]>[2]) {
    const h = await both();
    const [theirs] = (await h.service.get(undefined, true)).closeAsks!.filter(({ key }) => key.startsWith(HOST));
    const held = deferred();
    const late = h.service.act(theirs.key, () => held.promise, change);
    const history = (await h.source.history.getMockImplementation()!({} as never, new Date(START), "UTC"))!;
    h.source.live.mockImplementation(as("someone"));
    h.source.history.mockImplementation(async () => ({ ...history, viewer: { host: HOST, login: "someone" } }));
    await h.service.get("live");
    await settle();
    const own = () => h.saved.at(-1)!.hosts[HOST];
    return { ...h, key: theirs.key, held, late, own };
  }

  it("PRIV-01, FRESH-02: a change the last one's tap made late isn't the new one's, whose lists are fetched again", async () => {
    const { service, source, held, late, own, advance } = await actedAcross({ kind: "finished" });
    const calls = [source.live.mock.calls.length, source.history.mock.calls.length];
    held.resolve();
    expect(await late).toMatchObject({ pending: 0, logins: { [HOST]: "someone" } });
    await service.setScopes([]); // saves
    expect([own().pending, own().closedAsks]).toEqual([{}, {}]);
    await advance(SETTLES);
    expect([source.live.mock.calls.length, source.history.mock.calls.length]).toEqual(calls.map((count) => count + 1));
  });

  it("PRIV-01, ATT-14: an Undo the last one tapped late takes nothing back of the new one's", async () => {
    const { service, key, held, late, own } = await actedAcross(null);
    await service.act(key, async () => {}, { kind: "finished" });
    const { pending, closedAsks } = structuredClone(own());
    expect([Object.keys(pending), Object.keys(closedAsks)]).toEqual([[key], [key]]);
    held.resolve();
    expect((await late).history.some((item) => item.key === key)).toBe(true);
    await service.setScopes([]); // saves
    expect([own().pending, own().closedAsks]).toEqual([pending, closedAsks]);
  });

  it("NXT-04: My repos are the new account's from the first refresh", async () => {
    const h = harness({ nextUp: { mine: true } });
    await h.start();
    h.github.live.mockImplementation(async (_config, when) => {
      const { data, details } = fixture(when);
      return { data: { ...data, viewer: { ...data.viewer, login: "someone" } }, details };
    });
    await h.service.get("live");
    const asked = h.github.live.mock.calls.map(([, , unclaimed]) => unclaimed[0].query.match(/user:(\S+)/)![1]);
    expect(asked).toEqual(["me", "me", "someone"]);
  });
});

describe("hosts while running", () => {
  const paseo = {} as Parameters<AttentionService["turnEnded"]>[0];
  const calls = ({ github, source }: Awaited<ReturnType<typeof both>>) => [github.live.mock.calls.length, github.history.mock.calls.length, source.live.mock.calls.length, source.history.mock.calls.length];
  const isShown = (view: AttentionView) => JSON.stringify({ ...view, config: null }).includes(HOST);

  // The other host's adapter, signed in or not as a test says.
  async function signing(on: boolean, options: Both = {}) {
    const look = vi.fn(async (source: Source) => (on ? [source] : []));
    const h = await both({ ...options, signedIn: look });
    return { ...h, look, signIn: (to: boolean) => ((on = to), h.service.look()) };
  }

  it("SRC-01: one signed in to while running is found on the schedule and fetched, GitHub no more than it was", async () => {
    const h = await signing(false);
    expect([calls(h), isShown(await now(h.service))]).toEqual([[1, 1, 0, 0], false]);
    await expect(h.service.act(OTHER_KEY, async () => {}, updating)).rejects.toThrow(HOST);
    h.look.mockImplementation(async (source) => [source]);
    await h.advance(60 * MINUTE);
    expect([calls(h), doing(await now(h.service)).includes(OTHER_KEY)]).toEqual([[2, 1, 1, 1], true]);
    await h.advance(60 * MINUTE);
    expect([calls(h), h.look.mock.calls.length]).toEqual([[3, 1, 2, 1], 3]);
  });

  it("SRC-01: looked for at the start, on the schedule, when asked and after its own fetch failed; not per refresh, nor for GitHub's", async () => {
    const h = await signing(true);
    expect([calls(h), h.look.mock.calls.length]).toEqual([[1, 1, 1, 1], 1]);
    for (const feed of ["live", "history"] as const) await h.service.get(feed);
    h.github.live.mockRejectedValueOnce(new Error("signed out"));
    await h.service.get("live");
    expect(h.look).toHaveBeenCalledTimes(1);
    h.source.live.mockRejectedValueOnce(new Error("signed out"));
    h.look.mockResolvedValueOnce([]);
    await h.service.get("live");
    await settle();
    expect([h.look.mock.calls.length, isShown(await now(h.service))]).toEqual([2, false]);
  });

  it("SRC-01: an adapter that can't tell changes nothing; one that's late holds up neither the first list nor GitHub, and is asked once", async () => {
    const h = await signing(true);
    h.look.mockRejectedValueOnce(new Error("down"));
    await h.service.look();
    expect(isShown(await now(h.service))).toBe(true);
    const late = deferred<Source[]>();
    const slow = await signing(true, { start: false });
    slow.look.mockImplementation(() => late.promise);
    const started = slow.service.start();
    await settle();
    expect(doing(await now(slow.service))).toContain(KEY);
    await slow.advance(10_000);
    await started;
    await slow.advance(60 * MINUTE);
    expect([calls(slow), slow.look.mock.calls.length]).toEqual([[2, 1, 0, 0], 1]);
    late.resolve([slow.source]);
    await settle();
    expect(doing(await now(slow.service))).toContain(OTHER_KEY);
  });

  it("SET-01, GH-01: GitHub is listed also while its requests fail, and costs no more with an adapter beside it", async () => {
    const h = await signing(false, { start: false });
    h.github.live.mockRejectedValue(new Error("gh auth login"));
    await h.start();
    const view = await now(h.service);
    expect([view.feeds.live.error, isClear({ ...view, doing: [] })]).toEqual(["gh auth login", false]);
    expect(await h.service.sourceAt().cliStatus()).toMatchObject({ found: true });
    const requests = async (run: Awaited<ReturnType<typeof both>>) => {
      await run.service.act(KEY, async () => {}, updating);
      await run.advance(60 * MINUTE);
      return Object.fromEntries(Object.entries(run.github).map(([name, asked]) => [name, asked.mock.calls.length]));
    };
    const alone = harness({ refreshMinutes: 60 });
    alone.github.live.mockImplementation(async (_config, when) => checksDone(fixture(when)));
    await alone.start();
    const expected = await requests(alone as Awaited<ReturnType<typeof both>>);
    expect(await requests(await signing(true))).toEqual(expected);
  });

  // The other host with a change pending and its follow-up planned, an extra refresh planned, and a fetch, a History fetch
  // and a change on their way.
  async function busy(options: Both = {}) {
    const h = await signing(true, options);
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a1", OTHER_KEY)], workspaces: [] });
    const held = { live: deferred<LiveFound>(), history: deferred<Awaited<ReturnType<Source["history"]>>>(), act: deferred() };
    h.source.live.mockImplementationOnce(() => held.live.promise);
    h.source.history.mockImplementationOnce(() => held.history.promise);
    const hands = vi.spyOn(h.source, "hands");
    for (const feed of ["live", "history"] as const) void h.service.refresh(feed);
    void h.service.refresh("live", true); // another, queued behind the first
    await settle();
    await h.advance(10_000); // ⟳ waits no longer
    await h.service.act(OTHER_KEY, async () => {}, updating);
    await h.service.turnEnded(paseo, { id: "a1", parentAgentId: null });
    const acting = h.service.act(ours(`${REPO}#103`), () => held.act.promise, { kind: "finished" });
    await settle();
    const own = () => h.saved.at(-1)!.hosts[HOST];
    // Everything on its way arrives, and whatever was planned would come due.
    const late = async () => {
      held.live.resolve(found(new Date(START), () => ({ mine: [] })));
      held.history.resolve({ viewer: { host: HOST, login: "someone" }, merged: [], reviewed: [], closed: [], referenced: {} });
      held.act.resolve();
      await acting;
      await settle();
      await h.advance(60 * MINUTE);
      expect(hands).not.toHaveBeenCalled();
    };
    return { ...h, own, before: structuredClone(own()), late };
  }

  it("PRIV-01, FRESH-02: one signed out of isn't shown or fetched, its timers stop, what was on its way changes nothing, and it's back as it was", async () => {
    const h = await busy();
    expect(Object.keys(h.before.pending)).toEqual([OTHER_KEY]);
    expect(h.waiting()).toBeGreaterThan(1);
    const before = calls(h);
    await h.signIn(false);
    const view = await now(h.service);
    expect([isShown(view), view.pending, h.waiting()]).toEqual([false, 0, 1]); // the schedule's
    await h.late();
    expect([calls(h).slice(2), h.waiting()]).toEqual([before.slice(2), 1]);
    await h.service.setScopes([]); // saves
    expect(h.own()).toEqual(h.before);
    // Shown at once, before its fetch answers.
    const held = deferred<LiveFound>();
    h.source.live.mockImplementationOnce(() => held.promise);
    const github = calls(h).slice(0, 2);
    await h.signIn(true);
    const back = await now(h.service);
    expect([doing(back).includes(OTHER_KEY), back.feeds.live.refreshing, back.feeds.live.fetchedAt]).toEqual([true, true, at(0)]);
    await settle();
    expect([calls(h).slice(0, 2), calls(h)[2]]).toEqual([github, before[2] + 1]);
    held.resolve(found(new Date(START), () => ({ mine: [] })));
    await settle();
    expect(doing(await now(h.service))).not.toContain(OTHER_KEY);
  });

  it("SRC-01, PRIV-01: switched off in config.json is the same, for a host already fetching too, and on again it's back", async () => {
    const config: Record<string, unknown> = {};
    const h = await busy({ config });
    config.hostsOff = [` ${HOST.toUpperCase()}`];
    void h.service.get("live"); // GitHub's fetch reads it
    await settle();
    await h.advance(10_000); // ⟳ waits no longer
    const before = calls(h);
    expect([isShown(await now(h.service)), h.waiting()]).toEqual([false, 1]);
    await expect(h.service.act(OTHER_KEY, async () => {}, updating)).rejects.toThrow(`${HOST} is switched off in config.json.`);
    await h.late();
    expect([calls(h).slice(2), h.own()]).toEqual([before.slice(2), h.before]);
    config.hostsOff = [];
    await h.service.get("live");
    await settle();
    expect([doing(await now(h.service)).includes(OTHER_KEY), calls(h)[2]]).toEqual([true, before[2] + 1]);
  });

  it("SRC-01, SET-01: GitHub switched off with another on isn't shown, fetched or asked for, and back as it was", async () => {
    const config: Record<string, unknown> = { orgs: ["acme"] };
    const h = await signing(true, { config });
    await h.service.dismiss(KEY);
    await h.service.act(`${REPO}#103`, async () => {}, updating);
    const { hosts: _, ...github } = structuredClone(h.saved.at(-1)!);
    const alone = h.github.live.mock.calls.length;
    config.hostsOff = ["github.com"];
    h.source.live.mockRejectedValueOnce(new Error("down"));
    await h.service.get("live");
    const view = await h.service.get("live");
    expect([onGitHub(doing(view)), view.login, view.logins, view.newIssue.repos]).toEqual([[], null, { [HOST]: "me" }, []]);
    expect([view.feeds.live.error, isClear({ ...view, doing: [] }), h.service.isListed("github.com")]).toEqual([null, true, false]);
    await h.advance(60 * MINUTE);
    expect([h.github.live.mock.calls.length, h.github.probeProjects.mock.calls.length, h.waiting()]).toEqual([alone, 1, 1]);
    expect(() => h.service.sourceAt()).toThrow("switched off");
    expect(h.saved.at(-1)).toMatchObject({ live: github.live, history: github.history, dismissed: github.dismissed, pending: github.pending });
    delete config.hostsOff;
    await h.service.get("live");
    await settle();
    const back = await now(h.service);
    expect([onGitHub(doing(back)).length > 0, Object.keys(h.saved.at(-1)!.dismissed), back.login, h.github.live.mock.calls.length]).toEqual([true, [KEY], "me", alone + 1]);
  });

  it("ATT-18, SRC-01: with every host switched off there's nowhere to look, nothing is calm or fetched, and one on again is noticed", async () => {
    const config: Record<string, unknown> = { hostsOff: ["github.com", HOST] };
    const h = await signing(true, { config });
    const view = await h.service.get("live");
    expect(view).toMatchObject({ count: 0, login: null, history: [], newIssue: { repos: [] }, feeds: { live: { error: "Nowhere to look yet.", refreshing: false }, history: { error: "Nowhere to look yet." } } });
    expect([isClear(view), waitingClear(view), historyClear(view, 0), nextUpClear(view)]).toEqual([false, false, false, "setup"]);
    await h.advance(60 * MINUTE);
    expect(calls(h)).toEqual([0, 0, 0, 0]);
    config.hostsOff = [HOST];
    expect(doing(await h.service.get("live"))).toContain(KEY);
    config.hostsOff = ["github.com", HOST];
    await h.service.get("live");
    config.hostsOff = ["github.com"];
    await h.advance(60 * MINUTE);
    expect(doing(await now(h.service))).toEqual(expect.arrayContaining([OTHER_KEY]));
  });
});

describe("saved state", () => {
  const roundTrip = (state: unknown) => JSON.parse(JSON.stringify(state)) as unknown;

  it("PRIV-01: a restart shows both at once, before any fetch works, with what I did on each", async () => {
    const first = await both();
    await first.service.dismiss(KEY);
    await first.service.dismiss(OTHER_KEY);
    await first.service.act(ours(`${REPO}#103`), async () => {}, { kind: "gone" });
    const before = await now(first.service);
    const second = await both({ state: roundTrip(first.saved.at(-1)), start: false });
    second.github.live.mockImplementation(() => new Promise(() => {}));
    second.source.live.mockImplementation(() => new Promise(() => {}));
    await second.start();
    const after = await now(second.service);
    expect([doing(after), after.history, after.pending, after.dismissed]).toEqual([doing(before), before.history, 1, before.dismissed]);
  });

  it("PRIV-01: a source no longer listed isn't shown, and what's saved of it stays for when it's back", async () => {
    const first = await both();
    await first.service.dismiss(OTHER_KEY);
    const saved = roundTrip(first.saved.at(-1)) as { hosts: Record<string, unknown> };
    const alone = harness({ refreshMinutes: 60 }, undefined, { state: saved });
    await alone.start();
    await alone.service.setScopes(["backend"]);
    const view = await now(alone.service);
    expect(JSON.stringify({ ...view, config: null })).not.toContain(HOST);
    expect(view.feeds.live.error).toBeNull();
    expect(roundTrip(alone.saved.at(-1)!.hosts)).toEqual(saved.hosts);
    const back = await both({ state: roundTrip(alone.saved.at(-1)) });
    expect((await now(back.service)).dismissed.doing).toBe(1);
  });

  it("PRIV-01: GitHub's part is saved where it always was, so going back a version keeps it", async () => {
    const { service, saved } = await both();
    await service.dismiss(KEY);
    await service.dismiss(OTHER_KEY);
    const last = saved.at(-1)!;
    expect(Object.keys(last.dismissed)).toEqual([KEY]);
    expect([last.live, last.history].every((feed) => !!feed && !JSON.stringify(feed).includes(HOST))).toBe(true);
  });

  it("PRIV-01: a source whose saved part is broken loses only that", async () => {
    const first = await both();
    await first.service.dismiss(KEY);
    await first.service.dismiss(OTHER_KEY);
    const saved = roundTrip(first.saved.at(-1)) as { hosts: Record<string, Record<string, unknown>> };
    saved.hosts[HOST].live = { fetchedAt: 1 };
    saved.hosts["other.example"] = "nonsense" as never;
    const { service } = await both({ state: saved, start: false });
    await service.start();
    const view = await now(service);
    expect(onGitHub(doing(view))).toEqual(doing(view));
    await settle();
    expect((await now(service)).dismissed.doing).toBe(2);
  });
});
