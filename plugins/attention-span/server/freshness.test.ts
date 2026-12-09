import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { changeModel, endedModel, issueModel, mergedChangeModel, paseoAgent, personAt, startedAgent } from "../shared/test-builders";
import type { Change } from "./model";
import type { AttentionView } from "../shared/attention";
import { type MockHas, mockHost } from "./mock/source";
import { at, doing, finished, harness, type HarnessOptions, inFiles, MINUTE, notes, now, onMock, settle } from "./test-harness";
import { SETTLE_MS } from "./view";
import { app, card } from "../client/test-app";
import { viewQuery } from "../client/view-query";

// Staying current without a refresh by hand [FRESH], light on GitHub [GH-01], changing only what I asked [SAFE-01], and what's
// kept on disk across a restart, an upgrade and another account [PRIV-01].

const me = personAt("me");
const key = (number: number) => `acme/shop#${number}`;
const pr = (number: number, fields: Partial<Change> = {}) => changeModel(key(number), me, { id: `PR_${number}`, title: `PR ${number}`, decision: "undecided", ...fields });
// The service on a mock GitHub with only `live`, on an hourly schedule unless `config` says.
async function started(live: MockHas["live"], config: Record<string, unknown> = {}, options: HarnessOptions = {}) {
  const h = harness({ refreshMinutes: 60, ...config }, { gitHub: { live }, ...options });
  await h.start();
  return h;
}
const fetched = async (h: { service: Parameters<typeof now>[0] }) => {
  const { live, history } = (await now(h.service)).feeds;
  return [live.fetchedAt, history.fetchedAt];
};
// One of mine, approved and passing: ready to merge.
const ready = (number: number, fields: Partial<Change> = {}) => changeModel(key(number), me, { id: `PR_${number}`, ...fields });
const updating = { kind: "chip", chip: { text: "updating", tone: "neutral" } } as const;
// The chips on Doing's cards.
const chipsOf = (view: AttentionView) => view.doing.flatMap(({ items }) => items).flatMap((item) => item.chips.map(({ text }) => text));

describe("staying current", () => {
  it("FRESH-01: the live lists refresh on their schedule, and every 5 minutes while my checks run, until none do", async () => {
    const h = await started({ mine: [pr(1, { checks: "pending" })] }, { refreshMinutes: 30 });
    await h.advance(5 * MINUTE);
    h.github.has.live = { mine: [pr(1)] };
    await h.advance(5 * MINUTE);
    expect((await fetched(h))[0]).toBe(at(10 * MINUTE));
    await h.advance(15 * MINUTE);
    expect((await fetched(h))[0]).toBe(at(10 * MINUTE));
    await h.advance(5 * MINUTE);
    expect((await fetched(h))[0]).toBe(at(30 * MINUTE));
  });

  it("FRESH-01: a refresh that fails keeps the last cards and says why, and the next one goes 5 minutes later", async () => {
    const h = await started({ mine: [pr(1, { checks: "failing" })] }, { refreshMinutes: 10 });
    h.github.fail("GitHub is down");
    await h.advance(10 * MINUTE);
    const failed = await h.service.get();
    expect([doing(failed), failed.feeds.live.error]).toEqual([[key(1)], "GitHub is down"]);
    h.jump(5 * MINUTE);
    expect((await h.service.get()).feeds.live).toMatchObject({ error: null, fetchedAt: at(15 * MINUTE) });
  });

  it("FRESH-02: what I did shows until a refresh begun after GitHub's search caught up, which follows by itself", async () => {
    const h = await started({ mine: [pr(1)] });
    const chips = async () => (await now(h.service)).doing.flatMap(({ items }) => items).flatMap((item) => item.chips.map(({ text }) => text));
    await h.service.act(key(1), async () => {}, updating);
    h.jump(10_000);
    await h.service.get("live");
    expect(await chips()).toContain("updating");
    await h.advance(SETTLE_MS);
    expect([await chips(), (await fetched(h))[0]]).toEqual([expect.not.arrayContaining(["updating"]), at(SETTLE_MS)]);
  });

  it("FRESH-02: what I did that GitHub never confirms stops showing after 10 minutes, on the screen too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await started({ mine: [pr(1)] });
    let shown = await now(h.service);
    h.service.watch((view) => (shown = view));
    await h.service.act(key(1), async () => {}, updating);
    h.github.has.down = { live: "GitHub is down" };
    await h.advance(10 * MINUTE);
    expect(chipsOf(shown)).not.toContain("updating");
  });

  it("FRESH-02: the same on a host switched off and on again before then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await started({ mine: [pr(1)] }, {}, { files: await inFiles() });
    let shown = await now(h.service);
    h.service.watch((view) => (shown = view));
    await h.service.act(key(1), async () => {}, updating);
    h.github.has.down = { live: "GitHub is down" };
    await h.advance(7 * MINUTE);
    await h.service.setHost("github.com", false);
    await h.service.setHost("github.com", true);
    await h.advance(3 * MINUTE);
    expect(chipsOf(shown)).not.toContain("updating");
  });

  it("FRESH-03: my PR merged outside Attention Span is in History minutes later, without waiting for History's day", async () => {
    const h = await started({ mine: [pr(7)] }, { refreshMinutes: 10 });
    h.github.has.live = { ended: [endedModel(key(7), me, { mergedAt: at(MINUTE), closedAt: at(MINUTE) })] };
    h.github.has.history = { merged: [mergedChangeModel(key(7), at(MINUTE))] };
    await h.advance(10 * MINUTE);
    expect(finished(await now(h.service))).toEqual([]);
    await h.advance(SETTLE_MS);
    expect(finished(await now(h.service))).toEqual([key(7)]);
  });

  it("FRESH-04: a poll answered before Dismiss and landing after it doesn't bring the card back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await app({ has: { live: { mine: [pr(3)] } } });
    const before = await a.calls.getAttention({ cached: true });
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).dismiss(card(a.view(), 3)!));
    await a.queryClient.fetchQuery({ ...viewQuery(async () => before), staleTime: 0 });
    expect(card(a.view(), 3)).toBeUndefined();
  });

  it("FRESH-04: what's done on another device shows here as soon as it's done, without asking", async () => {
    const a = await app({ has: { live: { mine: [pr(3)] } } });
    await a.server.ask("attention.dismiss", { key: key(3) });
    await settle();
    expect(card(a.view(), 3)).toBeUndefined();
  });

  it("FRESH-04: a turn ending in a session on an item refreshes the lists once GitHub caught up; another session's doesn't", async () => {
    const h = await started({ mine: [pr(1)] });
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a1", key(1)), paseoAgent("other")], workspaces: [] });
    await h.service.turnEnded({} as never, { id: "other", parentAgentId: null });
    await h.advance(MINUTE);
    expect((await fetched(h))[0]).toBe(at(0));
    await h.service.turnEnded({} as never, { id: "a1", parentAgentId: null });
    await h.advance(SETTLE_MS);
    expect((await fetched(h))[0]).toBe(at(MINUTE + SETTLE_MS));
  });
});

describe("light on GitHub", () => {
  it("GH-01: callers asking at once share one refresh of each feed", async () => {
    const h = await started({ mine: [pr(1)] });
    const held = h.github.hold();
    const asked = vi.mocked(h.github.source.live).mock.calls.length;
    const views = Promise.all([h.service.get("live"), h.service.get("live"), h.service.refresh("live")]);
    await settle();
    held.release();
    await views;
    expect(vi.mocked(h.github.source.live).mock.calls.length - asked).toBeLessThanOrEqual(1);
  });

  it("GH-01: after too many requests the cards stay, a tap waits too and says why, and the lists come right after the wait", async () => {
    const h = await started({ mine: [pr(1)] });
    h.github.wait(MINUTE);
    const waiting = await h.service.get("live");
    expect([doing(waiting), waiting.feeds.live.error]).toEqual([[key(1)], expect.stringMatching(/takes no requests/)]);
    const { target } = waiting.doing[0].items[0];
    await expect(h.service.act(key(1), () => h.service.source(target.repo, "close").close(target), { kind: "finished" })).rejects.toThrow(/takes no requests/);
    h.github.has.live = { mine: [pr(1), pr(2)] };
    await h.advance(MINUTE);
    expect(doing(await now(h.service))).toEqual([key(1), key(2)]);
  });
});

describe("only what I asked", () => {
  it("SAFE-01: a change its host can't make is refused by name before anything is asked", async () => {
    const h = await started({}, {}, { mocks: (clock) => [mockHost("jira", "jira.example.com", clock)] });
    expect(() => h.service.source("jira.example.com/OPS", "merge")).toThrow("Attention Span can't merge on jira.example.com yet.");
  });

  it.each([
    ["github", "other", "goes through as theirs, as gh takes no account"],
    ["gitlab", "other", "is refused"],
    ["gitlab", null, "is refused"],
  ] as const)("SAFE-01, PRIV-01: on a mock %s, Unclaim with %s signed in since the cards showed %s (#105)", async (provider, login, outcome) => {
    const issue = issueModel(provider === "github" ? key(5) : `git.example.com/${key(5)}`);
    const h = harness({}, { gitHub: false, mocks: (clock) => [mockHost(provider, provider === "github" ? "github.com" : "git.example.com", clock, { has: { live: { assigned: [issue] } } })] });
    await h.start();
    const [shown] = (await now(h.service)).assigned;
    h.mocks[0].has.login = login;
    const target = { kind: "issue" as const, ...shown };
    const tapped = h.service.act(shown.key, () => h.service.source(shown.repo, "claim").unclaim(target), { kind: "unclaimed" }, target);
    if (outcome === "is refused") await expect(tapped).rejects.toThrow();
    else expect((await tapped).assigned).toEqual([]);
    expect(h.mocks[0].has.live.assigned?.length).toBe(outcome === "is refused" ? 1 : 0);
  });
});

describe("a local copy", () => {
  it("PRIV-01: after a restart the last cards show at once, before any fetch answers", async () => {
    const h = await onMock({ mine: [pr(1, { checks: "failing" })] });
    expect(doing(await h.again())).toEqual([key(1)]);
  });

  it("PRIV-01: another account signing in replaces my lists with theirs, never mixing the two", async () => {
    const h = await started({ mine: [pr(1)] });
    h.github.switchTo("other");
    h.github.has.live = { mine: [changeModel(key(2), personAt("other"), { id: "PR_2" })] };
    await h.service.get("live");
    h.jump(5 * MINUTE);
    expect(doing(await h.service.get("live"))).toEqual([key(2)]);
  });

  const version1 = async () => inFiles(JSON.parse(await readFile(join(import.meta.dirname, "fixtures", "state-version-1.json"), "utf8")));

  it("PRIV-01, ATT-08: version 1's dismissals stay mine after another account signed in first, however old (d76f520)", async () => {
    const h = harness({ refreshMinutes: 60 }, { gitHub: { login: "someone", live: {} }, files: await version1() });
    h.jump(6 * 7 * 24 * 60 * MINUTE);
    await h.start();
    Object.assign(h.github.has, { login: "me", live: { mine: [ready(5), ready(7)] } });
    h.jump(5 * MINUTE);
    await h.service.get("live");
    await settle();
    expect(doing(await h.service.get("live"))).toEqual([key(7)]);
  });

  it("PRIV-01: version 1's Got it, Keep open, kept rows and filter stay mine; what it fetched is fetched again", async () => {
    const issue12 = { key: key(12), repo: "acme/shop", number: 12, title: "Issue 12", url: "u12", open: true, openChange: false };
    const history = { merged: [mergedChangeModel(key(901), "2026-11-13T10:00:00Z", { closing: [key(12)] })], referenced: { [key(12)]: issue12 } };
    const h = harness({ refreshMinutes: 60 }, { gitHub: { live: { ended: [endedModel(key(3), personAt("dave"))] }, history }, files: await version1() });
    await h.start();
    const view = await h.service.get("history");
    expect([notes(view), view.closeAsks, view.kept?.map((row) => row.workspaceId), view.historyFilter]).toEqual([[], [], ["w1"], ["reviewed"]]);
  });

  it("PRIV-01, ATT-08: an earlier version's dismissal of an issue's card hides the PRs under it once they're fetched (6ee0d1b)", async () => {
    const closes = { linkedIssues: [{ key: key(90), repo: "acme/shop", number: 90, title: "Issue 90", url: "u" }] };
    const h = harness({ refreshMinutes: 60 }, { gitHub: { live: { mine: [ready(101, closes), ready(102, closes), ready(7)] } }, files: await version1() });
    await h.start();
    expect(doing(await h.service.get("live"))).toEqual([key(7)]);
  });
});
