import { describe, expect, it, vi } from "vitest";
import { type AttentionView, newerView } from "../shared/attention";
import { historyWeeks } from "../shared/history-report";
import { GITHUB_HOST } from "../shared/identity";
import { closedBranches, PARENT_AGENT_LABEL } from "../shared/linked-sessions";
import { changeModel, closedIssueModel, conversationModel, endedModel, issueModel, mergedChangeModel, paseoAgent, paseoWorkspace, personAt, startedAgent } from "../shared/test-builders";
import type { EndedChange, MergedChange, ReferencedIssue } from "./model";
import { REPO } from "./mock/preview-github";
import type { MockHost } from "./mock/source";
import type { Port } from "./port";
import type { AttentionService } from "./service";
import { SETTLE_MS } from "./view";
import { at, deferred, finished, fixtureHas, harness, MINUTE, notedOn, onMock, settle, START, stateBefore } from "./test-harness";

const KEY = `${REPO}#101`; // a PR of mine in Doing

const chipsOf = (view: AttentionView, key: string) =>
  view.doing
    .flatMap((section) => section.items)
    .find((item) => item.key === key)
    ?.chips.map((chip) => chip.text);

// The service on a mock GitHub with the whole fixture, every check on my PRs reported with `done`, its refreshes watched.
function onMockGitHub(config: Record<string, unknown> = {}, { done = false, state }: { done?: boolean; state?: unknown } = {}) {
  const h = harness(config, { gitHub: fixtureHas(GITHUB_HOST, new Date(START), { done }), state });
  return { ...h, mock: h.github, live: vi.mocked(h.github.source.live), history: vi.mocked(h.github.source.history) };
}

describe("refreshes", () => {
  it("FRESH-01, GH-01: callers asking at once share one refresh per feed", async () => {
    const { service, mock, live, history, start } = onMockGitHub();
    await start();
    expect([live.mock.calls.length, history.mock.calls.length]).toEqual([1, 1]);
    const held = mock.hold();
    const views = Promise.all([service.get("live"), service.get("live"), service.refresh("live")]);
    await settle();
    held.release();
    await views;
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("FRESH-02: a fresh refresh waits for the one under way and starts after it, once for every caller", async () => {
    const { service, mock, live, start, jump } = onMockGitHub();
    await start();
    const held = mock.hold();
    const running = service.refresh("live");
    await settle();
    jump(MINUTE);
    const fresh = Promise.all([service.refresh("live", true), service.refresh("live", true)]);
    await settle();
    expect(live).toHaveBeenCalledTimes(2);
    held.release();
    await Promise.all([running, fresh]);
    expect(live).toHaveBeenCalledTimes(3);
    expect(live.mock.calls[2][0].now.getTime()).toBe(START + MINUTE);
  });

  it("FRESH-01: the live feed refreshes every refreshMinutes, and asking in between answers from the cache", async () => {
    const { service, live, history, start, advance } = onMockGitHub({ refreshMinutes: 10 }, { done: true });
    await start();
    await advance(9 * MINUTE);
    await service.get();
    expect(live).toHaveBeenCalledTimes(1);
    await advance(MINUTE);
    expect(live).toHaveBeenCalledTimes(2);
    await service.get();
    expect(live).toHaveBeenCalledTimes(2);
    await advance(10 * MINUTE);
    expect(live).toHaveBeenCalledTimes(3);
    // History is fetched daily, not with every live refresh.
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("FRESH-01, GH-01: a failed refresh is retried at most every 5 minutes, except on ⟳", async () => {
    const { service, mock, live, start, jump } = onMockGitHub();
    mock.fail("GitHub is down");
    await start();
    expect((await service.get()).feeds.live.error).toBe("GitHub is down");
    jump(4 * MINUTE);
    await service.get();
    expect(live).toHaveBeenCalledTimes(1);
    jump(MINUTE);
    const view = await service.get();
    expect(live).toHaveBeenCalledTimes(2);
    expect(view.feeds.live).toMatchObject({ error: null, fetchedAt: new Date(START + 5 * MINUTE).toISOString() });
    mock.fail("again");
    jump(15 * MINUTE);
    await service.get();
    await service.get("live");
    expect(live).toHaveBeenCalledTimes(4);
  });
});

describe("extra live refreshes", () => {
  const paseo = {} as Parameters<AttentionService["turnEnded"]>[0];
  const turn = (id: string, parentAgentId: string | null = null) => ({ id, parentAgentId });
  // The service with no checks running, on an hourly schedule, so only what a test does refreshes it.
  async function quiet(agents = [startedAgent("a1", KEY), paseoAgent("other")], workspaces: ReturnType<typeof paseoWorkspace>[] = []) {
    const h = onMockGitHub({ refreshMinutes: 60 }, { done: true });
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents, workspaces });
    await h.start();
    return h;
  }

  it("FRESH-04: a turn in a session started on an item refreshes live once GitHub's search caught up; others' turns don't", async () => {
    const { service, live, advance } = await quiet();
    await service.turnEnded(paseo, turn("other"));
    await advance(MINUTE);
    expect(live).toHaveBeenCalledTimes(1);
    await service.turnEnded(paseo, turn("a1"));
    await advance(SETTLE_MS - 1);
    expect(live).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("FRESH-04, SES-08: a sub-agent's turn counts for its session, and so does a session Paseo links to the item's PR", async () => {
    const pr = paseoWorkspace("W1", "fix-vat", { githubRuntime: { pullRequest: { url: `https://github.com/${REPO}/pull/101` } } });
    const agents = [
      startedAgent("a1", KEY),
      paseoAgent("sub", { labels: { [PARENT_AGENT_LABEL]: "a1" } }),
      paseoAgent("subsub", { labels: { [PARENT_AGENT_LABEL]: "sub" } }),
      paseoAgent("linked", { workspaceId: "W1" }),
    ];
    for (const ended of [turn("subsub", "sub"), turn("linked")]) {
      const { service, live, advance } = await quiet(agents, [pr]);
      await service.turnEnded(paseo, ended);
      await advance(SETTLE_MS);
      expect(live).toHaveBeenCalledTimes(2);
    }
  });

  it("FRESH-04: a turn whose session can't be looked up refreshes nothing", async () => {
    const { service, live, paseo: port, advance } = await quiet();
    vi.mocked(port.sessions).mockRejectedValue(new Error("Paseo is restarting"));
    await service.turnEnded(paseo, turn("a1"));
    await advance(10 * MINUTE);
    expect(live).toHaveBeenCalledTimes(1);
  });

  it("FRESH-01, GH-01: extra refreshes come at most once in 5 minutes; one due sooner waits, and the ones waiting go as one", async () => {
    const { service, live, advance } = await quiet();
    await service.turnEnded(paseo, turn("a1"));
    await advance(SETTLE_MS);
    expect(live).toHaveBeenCalledTimes(2);
    await service.turnEnded(paseo, turn("a1"));
    await advance(MINUTE);
    await service.turnEnded(paseo, turn("a1"));
    // The last began at 0:30; it's 1:30.
    await advance(5 * MINUTE - MINUTE - 1);
    expect(live).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(live).toHaveBeenCalledTimes(3);
    await advance(30 * MINUTE);
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("FRESH-04: a turn that an extra refresh already planned meets doesn't ask Paseo whose it was", async () => {
    const { service, live, paseo: port, advance } = await quiet();
    await service.turnEnded(paseo, turn("a1"));
    await advance(SETTLE_MS);
    await service.turnEnded(paseo, turn("a1"));
    await advance(MINUTE);
    // The next can't begin before 5:30, after this turn's 2:00.
    await service.turnEnded(paseo, turn("a1"));
    expect(port.sessions).toHaveBeenCalledTimes(2);
    await advance(10 * MINUTE);
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("FRESH-01, GH-01: ⟳ begun after a turn's refresh was due meets it, and doesn't count against the budget", async () => {
    const { service, live, advance, jump } = await quiet();
    await service.turnEnded(paseo, turn("a1"));
    jump(SETTLE_MS);
    await service.get("live");
    await advance(10 * MINUTE);
    expect(live).toHaveBeenCalledTimes(2);
    await service.turnEnded(paseo, turn("a1"));
    await advance(SETTLE_MS);
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("FRESH-01: while checks run on a PR of mine, the live feed refreshes every 5 minutes, until none do", async () => {
    const { mock, live, start, advance } = onMockGitHub({ refreshMinutes: 60 });
    await start();
    await advance(5 * MINUTE);
    expect(live).toHaveBeenCalledTimes(2);
    Object.assign(mock.has, fixtureHas(GITHUB_HOST, new Date(START), { done: true }));
    await advance(5 * MINUTE);
    expect(live).toHaveBeenCalledTimes(3);
    await advance(30 * MINUTE);
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("FRESH-01: the screen opening answers from the cache at once, refreshing a live feed 5 minutes old behind it", async () => {
    const { service, live, jump } = await quiet();
    jump(5 * MINUTE - 1);
    expect((await service.get(undefined, false, undefined, true)).feeds.live.refreshing).toBe(false);
    jump(1);
    const opened = await service.get(undefined, false, undefined, true);
    expect(opened.feeds.live).toMatchObject({ refreshing: true, fetchedAt: new Date(START).toISOString() });
    await settle();
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("FRESH-01, FRESH-04: the view says when the live feed next refreshes by itself, on its schedule or an extra refresh", async () => {
    const { service } = await quiet();
    expect((await service.get(undefined, true)).feeds.live.nextAt).toBe(new Date(START + 60 * MINUTE).toISOString());
    await service.turnEnded(paseo, turn("a1"));
    expect((await service.get(undefined, true)).feeds.live.nextAt).toBe(new Date(START + SETTLE_MS).toISOString());
  });
});

describe("History's weeks", () => {
  // Closed late on Sunday 8 November in UTC, already Monday in Tokyo; the PR that closed it merged on Monday 9 November.
  const issue = closedIssueModel(`${REPO}#60`, "2026-11-08T20:00:00Z", { title: "Refunds" });
  const pr = mergedChangeModel(`${REPO}#61`, "2026-11-09T10:00:00Z", { title: "Refund button", linked: [issue.key] });
  // GitHub answering History from the oldest week's Monday in the time zone asked: the issue only from Tokyo's.
  function weeks() {
    const h = onMockGitHub({ historyWeeks: 1 });
    const answer = h.history.getMockImplementation()!;
    h.history.mockImplementation(async (config, now, timeZone, partly) => {
      h.mock.has.history = { merged: [pr], closed: timeZone === "Asia/Tokyo" ? [issue] : [] };
      return answer(config, now, timeZone, partly);
    });
    return h;
  }
  const shown = (view: AttentionView) => historyWeeks(view.history, []).weeks.map((week) => week.done.map((item) => [item.number, item.children.map((child) => child.number)]));

  it("HIS-01: a PR merged this week shows even when the issue it closed was closed the week before", async () => {
    // Saturday 14 November, UTC, one week: from Monday 9 November.
    const { service, start } = weeks();
    await start();
    expect(shown(await service.get(undefined, true))).toEqual([[[61, []]]]);
  });

  it("HIS-01: weeks follow the time zone the screen sends, fetching History again once when it changes", async () => {
    const { service, history, start } = weeks();
    await start();
    const view = await service.get(undefined, false, "Asia/Tokyo");
    expect(shown(view)).toEqual([[[60, [61]]]]);
    await service.get(undefined, false, "Asia/Tokyo");
    expect(history).toHaveBeenCalledTimes(2);
  });
});

describe("what I just did", () => {
  const updating = { kind: "chip", chip: { text: "updating", tone: "neutral" } } as const;
  const ended = (mock: MockHost, change: EndedChange) => void (mock.has.live = { ...mock.has.live, ended: [change] });

  it("FRESH-03, ATT-22: a merge seen live counts for Wrap up at once and fetches History once, after GitHub caught up", async () => {
    const { service, mock, history, start, advance } = onMockGitHub({ refreshMinutes: 10 });
    ended(mock, endedModel(`${REPO}#77`, personAt("me"), { title: "Merged on GitHub", url: "u", head: "fix-77", mergedAt: at(0), closedAt: at(0) }));
    await start();
    expect((await service.get()).ownClosed).toMatchObject([{ key: `${REPO}#77`, target: { headRefName: "fix-77" } }]);
    expect(history).toHaveBeenCalledTimes(1);
    await advance(SETTLE_MS);
    expect(history).toHaveBeenCalledTimes(2);
    // History's search still lacks it: no fetch on every refresh after that.
    await advance(30 * MINUTE);
    expect(history).toHaveBeenCalledTimes(2);
  });

  it("FRESH-03: a merge History already lists, under its issue and in other case, fetches nothing more", async () => {
    const { mock, history, start, advance } = onMockGitHub({ refreshMinutes: 10 });
    mock.has.history = {
      ...mock.has.history,
      closed: [closedIssueModel(`${REPO}#40`, at(0), { title: "Backups", url: "u" })],
      merged: [mergedChangeModel(`${REPO}#41`, at(0), { title: "Verify", url: "u", linked: [`${REPO}#40`] })],
    };
    const upper = REPO.toUpperCase();
    ended(mock, endedModel(`${upper}#41`, null, { repo: upper, title: "Verify", url: "u", mergedAt: at(0), closedAt: at(0) }));
    await start();
    await advance(30 * MINUTE);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("FRESH-02: an action's effect shows until a fetch begun after GitHub caught up, which follows by itself", async () => {
    const { service, live, start, advance, jump } = onMockGitHub();
    await start();
    jump(1000);
    const work = vi.fn(async () => {});
    const after = await service.act(KEY, work, updating);
    expect(work).toHaveBeenCalled();
    expect([after.pending, chipsOf(after, KEY)]).toEqual([1, expect.arrayContaining(["updating"])]);
    // A refresh begun within the 30 s GitHub's search takes can't show it yet.
    jump(10_000);
    expect((await service.get("live")).pending).toBe(1);
    expect(live).toHaveBeenCalledTimes(2);
    await advance(20_000);
    expect(live).toHaveBeenCalledTimes(3);
    const view = await service.get(undefined, true);
    expect([view.pending, chipsOf(view, KEY)]).toEqual([0, expect.not.arrayContaining(["updating"])]);
  });

  it("FRESH-02: while fetches keep failing, an effect stops showing after ten minutes", async () => {
    const { service, mock, start, jump } = onMockGitHub();
    await start();
    mock.has.down.live = "down";
    await service.act(KEY, async () => {}, updating);
    jump(10 * MINUTE - 1);
    expect((await service.get(undefined, true)).pending).toBe(1);
    jump(1);
    expect((await service.get(undefined, true)).pending).toBe(0);
  });

  it("FRESH-02, GH-01: actions in a row get one follow-up, after the last; a merge also brings History", async () => {
    const { service, live, history, start, advance } = onMockGitHub();
    await start();
    await service.act(KEY, async () => {}, updating);
    await advance(20_000);
    await service.act(KEY, async () => {}, { kind: "finished" });
    await advance(29_000);
    expect([live.mock.calls.length, history.mock.calls.length]).toEqual([1, 1]);
    await advance(1000);
    expect([live.mock.calls.length, history.mock.calls.length]).toEqual([2, 2]);
    // Merged into History as it will be fetched, until it is.
    expect((await service.get(undefined, true)).pending).toBe(0);
  });

  it("FRESH-02: a failed action changes nothing and follows up with nothing", async () => {
    const { service, live, start, advance } = onMockGitHub();
    await start();
    await expect(service.act(KEY, () => Promise.reject(new Error("no")), updating)).rejects.toThrow("no");
    await advance(MINUTE);
    expect([live.mock.calls.length, (await service.get(undefined, true)).pending]).toEqual([1, 0]);
  });
});

describe("which view is newer", () => {
  const dismissed = (view: AttentionView) => !view.doing.some((section) => section.items.some((item) => item.key === KEY));

  it("FRESH-04: a view answered before a change can't undo the change's answer, however late it arrives", async () => {
    const { service, start } = onMockGitHub();
    await start();
    const before = await service.get(undefined, true);
    const answer = await service.dismiss(KEY);
    const after = await service.get(undefined, true);
    expect(dismissed(newerView(answer, before))).toBe(true);
    expect(newerView(answer, after)).toBe(after);
  });

  it("FRESH-04: a refresh under way when a change is made answers with the change", async () => {
    const { service, mock, start, jump } = onMockGitHub();
    await start();
    const held = mock.hold();
    const refreshing = service.get("live");
    await settle();
    const answer = await service.dismiss(KEY);
    jump(MINUTE);
    held.release();
    const refreshed = await refreshing;
    expect([dismissed(refreshed), newerView(answer, refreshed)]).toEqual([true, refreshed]);
  });

  it("FRESH-04: a view that said a refresh runs is older than one answered once it's done, failed or not", async () => {
    const { service, mock, start } = onMockGitHub();
    await start();
    for (const failing of [false, true]) {
      const held = mock.hold();
      const refresh = service.refresh("live").catch(() => {});
      const during = await service.get(undefined, true);
      if (failing) held.fail(new Error("down"));
      else held.release();
      await refresh;
      const done = await service.get(undefined, true);
      expect([during.feeds.live.refreshing, done.feeds.live.refreshing, newerView(done, during)]).toEqual([true, false, done]);
    }
  });

  it("FRESH-04: Next up's filter answers with the view after it", async () => {
    const { service, start } = onMockGitHub();
    await start();
    const before = await service.get(undefined, true);
    const scoped = await service.setScopes(["backend"]);
    const sourced = await service.setSources(["org:acme"]);
    expect(newerView(scoped, before).scopes).toEqual(["backend"]);
    expect(newerView(sourced, scoped)).toBe(sourced);
  });

  it("FRESH-04: a restarted server's views are newer than the last one's", async () => {
    const { service, start, restarted, jump } = onMockGitHub();
    await start();
    await service.dismiss(KEY);
    const last = await service.get(undefined, true);
    jump(1000);
    const again = restarted();
    await again.start();
    const first = await again.get(undefined, true);
    expect(newerView(last, first)).toBe(first);
  });
});

describe("saving", () => {
  it("ATT-08: saves go one at a time, so an older snapshot never lands last, even after Undo", async () => {
    const { service, store, saved, start } = onMockGitHub();
    await start();
    const before = saved.length;
    const held = deferred();
    vi.mocked(store.saveState).mockImplementationOnce(async (state) => {
      saved.push(structuredClone(state));
      await held.promise;
    });
    const dismissing = service.dismiss(KEY);
    await settle();
    const undoing = service.undismiss(KEY);
    await settle();
    expect(saved.length).toBe(before + 1);
    expect(saved.at(-1)!.dismissed[KEY]).toBeDefined();
    held.resolve();
    await Promise.all([dismissing, undoing]);
    expect(saved.length).toBe(before + 2);
    expect(saved.at(-1)!.dismissed).toEqual({});
  });

  it("ATT-08: a failed save doesn't stop the next one", async () => {
    const { service, store, saved, start } = onMockGitHub();
    await start();
    vi.mocked(store.saveState).mockRejectedValueOnce(new Error("disk full"));
    await expect(service.dismiss(KEY)).rejects.toThrow("disk full");
    await service.setScopes(["Backend"]);
    expect(saved.at(-1)!).toMatchObject({ scopes: ["Backend"], dismissed: { [KEY]: expect.anything() } });
  });

  it("HIS-07: History's filter answers with Reviewed and Changed by others shown, and they stay shown after a restart", async () => {
    const h = await onMock({});
    expect((await h.service.setHistoryFilter(["reviewed", "changed", "reviewed"])).historyFilter).toEqual(["reviewed", "changed"]);
    expect((await h.again()).historyFilter).toEqual(["reviewed", "changed"]);
  });
});

describe("kept worktrees", () => {
  const target = { itemKey: KEY, agentIds: ["a1"], keys: [KEY], title: "Fix VAT", repo: REPO, number: 101, kind: "pr" as const };
  const paseo = {} as Parameters<AttentionService["archive"]>[0];
  const kept = { workspaceId: "w1", name: "Fix VAT", reason: "session" as const, detail: "Fix flaky test", agentId: "a2", sessionIds: ["a1"] };

  it("ATT-22: a worktree that stays keeps its row, saying why, until it's archived anywhere", async () => {
    const h = onMockGitHub();
    h.paseo.archive = async () => ({ ok: true, kept: [kept], archivedAgents: [], archivedWorkspaces: [] });
    await h.start();
    const { view } = await h.service.archive(paseo, [target], false);
    expect(view.kept).toEqual([
      { workspaceId: "w1", name: "Fix VAT", reason: "session", detail: "Fix flaky test", agentId: "a2", itemKey: KEY, title: "Fix VAT", repo: REPO, number: 101, kind: "pr", at: expect.any(String) },
    ]);
    expect(h.saved.at(-1)?.kept).toHaveLength(1);
    await h.service.forgetKept("w1");
    expect(h.saved.at(-1)?.kept).toEqual([]);
  });

  it("ATT-22: tried again, a kept row goes once its worktree does, or stays with the new reason; Dismiss leaves the worktree", async () => {
    const h = onMockGitHub();
    const archive = vi.fn<Port["paseo"]["archive"]>(async () => ({ ok: true, kept: [kept], archivedAgents: [], archivedWorkspaces: [] }));
    h.paseo.archive = archive;
    await h.start();
    await h.service.archive(paseo, [target], false);
    archive.mockResolvedValueOnce({ ok: true, kept: [{ ...kept, reason: "refused", detail: "busy", agentId: undefined, sessionIds: [] }], archivedAgents: [], archivedWorkspaces: [] });
    const again = await h.service.archiveWorktree(paseo, "w1", true, ["t1"]);
    expect(archive).toHaveBeenLastCalledWith(paseo, [], true, ["t1"], ["w1"]);
    expect(again.view.kept).toMatchObject([{ workspaceId: "w1", reason: "refused", detail: "busy", itemKey: KEY }]);
    archive.mockResolvedValueOnce({ ok: true, kept: [], archivedAgents: [], archivedWorkspaces: [] });
    expect((await h.service.archiveWorktree(paseo, "w1", false)).view.kept).toEqual([]);
    await h.service.archive(paseo, [target], false);
    expect((await h.service.dismissKept("w1")).kept).toEqual([]);
  });

  it("ATT-22: a worktree Paseo archived while an archive still ran gets no kept row afterwards", async () => {
    const h = onMockGitHub();
    let finish!: () => void;
    h.paseo.archive = () => new Promise((resolve) => (finish = () => resolve({ ok: true, kept: [kept], archivedAgents: [], archivedWorkspaces: [] })));
    await h.start();
    const archiving = h.service.archive(paseo, [target], false);
    await settle();
    await h.service.forgetKept("w1");
    finish();
    expect((await archiving).view.kept).toEqual([]);
  });
});

describe("asking to close an issue", () => {
  const ISSUE = `${REPO}#900`;
  const merged = (number: number, mergedAt: string) => mergedChangeModel(`${REPO}#${number}`, mergedAt, { title: `Step ${number}`, url: `u${number}`, closing: [ISSUE] });
  const open = (): ReferencedIssue => ({ key: ISSUE, repo: REPO, number: 900, title: "Export to CSV", url: "u900", open: true, openChange: false });
  // GitHub, its History listing my merged PRs and the issue they refer to as `issue` says.
  const onIssue = (prs: MergedChange[], issue = open()) => {
    const h = onMockGitHub();
    h.mock.has.history = { merged: prs, referenced: { [issue.key]: issue } };
    return h;
  };
  const asked = (view: AttentionView) => (view.closeAsks ?? []).map((ask) => [ask.key, ask.prs.map((pr) => pr.number)]);

  it("ATT-24: asks once my PRs under an open issue have merged; Keep open lasts until another merges", async () => {
    const prs = [merged(901, "2026-11-12T10:00:00Z")];
    const { service, start } = onIssue(prs);
    await start();
    expect(asked(await service.get(undefined, true))).toEqual([[ISSUE, [901]]]);
    expect(asked(await service.keepOpen(ISSUE, true))).toEqual([]);
    // Nothing new: still kept open after History is fetched again.
    expect(asked(await service.get("history"))).toEqual([]);
    prs.push(merged(902, "2026-11-13T10:00:00Z"));
    expect(asked(await service.get("history"))).toEqual([[ISSUE, [901, 902]]]);
  });

  it("ATT-24, ATT-03, ATT-22: asks about an issue whether GitHub links my merged PRs to it or their description closes it; closed, its PRs keep their branch", async () => {
    const linked = { ...merged(902, "2026-11-13T10:00:00Z"), closing: [], linked: [ISSUE], head: "export-csv", mergedBy: personAt("dave") };
    const { service, start } = onIssue([merged(901, "2026-11-12T10:00:00Z"), linked]);
    await start();
    const [ask] = (await service.get(undefined, true)).closeAsks ?? [];
    expect([ask.key, ask.mergedAt, ask.prs.map((pr) => [pr.number, pr.mergedBy])]).toEqual([
      ISSUE,
      "2026-11-13T10:00:00Z",
      [
        [901, undefined],
        [902, "dave"],
      ],
    ]);
    // A session left on the branch finds the closed issue's row.
    const closed = await service.act(ISSUE, async () => {}, { kind: "finished" });
    expect(closedBranches(closed).get(`${REPO}\0export-csv`)).toBe(`${REPO}#902`);
  });

  it("ATT-24: doesn't ask while anyone's PR is open for it, once it's closed, or about an issue no merged PR of mine closes", async () => {
    const other = (number: number, fields: Partial<ReferencedIssue>) => ({ ...open(), key: `${REPO}#${number}`, number, ...fields });
    const { service, mock, start } = onIssue([]);
    mock.has.history = {
      closed: [closedIssueModel(`${REPO}#897`, "2026-11-13T10:00:00Z")],
      merged: [
        { ...merged(901, "2026-11-12T10:00:00Z"), closing: [`${REPO}#899`] },
        { ...merged(902, "2026-11-12T10:00:00Z"), closing: [`${REPO}#898`] },
        { ...merged(903, "2026-11-12T10:00:00Z"), closing: [`${REPO}#897`] },
        { ...merged(904, "2026-11-12T10:00:00Z"), closing: [] },
      ],
      referenced: Object.fromEntries([other(899, { openChange: true }), other(898, { open: false }), other(896, {}), other(895, {})].map((issue) => [issue.key, issue])),
    };
    await start();
    expect(asked(await service.get(undefined, true))).toEqual([]);
  });

  it("ATT-24: doesn't ask while the live lists have a PR open for it, mine under its card or anyone's on Next up; a mention alone doesn't stop it", async () => {
    const { service, mock, start } = onIssue([merged(901, "2026-11-12T10:00:00Z")]);
    await start();
    const live = mock.has.live;
    const ref = { key: ISSUE, repo: REPO, number: 900, title: "Export to CSV", url: "u900" };
    const said = { author: personAt("alice"), body: "@me which format?", createdAt: at(-MINUTE), url: "u", reacted: false, asks: true, tags: [], mention: { text: "@me which format?", at: 0 } };
    const found = (more: Partial<typeof live>) => void (mock.has.live = { ...live, ...more });
    found({ mine: [...live.mine!, changeModel(`${REPO}#905`, personAt("me"), { id: "PR_905", linkedIssues: [ref] })] });
    expect(asked(await service.get("live"))).toEqual([]);
    found({ unclaimed: [...live.unclaimed!, issueModel(ISSUE, { id: "I_900", title: "Export to CSV", openChanges: [{ number: 906, url: "u", author: personAt("alice") }] })] });
    expect(asked(await service.get("live"))).toEqual([]);
    found({ mentions: [...live.mentions!, conversationModel(ISSUE, personAt("alice"), [said], { title: "Export to CSV" })] });
    expect(asked(await service.get("live"))).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24, HIS-01: only what merged within History's weeks asks, as History shows it", async () => {
    // Four weeks from Monday 19 October.
    const other = { ...open(), key: `${REPO}#899`, number: 899 };
    const { service, mock, start } = onIssue([merged(901, "2026-10-10T00:00:00Z"), merged(902, "2026-11-10T00:00:00Z")]);
    mock.has.history = {
      merged: [{ ...merged(903, "2026-10-10T00:00:00Z"), closing: [other.key] }, merged(901, "2026-10-10T00:00:00Z"), merged(902, "2026-11-10T00:00:00Z")],
      referenced: { [ISSUE]: open(), [other.key]: other },
    };
    await start();
    expect(asked(await service.get(undefined, true))).toEqual([[ISSUE, [902]]]);
  });

  it("ATT-24: Next up keeps an issue it asks about, saying its PRs merged", async () => {
    // #152 is assigned to me in the fixture's live feed, as is #160.
    const assigned = { ...open(), key: `${REPO}#152`, number: 152 };
    const { service, start } = onIssue([{ ...merged(901, "2026-11-12T10:00:00Z"), closing: [assigned.key] }], assigned);
    await start();
    const shown = (await service.get(undefined, true)).assigned.map((next) => [next.number, !!next.prsMerged]);
    expect(shown).toContainEqual([152, true]);
    expect(shown.filter(([, merged]) => merged)).toHaveLength(1);
  });

  it("ATT-24, ATT-14: Close takes the issue, with its PRs, to History until it's fetched; Undo asks again", async () => {
    const { service, start } = onIssue([merged(901, "2026-11-12T10:00:00Z")]);
    await start();
    const closed = await service.act(ISSUE, async () => {}, { kind: "finished" });
    expect(asked(closed)).toEqual([]);
    expect(closed.history.find((item) => item.key === ISSUE)?.children.map((child) => child.number)).toEqual([901]);
    expect(asked(await service.act(ISSUE, async () => {}, null))).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24: Keep open outlasts a fetch that doesn't ask, as while someone's PR is open for it", async () => {
    const issue = open();
    const { service, start } = onIssue([merged(901, "2026-11-12T10:00:00Z")], issue);
    await start();
    await service.keepOpen(ISSUE, true);
    issue.openChange = true;
    expect(asked(await service.get("history"))).toEqual([]);
    // Their PR closed unmerged: nothing of mine merged since, so it's still kept open.
    issue.openChange = false;
    expect(asked(await service.get("history"))).toEqual([]);
  });

  it("ATT-24, HIS-01: an issue closed when asked stays in History with its PRs under it, though History's search can't find it", async () => {
    const issue = open();
    const { service, start, advance } = onIssue([merged(901, "2026-11-12T10:00:00Z")], issue);
    await start();
    await service.act(ISSUE, async () => {}, { kind: "finished" });
    issue.open = false;
    // GitHub caught up: History is fetched again, and the close is no longer pending.
    await advance(SETTLE_MS + 1);
    const view = await service.get(undefined, true);
    expect([view.pending, asked(view)]).toEqual([0, []]);
    expect(view.history.filter((item) => [ISSUE, `${REPO}#901`].includes(item.key)).map((item) => [item.key, item.children.map((child) => child.number)])).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24: an issue closed when asked and reopened on GitHub leaves History and asks again", async () => {
    const issue = open();
    const { service, start, advance } = onIssue([merged(901, "2026-11-12T10:00:00Z")], issue);
    await start();
    await service.act(ISSUE, async () => {}, { kind: "finished" });
    issue.open = false;
    await advance(SETTLE_MS + 1);
    issue.open = true;
    const view = await service.get("history");
    expect([view.history.some((item) => item.key === ISSUE), asked(view)]).toEqual([false, [[ISSUE, [901]]]]);
  });

  it("ATT-24: Undo after the close settled fetches History, which asks again", async () => {
    const issue = open();
    const { service, history, start, advance } = onIssue([merged(901, "2026-11-12T10:00:00Z")], issue);
    await start();
    await service.act(ISSUE, async () => {}, { kind: "finished" });
    issue.open = false;
    await advance(SETTLE_MS + 1);
    const fetched = history.mock.calls.length;
    issue.open = true;
    await service.act(ISSUE, async () => {}, null);
    await advance(SETTLE_MS + 1);
    expect(history.mock.calls.length).toBeGreaterThan(fetched);
    expect(asked(await service.get(undefined, true))).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24, GH-01: the live refresh looks the asked issue up again: a PR opened for it since stops the question", async () => {
    const { service, mock, start } = onIssue([merged(901, "2026-11-12T10:00:00Z")]);
    await start();
    expect(asked(await service.get(undefined, true))).toEqual([[ISSUE, [901]]]);
    // Only the live lookup hears of it; History still says nobody's PR is open.
    mock.has.referenced = { [ISSUE]: { ...open(), openChange: true } };
    expect(asked(await service.get("live"))).toEqual([]);
  });

  it("ATT-24: an issue the live refresh found closed asks again as soon as History finds it open again", async () => {
    const { service, mock, start } = onIssue([merged(901, "2026-11-12T10:00:00Z")]);
    await start();
    mock.has.referenced = { [ISSUE]: { ...open(), open: false } };
    expect(asked(await service.get("live"))).toEqual([]);
    // Reopened: History hears of it before the next live refresh does.
    expect(asked(await service.get("history"))).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24: a live refresh that started before History found it open again doesn't stop the question when it ends later", async () => {
    const { service, mock, start, jump } = onIssue([merged(901, "2026-11-12T10:00:00Z")]);
    await start();
    mock.has.referenced = { [ISSUE]: { ...open(), open: false } };
    const held = mock.hold("live");
    const live = service.get("live");
    await settle();
    jump(MINUTE);
    expect(asked(await service.get("history"))).toEqual([[ISSUE, [901]]]);
    held.release();
    expect(asked(await live)).toEqual([[ISSUE, [901]]]);
  });

  it("ATT-24: closing an issue assigned to me keeps my merged PRs under it", async () => {
    // #152 is assigned to me in the fixture's live feed.
    const assigned = { ...open(), key: `${REPO}#152`, number: 152, title: "Customer statements as PDF" };
    const { service, start } = onIssue([{ ...merged(901, "2026-11-12T10:00:00Z"), closing: [assigned.key] }], assigned);
    await start();
    const closed = await service.act(`${REPO}#152`, async () => {}, { kind: "finished" });
    expect(closed.history.find((item) => item.key === `${REPO}#152`)?.children.map((child) => child.number)).toEqual([901]);
  });
});

describe("after an upgrade", () => {
  it("PRIV-01, ATT-08, FRESH-02, HIS-07: what an earlier version saved shows before any fetch works", async () => {
    const { service, mock, start } = onMockGitHub({}, { state: stateBefore });
    for (const feed of ["live", "history"] as const) mock.hold(feed);
    await start();
    const view = await service.get(undefined, true);
    expect(view.doing.flatMap((section) => section.items).map((item) => item.key)).toEqual(["acme/shop#122"]);
    expect(view.dismissed.doing).toBe(1);
    const keys = view.history.map((item) => item.key);
    // Merged a moment ago, closed when asked, fetched; #179's handover is cleared, so it's in its week.
    for (const key of ["acme/shop#109", "acme/shop#153", "acme/shop#183"]) expect(keys).toContain(key);
    expect(view.history.filter((item) => item.change).map((item) => item.section)).toContain("handed_off");
    expect(view.closeAsks?.map((ask) => ask.key)).toEqual(["acme/shop#154"]);
    expect(view.assigned.map((issue) => issue.key)).toEqual(["acme/shop#201"]);
    expect(view.unclaimed.map((issue) => issue.key)).toEqual(["acme/shop#202"]);
    expect(view.kept?.map((row) => row.name)).toEqual(["tax-tables"]);
    expect(view).toMatchObject({ scopes: ["Mobile app"], sources: ["repo:acme/shop"], historyFilter: ["reviewed"], unclaimedByRepo: true, newIssue: { repo: "acme/shop", profileId: "profile" } });
    expect(service.groupKeysOf("acme/shop#103")).toContain("acme/shop#90");
  });

  it("PRIV-01: another account than the saved list's is shown nothing of the last one's; with none known nothing is lost", async () => {
    const upgraded = async (state: unknown) => {
      const h = onMockGitHub({ refreshMinutes: 60 }, { state });
      Object.assign(h.mock.has, { login: "someone", down: { history: "down" } });
      await h.start();
      return h.service.get("live");
    };
    const changed = await upgraded(stateBefore);
    expect(changed).toMatchObject({ login: "someone", pending: 0, history: [] });
    expect(changed.kept).toHaveLength(1);
    const unknown = await upgraded({ ...stateBefore, live: null });
    expect(finished(unknown)).toContain("acme/shop#183");
    expect(notedOn(unknown)).not.toEqual([]);
  });
});
