import { describe, expect, it, vi } from "vitest";
import { type AttentionView, loginAt, type SourceAction } from "../shared/attention";
import { asksReviewers, issueOffers, sheetPlan } from "../shared/item-view";
import { wrapItems } from "../shared/wrap-up";
import { renderPrompt } from "../shared/prompts";
import { feedLine, waitHint } from "../shared/hosts";
import { historyClear, isClear, nextUpClear, waitingClear } from "../shared/still";
import { agent, changeModel, endedModel, issueModel, mergedChangeModel, paseoAgent, personAt, sheetDetail, startedAgent } from "../shared/test-builders";
import { GITHUB_HOST } from "../shared/identity";
import { EMPTY_LEDGER } from "./changes";
import type { AttentionService } from "./service";
import { REPO } from "./mock/preview-github";
import { fixtureChanges } from "./mock/preview";
import {
  at,
  both,
  type Both,
  type BothOptions,
  deferred,
  doing,
  finished,
  fixtureHas,
  fixtureHost,
  finds,
  harness,
  HOST,
  mergedModel,
  MINUTE,
  noHistory,
  noted,
  notedOn,
  notes,
  now,
  onHost,
  only,
  ours,
  restarted,
  settle,
  SETTLES,
  START,
} from "./test-harness";
import type { Change, HistoryData } from "./model";
import type { MockAdapter } from "./mock/source";
import { SETTLE_MS } from "./view";

// Two sources: GitHub, and one made up with the same repositories, numbers and people on another host (#81). Neither may
// notice how the other is doing.

const KEY = `${REPO}#102`; // a PR of mine in Doing
const OTHER_KEY = ours(KEY);
const ANOTHER = `${REPO}#108`; // and another
const updating = { kind: "chip", chip: { text: "updating", tone: "neutral" } } as const;
const paseo = {} as Parameters<AttentionService["turnEnded"]>[0];
const chips = (view: AttentionView, key: string) =>
  view.doing
    .flatMap((section) => section.items)
    .find((item) => item.key === key)
    ?.chips.map((chip) => chip.text);
const onGitHub = (keys: string[]) => keys.filter((key) => !key.startsWith(HOST));
const theirs = (keys: string[]) => keys.filter((key) => key.startsWith(HOST));
const isShown = (view: AttentionView) => JSON.stringify({ ...view, config: null }).includes(HOST);

describe("one view of two sources", () => {
  it("ATT-01, FRESH-01: shows both, each in the order it has alone", async () => {
    const alone = harness({ refreshMinutes: 60 });
    await alone.start();
    const expected = await now(alone.service);
    const { service, start } = harness({ refreshMinutes: 60 }, { mocks: (clock) => [fixtureHost(HOST, clock)] });
    await start();
    const view = await now(service);
    expect(onGitHub(doing(view))).toEqual(doing(expected));
    expect(theirs(doing(view))).toEqual(doing(expected).map(ours));
    for (const { items } of view.doing) {
      const times = items.map((item) => item.othersActivityAt);
      expect(times).toEqual([...times].sort().reverse()); // newest first, whoever's
    }
    expect(view.count).toBe(2 * expected.count);
    expect(onGitHub(finished(view))).toEqual(finished(expected));
    expect(onGitHub(view.newIssue.repos)).toEqual(expected.newIssue.repos);
  });

  it("NXT-02, NXT-06: Next up ranks by priority, effort, then age across both", async () => {
    const { service, other, start } = await both({ config: { nextUp: { effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] } } }, start: false });
    const pick = (number: number, priority: string | undefined, effort: string | undefined, createdAt: string) =>
      issueModel(ours(`${REPO}#${number}`), {
        createdAt,
        sources: ["org:acme"],
        fields: [
          { name: "Priority", value: priority, options: ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"] },
          { name: "Effort", value: effort, options: ["🐟 Tiny (< 4h)", "🐇 Small (0.5-2d)", "🐂 Medium (2-5d)", "🦑 Large (1-2w)"] },
        ],
      });
    // GitHub's, in order: P3s 161 tiny, 162 small (30 days old), 163 small (8 days old), 164 large, then 166 medium and 165.
    finds(other, () => ({
      unclaimed: [pick(1, "🏝 P3 Low", "🐇 Small (0.5-2d)", at(-20 * 86_400_000)), pick(2, "🏝 P3 Low", "🐂 Medium (2-5d)", at(0)), pick(3, undefined, undefined, at(-999 * 86_400_000))],
    }));
    await start();
    const view = await now(service);
    const order = view.unclaimed.map(({ key, number }) => (key.startsWith(HOST) ? `other ${number}` : number));
    expect(order.slice(order.indexOf(161))).toEqual([161, 162, "other 1", 163, "other 2", 164, 166, "other 3", 165]);
    // Where it came from isn't taken for GitHub's org of that name in the filter.
    expect(view.unclaimed.find(({ key }) => key === ours(`${REPO}#1`))!.sources).not.toContain("org:acme");
  });
});

describe("people on two hosts", () => {
  it("WAI-01, WAI-03: the same login in Waiting is two people, each with the work that waits on them there", async () => {
    const { waiting } = await now((await both()).service);
    const bobs = waiting.filter(({ who }) => who && !who.team && who.login === "bob");
    const work = bobs.map(({ items }) => items.map((item) => item.key)).sort((a, b) => String(a).localeCompare(String(b)));
    expect(work).toHaveLength(2);
    expect(onGitHub(work[0])).toEqual(work[0]);
    expect(work[1]).toEqual(work[0].map(ours));
  });

  it("ATT-20, PRS-12: who I am is the item's own host's account, on its card and when picking reviewers", async () => {
    const { service, other, start } = await both({ start: false });
    finds(other, (data) => ({ viewer: { ...data.viewer, login: "acme" } }));
    other.has.history = {};
    await start();
    const view = await now(service);
    expect([loginAt(view, REPO), loginAt(view, ours(REPO)), loginAt(view, "elsewhere.example/acme/shop")]).toEqual(["me", "acme", null]);
    expect([service.reviewers(REPO).login, service.reviewers(ours(REPO)).login]).toEqual(["me", "acme"]);
  });
});

describe("prompts", () => {
  it("SES-04: a card's session is asked in its own host's words, until that host isn't listed", async () => {
    const config: Record<string, unknown> = {};
    const { service } = await both({ config });
    const view = await now(service);
    const prompt = (key: string, { hosts } = view) => renderPrompt("rebase", view.doing.flatMap(({ items }) => items).find((item) => item.key === key)!.target, "", view.config, hosts);
    expect(prompt(KEY)).toContain(`pull request ${KEY} `);
    expect(prompt(OTHER_KEY)).toContain(`merge request ${ours(`${REPO}!102`)} `);
    config.hostsOff = [HOST];
    const off = await service.get("live");
    expect(prompt(KEY, off)).toBe(prompt(KEY));
    expect(() => prompt(OTHER_KEY, off)).toThrow(`Attention Span doesn't work with ${HOST} yet.`);
  });
});

describe("one source failing", () => {
  it.each([
    ["github", "github.com"],
    ["other", HOST],
  ] as const)("FRESH-01, ATT-18: %s failing keeps its last items while the other updates, says which, and is never calm", async (failing, name) => {
    const { service, fail, publish, news, jump } = await both();
    const before = doing(await now(service));
    publish();
    fail(failing);
    jump(MINUTE);
    const view = await service.get("live");
    expect(doing(view)).toEqual(expect.arrayContaining(before));
    expect(await news()).toEqual([failing === "github" ? "other" : "github"]);
    expect(view.feeds.live).toMatchObject({ error: `${name}: down`, fetchedAt: at(0), refreshing: false });
    expect(view.feeds.history.error).toBeNull();
    expect(isClear({ ...view, doing: [] })).toBe(false);
    expect(waitingClear({ ...view, waiting: [] })).toBe(false);
    // Back again, it's calm.
    const again = await service.get("live");
    expect(isClear({ ...again, doing: [] })).toBe(true);
  });

  it("FRESH-01: one partly updated says which, beside another's failure", async () => {
    const { service, other, fail } = await both();
    other.partly("Something's missing.");
    expect((await service.get("live")).feeds.live).toMatchObject({ error: null, problems: [`${HOST}: Something's missing.`] });
    expect(isClear({ ...(await now(service)), doing: [] })).toBe(false);
    other.partly("Something's missing.", true);
    expect(isClear({ ...(await service.get("live")), doing: [] })).toBe(true);
    other.partly("Something's missing.", true);
    fail("github");
    expect((await service.get("live")).feeds.live).toMatchObject({ error: "github.com: down", problems: ["github.com: down", `${HOST}: Something's missing.`] });
  });

  it("ATT-18, ATT-20: GitHub never fetched yet, the other's items show, nothing is calm, and the other's account isn't taken for mine there", async () => {
    const { service, github, start } = await both({ start: false });
    for (const feed of ["live", "history"] as const) github.hold(feed);
    await start();
    const view = await now(service);
    expect(doing(view)).toContain(OTHER_KEY);
    expect(isClear({ ...view, doing: [] })).toBe(false);
    expect(historyClear({ ...view, history: [] }, 0)).toBe(false);
    expect([loginAt(view, REPO), loginAt(view, ours(REPO))]).toEqual([null, "me"]);
  });

  it("SET-01: a broken config.json is said once, not per host", async () => {
    const { service, store } = await both();
    store.loadConfig = () => Promise.reject(new Error("config.json is invalid"));
    expect((await service.get("live")).feeds.live.error).toBe("config.json is invalid");
  });

  it.each([
    ["GitHub", KEY, OTHER_KEY],
    ["the other", OTHER_KEY, KEY],
  ])("ATT-08, ATT-04: %s listing nothing forgets its own dismissals, and none of the other's nor what its stacks were", async (_name, own, not) => {
    const { service, github, other, publish } = await both();
    await service.dismiss(KEY);
    await service.dismiss(OTHER_KEY);
    const none = { mine: [], reviews: [], mentions: [], involved: [] };
    const nothing = (side: string) => {
      if (side === OTHER_KEY) return finds(other, () => none);
      github.has.live = { ...github.has.live, ...none };
    };
    nothing(own);
    expect((await service.get("live")).dismissed.doing).toBe(1);
    publish();
    const back = doing(await service.get("live"));
    expect([back.includes(own), back.includes(not)]).toEqual([true, false]);
    for (const side of [own, not]) nothing(side);
    await service.get("live");
    for (const of of [String, ours]) expect(service.groupKeysOf(of(`${REPO}#103`))).toContain(of(`${REPO}#104`));
  });
});

describe("hosts asking to wait", () => {
  it("GH-01: the header names the host that asked, until when, and the hosts that update as usual; the line above the lists says nothing of it", async () => {
    const { service, other, jump } = await both();
    other.wait(40_000);
    jump(MINUTE);
    const view = await service.get("live");
    expect(waitHint(view.feeds.live)).toMatch(/^GitLab asked for no more requests until \d.*, so its cards may be behind\. GitHub updates as usual\.$/);
    expect(feedLine(view.feeds.live)).toBeNull();
  });

  it("GH-01: each host that asked is named with its own time, and none else when none is left", async () => {
    const { service, github, other, jump } = await both();
    github.wait(60_000);
    other.wait(40_000);
    jump(MINUTE);
    const view = await service.get("live");
    expect(waitHint(view.feeds.live)).toMatch(/^GitHub asked for no more requests until \d.* and GitLab until \d.*, so their cards may be behind\.$/);
    expect(feedLine(view.feeds.live)).toBeNull();
  });

  it("GH-01: beside something another host left out, the line stays, saying it's waiting; beside another's failure, that it couldn't update", async () => {
    const partly = await both();
    partly.other.wait(40_000);
    partly.github.partly("Something's missing.");
    partly.jump(MINUTE);
    expect(feedLine((await partly.service.get("live")).feeds.live)?.text).toBe("Waiting to update");
    const failed = await both();
    failed.other.wait(40_000);
    failed.fail("github");
    failed.jump(MINUTE);
    const view = await failed.service.get("live");
    expect([waitHint(view.feeds.live), feedLine(view.feeds.live)?.text]).toEqual([expect.stringMatching(/^GitLab asked/), "Couldn't update"]);
  });
});

describe("one source answering late", () => {
  it("FRESH-01, FRESH-02: GitHub's refresh shows meanwhile, an action there ends, and the late answer changes nothing of it", async () => {
    const { service, other, advance, jump, publish, news } = await both();
    publish();
    // What it answers late.
    finds(other, () => ({ mine: [] }));
    const held = other.hold();
    jump(MINUTE);
    const pressed = service.get("live");
    await settle();
    await advance(10_000); // ⟳ waits for both, but not for ever
    expect((await pressed).feeds.live).toMatchObject({ refreshing: true, fetchedAt: at(0) });
    expect(await news()).toEqual(["github"]);
    expect((await service.act(KEY, async () => {}, updating)).pending).toBe(1);
    await advance(SETTLE_MS);
    const before = await now(service);
    expect(before.pending).toBe(0);
    held.release();
    await settle();
    const view = await now(service);
    expect(view.feeds.live).toMatchObject({ refreshing: false, fetchedAt: at(MINUTE) });
    expect(onGitHub(doing(view))).toEqual(onGitHub(doing(before)));
    expect(doing(view)).not.toContain(OTHER_KEY);
  });

  it("FRESH-01: the list isn't held up by a source that never answers", async () => {
    const { service, other, jump, advance } = await both();
    other.hold();
    jump(61 * MINUTE);
    const asked = service.get();
    await settle();
    await advance(10_000);
    expect(doing(await asked)).toContain(KEY);
    expect(doing(await service.get())).toContain(KEY); // at once, while it still hasn't
  });
});

describe("an action on one", () => {
  it.each([
    ["github", KEY, OTHER_KEY, SETTLE_MS],
    ["other", OTHER_KEY, KEY, SETTLES],
  ] as const)("FRESH-02: on %s shows there only, and ends with its own fetch once that one caught up, not with the other's", async (side, key, notKey, settles) => {
    const { service, advance, jump, publish, news, fail } = await both();
    jump(MINUTE);
    const acted = await service.act(key, async () => {}, updating);
    expect(chips(acted, key)).toContain("updating");
    expect(chips(acted, notKey)).not.toContain("updating");
    publish();
    await advance(settles - 1);
    expect(await news()).toEqual([]);
    await advance(1);
    expect(await news()).toEqual([side]);
    expect((await now(service)).pending).toBe(0);
    await service.act(key, async () => {}, updating);
    fail(side);
    await advance(settles);
    fail(side);
    expect((await service.get("live")).pending).toBe(1); // only the other's worked
  });

  it("FRESH-03, HIS-01: a merge on the other goes to History beside GitHub's PR of its number, fetching only its own", async () => {
    const { service, advance, publish, news } = await both();
    const view = await service.act(OTHER_KEY, async () => {}, { kind: "finished" });
    expect(finished(view)).toContain(OTHER_KEY);
    expect(doing(view)).not.toContain(OTHER_KEY);
    expect(doing(view)).toContain(KEY);
    publish();
    await advance(MINUTE);
    expect([await news("live"), await news("history")]).toEqual([["other"], ["other"]]);
  });

  it("SAFE-01: each host does its own, and one that isn't listed is refused by name before anything is changed", async () => {
    const { service, source } = await both();
    // Its own answer, whatever a mock says.
    source.defaultBranch = async () => "theirs";
    const branch = (repo: string) => service.source(repo).defaultBranch(repo);
    expect([await branch(REPO), await branch(ours(REPO))]).toEqual(["main", "theirs"]);
    expect(() => service.source("elsewhere.example/acme/shop")).toThrow("Attention Span doesn't work with elsewhere.example yet.");
    const work = vi.fn(async () => {});
    await expect(service.act("elsewhere.example/acme/shop#101", work, updating)).rejects.toThrow("elsewhere.example");
    expect(work).not.toHaveBeenCalled();
  });
});

describe("what a source can't do", () => {
  // The other host, where only these can be done.
  async function doingOnly(...changes: SourceAction[]) {
    const h = await both({ start: false });
    Object.assign(h.source, only(...changes));
    await h.start();
    const view = await now(h.service);
    const card = (key: string) => view.doing.flatMap(({ items }) => items).find((item) => item.key === key)!;
    return { ...h, view, card, offered: (number: number) => card(ours(`${REPO}#${number}`)).actions };
  }

  it("SAFE-01, ATT-06: isn't offered on its cards and in their sheets, which keep sessions, opening and dismissing; GitHub's keep everything", async () => {
    const { view, card, offered } = await doingOnly("requestReviewers");
    expect([121, 102, 110, 116, 126].map(offered)).toEqual([["reply", "review"], ["address"], ["refresh"], [], ["request_review"]]);
    const merges = `${REPO}#132`; // an issue, acting on its PR
    const sheet = (key: string) => sheetPlan(card(key), [], view).map((step) => ("label" in step ? step.label : step.kind));
    expect(sheet(merges)).toEqual(["Merge", "github", "start", "dismiss"]);
    expect(sheet(ours(merges))).toEqual(["github", "start", "dismiss"]);
    expect(card(ours(merges)).section).toBe("ready");
    const alone = harness({ refreshMinutes: 60 }, { gitHub: fixtureHas(GITHUB_HOST, new Date(START), { done: true }) });
    await alone.start();
    const actions = (of: AttentionView) => of.doing.flatMap(({ items }) => items.filter((item) => !item.key.startsWith(HOST)).map((item) => [item.key, item.actions]));
    expect(actions(view)).toEqual(actions(await now(alone.service)));
  });

  it("PRS-11: a draft is made ready without asking who should review it, where nobody can be asked", async () => {
    const draft = `${REPO}#116`;
    const says = ({ view, card }: Awaited<ReturnType<typeof doingOnly>>, key: string) => [asksReviewers(card(key), view), sheetDetail(card(key), "ready", view)!.includes("review")];
    const h = await doingOnly("setReady");
    expect(h.offered(116)).toEqual(["ready"]);
    expect([says(h, draft), says(h, ours(draft))]).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it("NXT-05, NXT-07, NXT-11: Next up starts an issue there without claiming it, and neither claims, gives back nor closes it", async () => {
    const { view } = await doingOnly("merge");
    const offers = (key: string, unclaimed: boolean) =>
      issueOffers(
        (unclaimed ? view.unclaimed : view.assigned).find((issue) => issue.key === key)!,
        unclaimed,
        view,
      );
    const [mine, free] = [`${REPO}#150`, `${REPO}#160`];
    expect(offers(free, true)).toEqual({ start: "Claim & start", claims: true, unclaims: false, closes: true });
    expect(offers(mine, false)).toEqual({ start: "Start", claims: false, unclaims: true, closes: true });
    const none = { start: "Start", claims: false, unclaims: false, closes: false };
    expect([offers(ours(free), true), offers(ours(mine), false)]).toEqual([none, none]);
  });

  it("ATT-24, ATT-22: Wrap up doesn't ask to close an issue there, and its merged PR's session is a row of its own", async () => {
    const { view } = await doingOnly();
    const merged = `${REPO}#194`;
    const rows = wrapItems(view, [agent("a", merged), agent("b", ours(merged))], new Date(START)).map(({ wrap }) => [wrap.itemKey, !!wrap.ask, wrap.sessions.map(({ id }) => id)]);
    expect(rows).toEqual(
      expect.arrayContaining([
        [`${REPO}#152`, true, ["a"]],
        [ours(merged), false, ["b"]],
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("ATT-01: is offered at once when it can be done since, before the next fetch", async () => {
    const { service, source, view } = await doingOnly();
    const offers = (of: AttentionView) => of.doing.flatMap(({ items }) => items).find((item) => item.key === ours(`${REPO}#122`))!.actions;
    expect(offers(view)).toEqual([]);
    Object.assign(source, { merge: async () => {} });
    expect(offers(await now(service))).toEqual(["merge"]);
  });
});

describe("what others did", () => {
  const bothNoted = () => both({ state: { hosts: { [GITHUB_HOST]: { changes: noted }, [HOST]: { changes: onHost(HOST, noted) } } } });

  it.each([KEY, OTHER_KEY])("HIS-07: Got it on %s's host leaves the other's note, though their providers' ids are the same, also after a restart, until Undo", async (key) => {
    const h = await bothNoted();
    const all = await now(h.service);
    expect(onGitHub(notedOn(all)).map(ours)).toEqual(theirs(notedOn(all)));
    const tapped = notes(all).find((note) => note.repo.startsWith(HOST) === key.startsWith(HOST))!;
    expect(notes(all).map((note) => note.closedAt!)).toEqual(
      notes(all)
        .map((note) => note.closedAt!)
        .sort()
        .reverse(),
    ); // newest first, whoever's
    const others = notedOn(all).filter((note) => note !== `${tapped.repo}#${tapped.number}`);
    expect(notedOn(await h.service.gotIt([tapped.change!.id], true))).toEqual(others);
    const again = await restarted(h);
    expect(notedOn(await now(again.service))).toEqual(others);
    expect(notedOn(await again.service.gotIt([tapped.change!.id], false))).toEqual(notedOn(all));
  });

  it("ATT-22, HIS-07: archiving acknowledges only what happened on that source's work", async () => {
    const { service } = await bothNoted();
    const key = `${REPO}#183`;
    const before = notedOn(await now(service));
    expect(notedOn(await service.acknowledge([ours(key)]))).toEqual(before.filter((note) => note !== ours(key)));
    expect(notedOn(await service.acknowledge([key]))).toEqual(before.filter((note) => note !== ours(key) && note !== key));
  });

  it("HIS-06: work out of my hands on one is still my finished work on the other", async () => {
    const [handed] = fixtureChanges(new Date(START)).filter((event) => event.kind === "took_over");
    const { service, github, other, start } = await both({ state: { hosts: { [GITHUB_HOST]: { changes: { ...EMPTY_LEDGER, events: [handed] } } } }, start: false });
    github.has.history = { merged: [mergedChangeModel(handed.key, at(-MINUTE), { title: "Split", url: "u" })] };
    other.has.history = { merged: [mergedModel(handed.number)] };
    await start();
    expect(finished(await now(service))).toEqual([ours(handed.key)]);
  });
});

describe("extra refreshes", () => {
  it("FRESH-04, GH-01: a turn in a session on one's item refreshes only that one, after its own settling time and on a budget of its own", async () => {
    const { service, paseo: port, advance, news, publish } = await both();
    vi.mocked(port.sessions).mockResolvedValue({ agents: [startedAgent("on GitHub", KEY), startedAgent("on the other", OTHER_KEY), paseoAgent("none")], workspaces: [] });
    const turn = (id: string) => service.turnEnded(paseo, { id, parentAgentId: null });
    publish();
    await turn("on GitHub");
    await advance(SETTLE_MS);
    expect(await news()).toEqual(["github"]);
    publish();
    await turn("on GitHub");
    await turn("on the other");
    await advance(SETTLES);
    expect(await news()).toEqual(["other"]);
    await advance(SETTLE_MS);
    expect(await news()).toEqual(["other"]); // GitHub's next waits for its gap
    await advance(5 * MINUTE);
    expect(await news()).toEqual(["github", "other"]);
  });

  const running = async ({ github }: Both) => void (github.has.live = fixtureHas(GITHUB_HOST, new Date(START)).live);
  const others =
    (change?: Parameters<typeof finds>[1]) =>
    async ({ other }: Both) =>
      finds(other, change);
  const checking = (data: { mine?: Change[] }) => ({ mine: data.mine!.map((pr) => ({ ...pr, checks: "passing" as const, checking: pr.key === OTHER_KEY })) });
  it.each([
    ["checks running on GitHub refresh", "github", running],
    ["checks running on the other refresh", "other", others()],
    ["a verdict the other is still working out refreshes", "other", others(checking)],
  ])("FRESH-01: %s only it, until it's known", async (_what, side, arrange) => {
    const h = await both({ start: false });
    await arrange(h);
    await h.start();
    h.publish();
    await h.advance(5 * MINUTE);
    expect(await h.news()).toEqual([side]);
    h.publish();
    await h.advance(30 * MINUTE);
    expect(await h.news()).toEqual([]);
  });

  it("FRESH-01: ⟳, the screen opening and the schedule refresh both", async () => {
    const { service, publish, news, jump, advance } = await both();
    const opened = async () => {
      jump(5 * MINUTE);
      await service.get(undefined, false, undefined, true);
      await settle();
    };
    for (const refresh of [() => service.get("live"), opened, () => advance(60 * MINUTE)]) {
      publish();
      await refresh();
      expect(await news()).toEqual(["github", "other"]);
    }
  });

  it("FRESH-03: a merge seen live on the other has only its History fetched", async () => {
    const { service, other, publish, news, advance } = await both();
    publish();
    finds(other, () => ({ ended: [endedModel(ours(`${REPO}#77`), personAt("me", HOST), { closedAt: at(0), mergedAt: at(0) })] }));
    await service.get("live");
    await advance(SETTLES);
    expect(await news("history")).toEqual(["other"]);
  });
});

describe("another account on a host", () => {
  // What `someone` signed in there has: one change ready to merge, and one merged.
  const THEIRS = ours(`${REPO}#77`);
  const DONE = ours(`${REPO}#78`);
  function signedInAs({ other }: Pick<Both, "other">, login: string) {
    finds(other, (data) => ({ viewer: { ...data.viewer, login }, mine: [changeModel(THEIRS, personAt(login, HOST))], reviews: [], mentions: [], involved: [] }));
    other.has.history = { merged: [mergedModel(78)] };
  }
  const isTheirs = (view: AttentionView) => {
    expect(view.logins).toEqual({ "github.com": "me", [HOST]: "someone" });
    expect(theirs(doing(view))).toEqual([THEIRS]);
    expect(theirs(finished(view))).toEqual([DONE]);
    expect(theirs(notedOn(view))).toEqual([]);
  };

  it("PRIV-01, ATT-08: shows nothing of the last one's and leaves the other source alone; back, what I dismissed or kept open still is", async () => {
    const h = await both();
    const { service } = h;
    const ask = theirs((await now(service)).closeAsks!.map(({ key }) => key))[0];
    await service.keepOpen(ask, true);
    await service.dismiss(KEY);
    await service.dismiss(OTHER_KEY);
    await service.act(ANOTHER, async () => {}, updating);
    await service.act(ours(ANOTHER), async () => {}, updating);
    const before = await now(service);
    expect(theirs(notedOn(before))).not.toEqual([]);
    signedInAs(h, "someone");
    await service.get("live");
    await settle();
    await service.get("live");
    for (const view of [await now(service), await now((await restarted(h)).service)]) {
      isTheirs(view);
      expect(onGitHub(doing(view))).toEqual(onGitHub(doing(before)));
      expect(onGitHub(finished(view))).toEqual(onGitHub(finished(before)));
      expect(chips(view, ANOTHER)).toContain("updating");
      expect(view.pending).toBe(1);
    }
    h.publish();
    await service.get("live");
    const back = await service.get("history");
    expect(doing(back)).toContain(ours(ANOTHER));
    expect(doing(back)).not.toContain(OTHER_KEY);
    expect(back.dismissed.doing).toBe(2);
    expect(theirs(back.closeAsks!.map(({ key }) => key))).toEqual([]);
  });

  it("PRIV-01: the same login in other case, or a failed fetch, is no change", async () => {
    const { service, other, fail } = await both();
    const acted = await service.act(ours(ANOTHER), async () => {}, updating);
    fail("other");
    await service.get("live");
    finds(other, (data) => ({ viewer: { ...data.viewer, login: "ME" } }));
    const view = await service.get("live");
    expect(view.pending).toBe(1);
    expect(view.history).toEqual(acted.history);
  });

  it("PRIV-01: seen by History first, an answer still on its way from the last account isn't shown, and the list is asked for again", async () => {
    const h = await both();
    const held = h.other.hold();
    const slow = h.service.get("live");
    await settle();
    signedInAs(h, "someone");
    const asked = h.other.hold();
    await h.service.get("history");
    held.release();
    await slow;
    await settle();
    expect(theirs(doing(await now(h.service)))).toEqual([]);
    asked.release();
    await settle();
    isTheirs(await now(h.service));
  });

  it("GH-01: two feeds that never agree on the account don't fetch each other for ever", async () => {
    const { service, source } = await both();
    source.history.mockResolvedValue({ ...noHistory, viewer: personAt("someone", HOST) });
    await service.get("live");
    await service.get("history");
    await settle();
    expect(source.live.mock.calls.length + source.history.mock.calls.length).toBeLessThan(8);
  });

  // Someone else signs in on the other host while `change`, to an issue asked to be closed there, is still on its way.
  async function actedAcross(change: Parameters<AttentionService["act"]>[2]) {
    const h = await both();
    const key = theirs((await now(h.service)).closeAsks!.map((ask) => ask.key))[0];
    const held = deferred();
    const late = h.service.act(key, () => held.promise, change);
    signedInAs(h, "someone");
    h.other.has.history = fixtureHas(HOST, new Date(START)).history;
    await h.service.get("live");
    await settle();
    return { ...h, key, held, late };
  }

  it("PRIV-01, FRESH-02: a change the last one's tap made late isn't shown as the new one's, whose lists are fetched again", async () => {
    const h = await actedAcross({ kind: "finished" });
    h.held.resolve();
    const view = await h.late;
    expect(view.pending).toBe(0);
    expect(finished(view)).not.toContain(h.key);
    expect(finished(await now((await restarted(h)).service))).not.toContain(h.key);
    signedInAs(h, "someone");
    await h.advance(SETTLES);
    isTheirs(await now(h.service));
  });

  it("PRIV-01, ATT-14: an Undo the last one tapped late takes nothing back of the new one's", async () => {
    const h = await actedAcross(null);
    await h.service.act(h.key, async () => {}, { kind: "finished" });
    h.held.resolve();
    for (const view of [await h.late, await now((await restarted(h)).service)]) {
      expect(view.pending).toBe(1);
      expect(finished(view)).toContain(h.key);
    }
  });
});

describe("hosts while running", () => {
  // The other host, signed in to or not as a test says, and its adapter's looks, to count no more than.
  async function signing(on: boolean, { start = true, ...options }: BothOptions = {}) {
    const h = await both({ ...options, start: false });
    const adapter = h.adapters.find(({ provider }) => provider === "gitlab") as MockAdapter;
    const look = vi.spyOn(adapter, "hosts");
    const signIn = (to: boolean) => void (h.other.has.login = to ? "me" : null);
    signIn(on);
    if (start) await h.start();
    return { ...h, adapter, look, signIn: (to: boolean) => (signIn(to), h.service.look()) };
  }

  it("SRC-01: one signed in to while running shows with the schedule, nothing is done there before, and it goes once its own fetch fails", async () => {
    const { service, other, advance, fail } = await signing(false);
    expect(isShown(await now(service))).toBe(false);
    await expect(service.act(OTHER_KEY, async () => {}, updating)).rejects.toThrow(HOST);
    other.has.login = "me";
    await advance(60 * MINUTE);
    expect(doing(await now(service))).toContain(OTHER_KEY);
    other.has.login = null;
    fail("other");
    await service.get("live");
    await settle();
    expect(isShown(await now(service))).toBe(false);
  });

  it("GH-01: GitHub's fetch failing asks no adapter where I'm signed in, as GitHub is listed all the same", async () => {
    const { service, look, fail } = await signing(true);
    const asked = look.mock.calls.length;
    fail("github");
    await service.get("live");
    await settle();
    expect(look.mock.calls.length).toBeLessThanOrEqual(asked);
  });

  it("SRC-01: an adapter that's late holds up neither the start nor GitHub, its host comes with a newer view, and one that can't tell changes nothing", async () => {
    const { service, other, adapter, look, advance, publish, news } = await signing(true, { start: false });
    const late = deferred();
    look.mockImplementation(async () => (await late.promise, [other.host]));
    await service.start();
    await settle();
    expect(doing(await now(service))).toContain(KEY);
    publish();
    await advance(60 * MINUTE);
    expect(await news()).toEqual(["github"]);
    const held = other.hold();
    const before = await now(service);
    expect(isShown(before)).toBe(false);
    late.resolve();
    await settle();
    const listed = await now(service);
    expect(Object.keys(listed.hosts!)).toContain(HOST);
    expect(listed.revision).toBeGreaterThan(before.revision);
    held.release();
    await settle();
    expect(await news()).toEqual(["github", "other"]);
    look.mockRestore();
    adapter.unsure = "fails";
    await service.look();
    expect(await news()).toEqual(["github", "other"]);
  });

  it.each(["signed out of", "switched off in config.json"])("PRIV-01, FRESH-02, SRC-01: one %s isn't shown or fetched, what was on its way changes nothing, and it's back as it was", async (how) => {
    const config: Record<string, unknown> = {};
    const h = await signing(true, { config });
    const { service, other, advance } = h;
    const turn = async (on: boolean) => {
      if (how === "signed out of") return h.signIn(on);
      config.hostsOff = on ? [] : [` ${HOST.toUpperCase()}`];
      void service.get("live"); // GitHub's fetch reads it
      await settle();
    };
    // A change pending there and its follow-up planned, an extra refresh planned, a refresh queued, and a fetch, a History
    // fetch and a change on their way.
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a1", OTHER_KEY)], workspaces: [] });
    // What it answers late: nothing of mine, and History another account's, which only a test can make it say.
    finds(other, () => ({ mine: [] }));
    const held = { live: other.hold("live"), history: deferred<HistoryData>(), act: deferred() };
    h.source.history.mockImplementationOnce(() => held.history.promise);
    for (const feed of ["live", "history"] as const) void service.refresh(feed);
    void service.refresh("live", true);
    await settle();
    await service.act(OTHER_KEY, async () => {}, updating);
    await service.turnEnded(paseo, { id: "a1", parentAgentId: null });
    const acting = service.act(ours(`${REPO}#152`), () => held.act.promise, { kind: "finished" }); // Wrap up asked to close it
    const before = await now(service);
    const fetched = () => h.source.live.mock.calls.length + h.source.history.mock.calls.length;
    const fetches = fetched();

    await turn(false);
    const off = await now(service);
    expect(isShown(off)).toBe(false);
    expect(off.revision).toBeGreaterThan(before.revision); // so the screen takes it
    await expect(service.act(OTHER_KEY, async () => {}, updating)).rejects.toThrow(how === "signed out of" ? `doesn't work with ${HOST}` : `${HOST} is switched off in config.json.`);
    held.live.release();
    held.history.resolve({ ...noHistory, viewer: personAt("someone", HOST) });
    held.act.resolve();
    await acting;
    await advance(60 * MINUTE);
    expect(isShown(await now(service))).toBe(false);
    expect(fetched()).toBeLessThanOrEqual(fetches);

    // Shown at once, before its fetch answers.
    const fresh = other.hold();
    await turn(true);
    const back = await now(service);
    expect(theirs(doing(back))).toEqual(theirs(doing(before)));
    expect(theirs(finished(back))).toEqual(theirs(finished(before)));
    expect(theirs(notedOn(back))).toEqual(theirs(notedOn(before)));
    expect(back.logins).toEqual(before.logins);
    fresh.release();
    await settle();
    expect(doing(await now(service))).not.toContain(OTHER_KEY);
  });

  it("SRC-01, SET-01: GitHub switched off with another on isn't shown or fetched, and is back as it was", async () => {
    const config: Record<string, unknown> = { repos: [REPO] };
    const h = await signing(true, { config });
    const { service, github } = h;
    await service.dismiss(KEY);
    const before = await now(service);
    const fetched = () => vi.mocked(github.source.live).mock.calls.length + vi.mocked(github.source.history).mock.calls.length;
    const fetches = fetched();
    config.hostsOff = ["github.com"];
    h.fail("other"); // its fetch is what reads it
    await service.get("live");
    const view = await service.get("live");
    expect(onGitHub(doing(view))).toEqual([]);
    expect(view).toMatchObject({ login: null, logins: { [HOST]: "me" } });
    expect(view.newIssue.repos.filter((repo) => !repo.startsWith(HOST))).toEqual([]);
    // GitHub's isn't waited for to be calm.
    expect(isClear({ ...view, doing: [] })).toBe(true);
    await h.advance(60 * MINUTE);
    expect(fetched()).toBeLessThanOrEqual(fetches);
    delete config.hostsOff;
    github.hold("live");
    void service.get("live");
    await settle();
    const back = await now(service);
    expect(onGitHub(doing(back))).toEqual(onGitHub(doing(before)));
    expect(back).toMatchObject({ login: "me", dismissed: before.dismissed });
  });

  it("ATT-18, SRC-01: with every host switched off there's nowhere to look, nothing is calm or fetched, and one on again is noticed", async () => {
    const config: Record<string, unknown> = { hostsOff: ["github.com", HOST] };
    const { service, github, source, advance } = await signing(true, { config });
    const view = await service.get("live");
    expect(view).toMatchObject({ count: 0, login: null, history: [], feeds: { live: { error: "Nowhere to look yet.", refreshing: false } } });
    expect([isClear(view), waitingClear(view), historyClear(view, 0), nextUpClear(view)]).toEqual([false, false, false, "setup"]);
    await advance(60 * MINUTE);
    for (const fetch of [github.source.live, github.source.history, source.live, source.history]) expect(fetch).not.toHaveBeenCalled();
    config.hostsOff = [HOST];
    expect(doing(await service.get("live"))).toContain(KEY);
    config.hostsOff = ["github.com", HOST];
    await service.get("live");
    config.hostsOff = ["github.com"];
    await advance(60 * MINUTE);
    expect(doing(await now(service))).toContain(OTHER_KEY);
  });
});

describe("saved state", () => {
  it("PRIV-01: a restart shows both at once, before any fetch works, with what I did on each", async () => {
    const first = await both();
    await first.service.dismiss(KEY);
    await first.service.dismiss(OTHER_KEY);
    await first.service.act(ours(ANOTHER), async () => {}, { kind: "gone" });
    const before = await now(first.service);
    const after = await now((await restarted(first)).service);
    expect(doing(after)).toEqual(doing(before));
    expect(after.history).toEqual(before.history);
    expect(after).toMatchObject({ pending: 1, dismissed: before.dismissed });
  });

  it("PRIV-01: a source no longer listed isn't shown, and is as it was when it's back, though much was saved since", async () => {
    const first = await both();
    await first.service.dismiss(OTHER_KEY);
    const before = await now(first.service);
    const alone = harness({ refreshMinutes: 60 }, { state: JSON.parse(JSON.stringify(first.saved.at(-1))) });
    await alone.start();
    const without = await alone.service.get("live");
    expect(isShown(without)).toBe(false);
    expect(without.feeds.live.error).toBeNull();
    const back = await now((await restarted(alone)).service);
    expect(theirs(doing(back))).toEqual(theirs(doing(before)));
    expect(theirs(notedOn(back))).toEqual(theirs(notedOn(before)));
    expect(back.dismissed.doing).toBe(1);
  });

  it("PRIV-01: a source whose saved part is broken loses only that", async () => {
    const first = await both();
    await first.service.dismiss(KEY);
    await first.service.dismiss(OTHER_KEY);
    const saved = JSON.parse(JSON.stringify(first.saved.at(-1))) as { hosts: Record<string, unknown> };
    Object.assign(saved.hosts[HOST]!, { live: { fetchedAt: 1 } });
    saved.hosts["other.example"] = "nonsense";
    const { service } = await both({ state: saved, start: false });
    await service.start();
    expect(theirs(doing(await now(service)))).toEqual([]);
    await settle();
    expect((await now(service)).dismissed.doing).toBe(2);
  });
});
