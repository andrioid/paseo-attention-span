import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, type Item, itemSessions } from "../shared/attention";
import { openLabels, copiesLink, sessionSignal, sheetPlan, waitChips } from "../shared/item-view";
import { placeOf, placesOf, placeText } from "../shared/places";
import { archiveAllClean, confirmArchive, pressArchive, wrapItems } from "../shared/wrap-up";
import { doingCopy } from "../shared/doing-report";
import { copyParams, takeCopyPick } from "./copy-picks";
import { agent, changeModel, conversationModel, endedModel, issueModel, mergedChangeModel, messageModel, paseoAgent, personAt, startedAgent } from "../shared/test-builders";
import type { Change, Conversation, Message, ReferencedIssue } from "../server/model";
import { mockAdapter, type MockHas, mockHost } from "../server/mock/source";
import { at, issuesHost, MINUTE, now, onMock, settle, START } from "../server/test-harness";
import { type App, app, card, cards, nextUp } from "./test-app";

// Doing: what needs me, why, and the finished work whose sessions Wrap up puts away [ATT-01…ATT-24]. What the server makes of
// what a host has runs on the mock (`onMock`); what a tap does runs in the app over a made-up GitHub (`app`).

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const REPO = "acme/shop";
const key = (number: number) => `${REPO}#${number}`;
const DAY = 86_400_000;
const daysAgo = (days: number) => at(-days * DAY);
const [me, alice, bob] = [personAt("me"), personAt("alice"), personAt("bob")];
// A PR of mine, undecided, passing and pushed a day ago, unless `fields` says otherwise; dated from the harness's start.
const pr = (number: number, fields: Partial<Change> = {}) =>
  changeModel(key(number), me, { id: `PR_${number}`, title: `PR ${number}`, decision: "undecided", createdAt: daysAgo(2), lastCommitAt: daysAgo(1), pushedAt: daysAgo(1), ...fields });
let ids = 0;
const said = (author: typeof me, body: string, days: number, fields: Partial<Message> = {}) => messageModel(author, body, daysAgo(days), { id: `c${++ids}`, ...fields });
// `by`'s issue #`number`, opened 20 days ago, with these comments.
const thread = (number: number, by: typeof me, comments: Message[], fields: Partial<Conversation> = {}) =>
  conversationModel(key(number), by, comments, { title: `Issue ${number}`, opening: { author: by, createdAt: daysAgo(20) }, ...fields });
const issue50 = { key: key(50), repo: REPO, number: 50, title: "Issue 50", url: "https://github.com/acme/shop/issues/50" };
const shown = async (live: MockHas["live"], config: Record<string, unknown> = {}) => now((await onMock(live, { config: { orgs: ["acme"], ...config } })).service);
const placed = (items: Item[]) => items.map((item) => [item.number, item.section]);
// A sheet as it reads: a session's line by its name, a question ending in "…", work kept apart marked.
const sheet = (item: Item, view: AttentionView | null = null, sessions = itemSessions([], item)) =>
  sheetPlan(item, sessions, view).map((step) =>
    step.kind === "ask" ? `${step.label}…` : step.kind === "action" ? `${step.label}${step.housekeeping ? " [apart]" : ""}` : step.kind === "session" ? `${step.label} (session)` : step.kind,
  );

describe("what needs me", () => {
  it("ATT-02, ATT-05: each card is once under its most urgent reason, in section order, what I can merge before what needs fixing, saying so on it", async () => {
    const view = await shown({
      mine: [
        pr(1, { decision: "approved" }),
        pr(2, { checks: "failing" }),
        pr(3, { checks: "failing", decision: "changes_requested", reviews: [{ by: alice, state: "changes_requested", at: daysAgo(0.5) }] }),
        pr(4, { decision: "approved", manualJob: { url: "https://ci.example/pipelines/4" } }),
      ],
      reviews: [pr(9, { author: alice })],
    });
    expect(placed(cards(view))).toEqual([
      [9, "review"],
      [1, "ready"],
      [3, "ci"],
      [2, "ci"],
      [4, "ci"],
    ]);
    expect(card(view, 2)?.chips).toContainEqual(expect.objectContaining({ text: "CI failing", tone: "bad" }));
  });

  it("ATT-03: an issue and the PRs that close it are one card led by the issue, acting on the most urgent PR, and Next up leaves it out", async () => {
    const view = await shown({ mine: [pr(1, { linkedIssues: [issue50], checks: "failing" }), pr(2, { linkedIssues: [issue50], decision: "approved" })], assigned: [issueModel(key(50))] });
    expect(cards(view).map((item) => [item.kind, item.number, item.section, item.target.number, item.children.map((child) => child.number)])).toEqual([["issue", 50, "ready", 2, [1, 2]]]);
    expect(view.assigned).toEqual([]);
  });

  it("ATT-04: a stack is one card whoever opened it, with one Review for all of it naming the PRs asking me, and a session on any of its PRs", async () => {
    const view = await shown({ reviews: [pr(1, { author: alice, head: "a" }), pr(2, { author: alice, head: "b", base: "a" })], mine: [pr(3, { base: "b" })] });
    const [stack, ...rest] = cards(view);
    expect([rest, stack.number, sheet(stack)[0]]).toEqual([[], 1, "Review stack…"]);
    expect(sheetPlan(stack, [], view).find((step) => step.kind === "ask")).toMatchObject({ detail: expect.stringMatching(/^An agent reviews #1, #2 in a checkout of the stack's top/) });
    expect(itemSessions([agent("on-3", key(3))], stack).map(({ id }) => id)).toEqual(["on-3"]);
  });

  it("ATT-06, ATT-13: the sheet offers every action, saying what each does; a session's ask first, a change on GitHub at once, closing apart", async () => {
    const view = await shown({
      mine: [pr(5, { checks: "failing" }), pr(6, { draft: true, updatedAt: daysAgo(40), lastCommitAt: daysAgo(40), pushedAt: daysAgo(40) }), pr(7, { decision: "approved" })],
    });
    expect(sheet(card(view, 5)!)).toEqual(["Fix CI…", "rerun", "Close #5 [apart]", "github", "start", "dismiss"]);
    expect(sheet(card(view, 6)!)).toEqual(["Refresh draft…", "Close draft [apart]", "github", "start", "dismiss"]);
    expect(sheetPlan(card(view, 7)!, [], view).find((step) => step.kind === "action")).toMatchObject({ label: "Merge", detail: expect.stringContaining("squash") });
  });

  it("ATT-19: whom a card shows says what they are to it: the author of a review, a bot with comments left to address, someone waiting on me quoted", async () => {
    const bot = { ...personAt("reviewbot"), kind: "bot" as const };
    const view = await shown({
      reviews: [pr(9, { author: alice })],
      mine: [pr(1, { threads: [{ resolved: false, openedBy: bot, messages: [said(bot, "", 1)] }] }), pr(2)],
      mentions: [thread(2, alice, [said(alice, "@me which one?", 0.5)], { kind: "pr" })],
    });
    expect([9, 1, 2].map((number) => [card(view, number)?.person?.login, card(view, number)?.person?.role])).toEqual([
      ["alice", "author"],
      ["review bot", "changes"],
      ["alice", undefined],
    ]);
  });

  it("ATT-16: a recent comment on my issue is mine to answer, with Reply and Acknowledge, until I reply or react", async () => {
    const answered = await shown({ involved: [thread(70, me, [said(me, "which shops?", 2), said(alice, "Only **the Danish** one", 0.5)])] });
    expect(cards(answered).map((item) => [item.section, item.person?.snippet, sheet(item).slice(0, 2)])).toEqual([["answered", "Only the Danish one", ["Reply ↗", "Acknowledge"]]]);
    const replied = await shown({ involved: [thread(70, me, [said(me, "which shops?", 2), said(alice, "Danish", 1), said(me, "thanks, looking", 0.5)])] });
    const reacted = await shown({ involved: [thread(71, me, [said(me, "which shops?", 2), said(alice, "Danish", 1, { reacted: true })])] });
    expect([cards(replied), cards(reacted)]).toEqual([[], []]);
  });

  it("ATT-17: replies after mine on someone else's thread show without a tag only once I follow threads", async () => {
    const other = { involved: [thread(70, alice, [said(me, "which shops?", 2), said(alice, "Danish", 0.5)])] };
    expect(cards(await shown(other))).toEqual([]);
    expect(placed(cards(await shown(other, { followThreads: true })))).toEqual([[70, "answered"]]);
  });

  it("ATT-11: in Waiting, work waits too long after the set days, said on its age; never while the next step is mine or CI runs", async () => {
    const asked = { requested: [bob], lastCommitAt: daysAgo(5), pushedAt: daysAgo(5) };
    const view = await shown({ mine: [pr(1, asked), pr(2, { ...asked, checks: "failing" }), pr(3, { ...asked, checks: "pending" })] }, { waitingTooLongDays: 3 });
    const tooLong = (items: Item[]) => [...new Set(items.filter((item) => item.wait?.tooLong).map((item) => item.number))];
    expect([tooLong(view.doing.flatMap(({ items }) => items)), tooLong(view.waiting.flatMap(({ items }) => items))]).toEqual([[], [1]]);
    expect(waitChips(card(view, 1)!, true, 3, new Date(START))[1]).toMatchObject({ text: "5d", tone: "warn", hint: "Waited too long: 5d since your last push or reply, more than 3 days" });
  });

  it("ATT-11: my question on my own issue waits however old; on someone else's, only while fresh", async () => {
    const view = await shown({ involved: [thread(70, me, [said(me, "still needed?", 45)]), thread(71, alice, [said(me, "still needed?", 45)])] });
    expect(cards(view).map((item) => [item.number, item.section, item.wait?.tooLong])).toEqual([[70, "wait_answer", true]]);
  });
});

describe("dismissing", () => {
  it("ATT-08: a dismissed card stays away through refreshes until someone does something new on it", async () => {
    const asking = [said(me, "@bob which shops?", 2)];
    const h = await onMock({ involved: [thread(70, me, asking)] });
    await h.service.dismiss(key(70));
    expect(cards(await h.refresh({ involved: [thread(70, me, asking)] }))).toEqual([]);
    const back = await h.refresh({ involved: [thread(70, me, [...asking, said(bob, "Danish", 0.1)])] });
    expect(placed(cards(back))).toEqual([[70, "answered"]]);
  });

  it("ATT-08: a dismissed card left out of one refresh stays dismissed when it's back; gone a day, it's forgotten (#87)", async () => {
    const asking = [said(me, "@bob which shops?", 30)];
    const h = await onMock({ involved: [thread(70, me, asking)] });
    await h.service.dismiss(key(70));
    await h.refresh({});
    expect(cards(await h.refresh({ involved: [thread(70, me, asking)] }))).toEqual([]);
    await h.refresh({});
    h.jump(DAY);
    await h.refresh({});
    expect(placed(cards(await h.refresh({ involved: [thread(70, me, asking)] })))).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-08, ATT-14: Dismiss takes the card away with an Undo row, and Undo brings it back, also after the next poll", async () => {
    const a = await app({ has: { live: { mine: [changeModel(key(3), me, { title: "PR 3", decision: "undecided" })] } } });
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).dismiss(card(a.view(), 3)!));
    expect([card(a.view(), 3), a.undoRows()]).toEqual([undefined, ["Dismissed “PR 3”"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    await a.poll();
    expect([!!card(a.view(), 3), a.undoRows()]).toEqual([true, []]);
  });
});

describe("a card on the screen", () => {
  it("ATT-07: a session on an item shows on its card, needing me before working", async () => {
    const a = await app({ has: { live: { mine: [changeModel(key(1), me)] } } });
    a.paseo.agents.push(startedAgent("s1", key(1), "fix", { status: "running" }), startedAgent("s2", key(1), "review", { status: "running", requiresAttention: true }));
    await a.listSessions();
    const sessions = itemSessions(a.sessions(), card(a.view(), 1)!);
    expect([
      sessions.map(({ id }) => id).toSorted(),
      sessions
        .map(sessionSignal)
        .map(({ text }) => text)
        .toSorted(),
    ]).toEqual([
      ["s1", "s2"],
      ["agent needs you", "agent working"],
    ]);
  });

  it("ATT-12, ATT-15: an issue opens where it lives with the PR its actions apply to beside it; History's cards copy their link, notes don't", async () => {
    const view = await shown({ mine: [pr(1, { linkedIssues: [issue50], checks: "failing" })] });
    const issue = card(view, 50)!;
    const open = sheetPlan(issue, [], view).find((step) => step.kind === "github");
    expect(openLabels(issue, open?.kind === "github" ? open.pr : undefined)).toMatchObject({ label: "Open issue", detail: "#50", beside: { label: "Open PR", detail: "#1" } });
    const when = new Date().toISOString();
    const history = await app({
      has: { live: { ended: [endedModel(key(5), bob, { title: "PR 5", mergedAt: when, closedAt: when })] }, history: { merged: [mergedChangeModel(key(6), when, { mergedBy: me })] } },
    });
    expect(history.view().history.map((item) => [item.section, copiesLink(item)])).toEqual(
      expect.arrayContaining([
        ["changed", false],
        ["done", true],
      ]),
    );
  });

  it("ATT-20: a repository is named without its owner where that's me, on any host, and with it where it's anyone else's or nested", async () => {
    const HOST = "git.example.com";
    const mr = (path: string, number: number) => changeModel(`${HOST}/${path}!${number}`, personAt("me", HOST), { url: `https://${HOST}/${path}/-/merge_requests/${number}` });
    const gitlab = mockHost("gitlab", HOST, Date.now, { has: { login: "me", live: { mine: [mr("me/app", 3), mr("me/sub/app", 4), mr("acme/app", 5)] } } });
    const a = await app({ has: { live: { mine: [changeModel("me/shop#1", me), changeModel(key(2), me)] } }, adapters: [mockAdapter("gitlab", Date.now, { hosts: [gitlab] })] });
    const place = (number: number) => Object.values(placeText(card(a.view(), number)!.repo, a.view())).join("");
    expect([1, 2, 3, 4, 5].map(place)).toEqual(["shop", "acme/shop", "app", "me/sub/app", "acme/app"]);
  });

  it("ATT-20: a Jira project is named by its own name, and a repository says its host only where another host shown has one of the same name", async () => {
    const JIRA = "piedpiper.atlassian.net";
    const board = { id: "NET", title: "PiperNet" };
    const jira = mockHost("jira", JIRA, Date.now, { has: { login: "me", live: { assigned: [issueModel(`${JIRA}/NET-311`, { boards: [board] })] } } });
    const LAB = "git.example.com";
    const lab = mockHost("gitlab", LAB, Date.now, {
      has: { login: "me", live: { mine: [changeModel(`${LAB}/acme/shop!3`, personAt("me", LAB), { url: `https://${LAB}/acme/shop/-/merge_requests/3` })] } },
    });
    const adapters = [mockAdapter("jira", Date.now, { hosts: [jira] }), mockAdapter("gitlab", Date.now, { hosts: [lab] })];
    const a = await app({ has: { live: { mine: [changeModel(key(1), me), changeModel("acme/web#2", me)] } }, adapters, config: { jira: { nextUp: { projects: ["NET"] } } } });
    const places = placesOf(a.view());
    const shown = [`${JIRA}/NET-311`, `${LAB}/acme/shop!3`, key(1), "acme/web#2"].map((itemKey) =>
      placeOf(
        [...cards(a.view()), ...nextUp(a.view()).map((issue) => ({ ...issue, kind: "issue" as const }))].find((item) => item.key === itemKey)!,
        places,
      ),
    );
    expect(shown).toEqual([{ name: "PiperNet" }, { repo: `${LAB}/acme/shop`, host: LAB }, { repo: "acme/shop", host: "github.com" }, { repo: "acme/web", host: null }]);
  });

  it("ATT-20: from an older server, which sends my GitHub login alone, my repository is still named without its owner, and by logins where both differ (#103)", async () => {
    for (const viewAs of [({ logins: _, ...view }: AttentionView) => view, (view: AttentionView) => ({ ...view, login: "acme" })]) {
      const a = await app({ has: { live: { mine: [changeModel("me/shop#1", me), changeModel(key(2), me)] } }, viewAs });
      expect([1, 2].map((number) => Object.values(placeText(card(a.view(), number)!.repo, a.view())).join(""))).toEqual(["shop", "acme/shop"]);
    }
  });

  it("ATT-01, ATT-09: Doing counts what needs me and the finished work Wrap up waits to put away", async () => {
    const a = await app({ has: { live: { mine: [changeModel(key(1), me, { checks: "failing" }), changeModel(key(2), me, { requested: [bob], decision: "undecided" })] } } });
    const before = a.screen().counts.doing;
    ended(a, 7);
    a.paseo.finished(key(7));
    await a.refresh();
    await a.listSessions();
    expect([before, a.screen().wrap.map((row) => row.number), a.screen().counts.doing]).toEqual([1, [7], 2]);
  });

  it("ATT-18: Doing is calm only once a refresh confirmed nothing needs me: not before one, nor after one that failed", async () => {
    const a = await app({ has: { live: {} } });
    expect(a.screen().calm.doing).toBe(true);
    a.github.fail();
    await a.refresh();
    expect(a.screen().calm.doing).toBe(false);
    const never = await app({ has: { down: { live: "GitHub didn't answer." } } });
    expect(never.screen().calm.doing).toBe(false);
  });

  it("ATT-18, WAI-04, HIS-08, NXT-13: an answer that went without something that could need me leaves no empty tab calm", async () => {
    const a = await app({ has: { live: {} }, config: { nextUp: { repos: [REPO] } } });
    for (const feed of ["live", "history"] as const) a.github.partly("Something in your review requests is no longer on GitHub.", false, feed);
    await a.refresh();
    expect(a.screen().calm).toEqual({ doing: false, waiting: false, history: false, next: null });
  });
});

// One of my PRs ended on the made-up GitHub, by `by`: merged, unless `merged` says it was closed, just now.
function ended(a: App, number: number, by = "me", merged = true) {
  const live = a.github.has.live;
  const change = live.mine?.find((one) => one.number === number) ?? changeModel(key(number), me, { title: `PR ${number}` });
  const when = new Date().toISOString();
  live.mine = (live.mine ?? []).filter((one) => one !== change);
  const { title, url, head } = change;
  live.ended = [...(live.ended ?? []), endedModel(change.key, personAt(by), { title, url, head, merged, mergedAt: merged ? when : null, closedAt: when })];
  if (merged) a.github.has.history.merged = [...(a.github.has.history.merged ?? []), mergedChangeModel(change.key, when, { title, url, head, mergedBy: personAt(by) })];
}

describe("Wrap up", () => {
  const rows = (a: App) => a.wrap().map((row) => `${row.number}: ${row.wrap.finish}${row.wrap.review ? " (review)" : ""}`);
  const row = (a: App, number: number) => a.wrap().find((one) => one.number === number)!;
  const archive = (a: App) => (item: Parameters<typeof a.actions.archiveRows>[0][number], confirm: boolean, terminals?: string[]) => a.actions.archiveRows([item], confirm, item.key, terminals);
  const archived = (a: App) => a.paseo.agents.filter((one) => one.archivedAt).map((one) => one.id);
  // The app once these PRs of mine ended as `then` says, with Paseo's sessions listed.
  async function after(then: (a: App) => void) {
    const a = await app({ has: { live: {} } });
    then(a);
    await a.refresh();
    await a.listSessions();
    return a;
  }

  it("ATT-22: finished work with an idle session is a row saying how it finished; mine closed says not merged, a review says so", async () => {
    const a = await after((a) => {
      ended(a, 1);
      ended(a, 2, "dave");
      ended(a, 7, "me", false);
      a.github.has.history.reviewed = [{ key: key(9), repo: REPO, number: 9, title: "PR 9", url: "u9", author: alice, mergedAt: new Date().toISOString(), mergedBy: alice, labels: [] }];
      for (const number of [1, 2, 7, 9]) a.paseo.finished(key(number));
    });
    expect(rows(a).toSorted()).toEqual(["1: merged 0m ago", "2: merged 0m ago by dave", "7: closed 0m ago, not merged", "9: merged 0m ago by alice (review)"]);
  });

  it("ATT-22: a session working, needing me, or with a sub-agent at work keeps its row out until it's idle", async () => {
    const a = await after((a) => [1, 2, 3].forEach((number) => (ended(a, number), a.paseo.finished(key(number)))));
    const [one, two, three] = a.paseo.agents;
    Object.assign(one, { status: "running" });
    Object.assign(two, { requiresAttention: true });
    a.paseo.agents.push(paseoAgent("sub", { labels: { "paseo.parent-agent-id": three.id }, status: "running" }));
    await a.listSessions();
    expect(a.wrap()).toEqual([]);
  });

  it("ATT-22, HIS-07: a clean session is archived with its worktree at once, its row goes, and the note on that work is read", async () => {
    const a = await after((a) => (ended(a, 7, "dave"), a.paseo.finished(key(7))));
    expect(a.screen().notes.map((note) => note.number)).toEqual([]);
    expect(await pressArchive(row(a, 7), archive(a), false)).toBeUndefined();
    await a.poll();
    expect([archived(a), a.paseo.workspaces.filter((one) => one.archivedAt).length, a.wrap(), a.screen().notes, a.said()]).toEqual([["a2"], 1, [], [], ["Archived the session on #7"]]);
  });

  it("NAV-13, HIS-07: cleanup acknowledges a merge by someone else even for a session linked through its branch", async () => {
    const a = await after((a) => {
      a.paseo.finished(key(7));
      const space = a.paseo.workspaces[0];
      a.paseo.agents[0].labels = {};
      space.gitRuntime!.currentBranch = "shop-seven";
      space.gitRuntime!.remoteUrl = "https://github.com/acme/shop.git";
      a.github.has.live.mine = [changeModel(key(7), me, { head: "shop-seven" })];
      ended(a, 7, "dave");
    });
    expect(a.sidebar()[0].bucket).toBe("merged");
    await a.archiveMerged();
    await a.listSessions();
    await a.poll();
    expect(a.sidebar()).toEqual([]);
    expect(a.screen().notes).toEqual([]);
  });

  it("NAV-13: a scratch tab keeps a merged PR workspace active", async () => {
    const a = await after((a) => {
      ended(a, 7);
      a.paseo.finished(key(7));
      a.paseo.agents.push(paseoAgent("scratch", { workspaceId: a.paseo.workspaces[0].id }));
    });
    expect(a.sidebar()[0].bucket).toBe("active");
    await a.archiveMerged();
    expect(archived(a)).toEqual([]);
  });

  it("NAV-13, NAV-16: partial cleanup reports only workspaces kept when a prompt and a new tab arrive during archive", async () => {
    const a = await after((a) => {
      for (const n of [1, 2, 3]) {
        ended(a, n);
        a.paseo.finished(key(n));
      }
    });
    a.paseo.events.afterArchive = () => {
      a.paseo.agents[1] = { ...a.paseo.agents[1], status: "running" };
      a.paseo.agents.push(paseoAgent("scratch", { workspaceId: a.paseo.workspaces[2].id }));
    };
    const result = await a.archiveMerged();
    expect(result.summary).toBe("1 archived · 2 kept");
    expect(result.kept.map((r) => r.reason)).toEqual([expect.stringMatching(/Working/), expect.stringMatching(/tabs changed/)]);
    await a.listSessions();
    expect(a.sidebar().map((r) => r.title)).toEqual(["b3", "b5"]);
  });

  it("ATT-22: unsaved work and open terminals are named first, and nothing's archived until I confirm", async () => {
    const a = await after((a) => (ended(a, 7), a.paseo.finished(key(7), { dirty: true })));
    a.paseo.terminals.push({ id: "t1", name: "zsh", workspaceId: a.paseo.workspaces[0].id });
    const sheetShown = await pressArchive(row(a, 7), archive(a), false);
    expect(sheetShown).toMatchObject({ kind: "dirty", unsaved: [{ agentId: "a2", uncommitted: true, terminals: ["zsh"] }], terminals: ["t1"] });
    expect(archived(a)).toEqual([]);
    expect(await confirmArchive(row(a, 7), archive(a), true, ["t1"])).toBeNull();
    expect([archived(a), a.wrap()]).toEqual([["a2"], []]);
  });

  it("ATT-22: a worktree another session lives in stays, with a row saying why until it's dismissed; sub-agents go with their session", async () => {
    const a = await after((a) => (ended(a, 7), a.paseo.finished(key(7))));
    a.paseo.agents.push(paseoAgent("other", { workspaceId: a.paseo.workspaces[0].id, title: "Fix VAT" }), paseoAgent("sub", { labels: { "paseo.parent-agent-id": "a2" } }));
    await a.tap(() => void a.actions.archiveRows([row(a, 7)], false, key(7)));
    expect([archived(a).toSorted(), a.view().kept?.map((kept) => [kept.reason, kept.detail])]).toEqual([["a2", "sub"], [["session", "Fix VAT"]]]);
    await a.tap(() => a.actions.dismissKept(a.view().kept![0]));
    expect(a.view().kept).toEqual([]);
  });

  it("ATT-22: Archive all clean leaves the row with unsaved work", async () => {
    const a = await after((a) => [7, 9].forEach((number) => (ended(a, number), a.paseo.finished(key(number), { dirty: number === 9 }))));
    expect(await archiveAllClean(a.wrap(), (clean) => a.actions.archiveRows(clean, false))).toBeNull();
    expect(a.wrap().map((one) => one.number)).toEqual([9]);
  });

  it("ATT-22: groups are remembered whichever host answers first: a merged PR's session stays out while its issue's other PR is open (#112)", async () => {
    const JIRA = "jira.example.com";
    const named = (number: number) => pr(number, { head: `feature/OPS-87`, title: `PR ${number}` });
    let jira!: { release(): void };
    const h = await onMock(
      { mine: [named(101), named(102)] },
      { mocks: (clock) => [issuesHost(JIRA, { assigned: [issueModel(`${JIRA}/OPS-87`)] }, clock)].map((mock) => ((jira = mock.hold("live")), mock)) },
    );
    jira.release();
    await settle();
    const merged = endedModel(key(101), me, { title: "PR 101", head: "feature/OPS-87", mergedAt: at(0), closedAt: at(0) });
    const wrapped = (view: AttentionView) => wrapItems(view, [agent("a", key(101))], new Date(START)).map((item) => item.wrap.itemKey);
    expect(wrapped(await h.refresh({ mine: [named(102)], ended: [merged] }))).toEqual([]);
    expect(wrapped(await h.again())).toEqual([]);
  });

  it("ATT-22: the group a host saw last wins, though another host listed after it keeps what it saw before (#112)", async () => {
    const JIRA = "jira.example.com";
    const closes = { linkedIssues: [{ ...issue50, key: key(90), number: 90 }] };
    const h = await onMock({ mine: [pr(101, { head: "feature/OPS-87" })] }, { mocks: (clock) => [issuesHost(JIRA, { assigned: [issueModel(`${JIRA}/OPS-87`)] }, clock)] });
    h.mocks[0].has.down = { live: "Jira didn't answer." };
    await h.refresh({ mine: [pr(101, { head: "x", ...closes }), pr(102, { head: "y", ...closes })] });
    const merged = endedModel(key(101), me, { head: "x", mergedAt: at(0), closedAt: at(0) });
    const view = await h.refresh({ mine: [pr(102, { head: "y", ...closes })], ended: [merged] });
    expect(wrapItems(view, [agent("a", key(101))], new Date(START))).toEqual([]);
  });
});

describe("asking to close an issue", () => {
  const ISSUE = key(12);
  const open = (fields: Partial<ReferencedIssue> = {}): ReferencedIssue => ({ key: ISSUE, repo: REPO, number: 12, title: "Export to CSV", url: "u12", open: true, openChange: false, ...fields });
  const merged = (number: number, days = 1) => mergedChangeModel(key(number), daysAgo(days), { title: `Step ${number}`, closing: [ISSUE] });
  const asked = (view: AttentionView) => (view.closeAsks ?? []).map((ask) => [ask.number, ask.prs.map((one) => one.number)]);
  const onIssue = async (has: Partial<MockHas>) => {
    const h = await onMock({}, {});
    Object.assign(h.mock.has, has);
    await h.service.get("history");
    return h;
  };

  it("ATT-24, ATT-14: Close #12? closes it as completed and the row goes; Undo reopens it and asks again", async () => {
    const a = await app({
      has: {
        live: { assigned: [issueModel(ISSUE, { title: "Export to CSV" })] },
        history: { merged: [mergedChangeModel(key(8), new Date().toISOString(), { closing: [ISSUE] })], referenced: { [ISSUE]: open() } },
      },
    });
    const rows = () => a.wrap().map((row) => [row.number, !!row.wrap.ask]);
    expect(rows()).toEqual([[12, true]]);
    await a.tap(() => a.actions.askActions.onCloseIssue(a.wrap()[0]));
    expect([a.github.has.live.endedIssues?.map((one) => [one.number, one.reason]), rows(), a.undoRows()]).toEqual([[[12, "completed"]], [], ["Closed #12 as completed"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(rows()).toEqual([[12, true]]);
  });

  it("ATT-24: asks only once nobody's PR is open for it; Keep open lasts until another of its PRs merges", async () => {
    const h = await onIssue({ history: { merged: [merged(901, 2)], referenced: { [ISSUE]: open({ openChange: true }) } } });
    expect(asked(await now(h.service))).toEqual([]);
    h.mock.has.history.referenced = { [ISSUE]: open() };
    expect(asked(await h.service.get("history"))).toEqual([[12, [901]]]);
    expect(asked(await h.service.keepOpen(ISSUE, true))).toEqual([]);
    expect(asked(await h.service.get("history"))).toEqual([]);
    h.mock.has.history.merged!.push(merged(902));
    expect(asked(await h.service.get("history"))).toEqual([[12, [901, 902]]]);
  });

  it("ATT-24: once History finds a closed issue open again it asks at once, though a live refresh begun before ends later (#112)", async () => {
    const h = await onIssue({ history: { merged: [merged(901)], referenced: { [ISSUE]: open() } } });
    h.mock.has.referenced = { [ISSUE]: open({ open: false }) };
    expect(asked(await h.service.get("live"))).toEqual([]);
    const held = h.mock.hold("live");
    const live = h.service.get("live");
    await settle();
    h.jump(MINUTE);
    expect(asked(await h.service.get("history"))).toEqual([[12, [901]]]);
    held.release();
    expect(asked(await live)).toEqual([[12, [901]]]);
  });
});

// What I'm up to: my own work in Doing as one Markdown list, in the app as Doing's copy button copies it [ATT-25].
describe("what I'm up to", () => {
  const url = (number: number, kind = "pull") => `https://github.com/acme/shop/${kind}/${number}`;
  const mine = (number: number, title: string, fields: Partial<Change> = {}) => pr(number, { title, url: url(number), ...fields });
  const upTo = async (live: MockHas["live"], begin: (a: App) => void = () => {}) => {
    const a = await app({ has: { live } });
    begin(a);
    await a.listSessions();
    return a.screen().upTo.text.split("\n");
  };

  it("ATT-25: copies my own work led and sorted by kind, the latest I touched first within one; not reviews, replies or work waiting on others", async () => {
    const lines = await upTo({
      mine: [
        mine(1, "fix: crash on save", { checks: "failing", pushedAt: daysAgo(3), lastCommitAt: daysAgo(3) }),
        mine(2, "Bump deps", { decision: "approved" }),
        mine(3, "feat: dark mode", { draft: true }),
        mine(4, "fix: rounding", { pushedAt: daysAgo(1.5), lastCommitAt: daysAgo(1.5), decision: "changes_requested", reviews: [{ by: alice, state: "changes_requested", at: daysAgo(1) }] }),
        mine(6, "fix: waits on bob", { requested: [bob] }),
      ],
      reviews: [pr(9, { author: alice, title: "Their work", url: url(9) })],
      mentions: [thread(80, alice, [said(alice, "@me can you check?", 0.5)])],
    });
    expect(lines).toEqual([`- 🚀 [feat: dark mode](${url(3)})`, `- 🐞 [fix: rounding](${url(4)})`, `- 🐞 [fix: crash on save](${url(1)})`, `- 🔀 [Bump deps](${url(2)})`]);
  });

  it("ATT-25: an issue leads with the kind it has as assigned to me, its open PRs under it; a stack's bottom PR leads its others", async () => {
    const issue = { ...issue50, url: url(50, "issues") };
    const lines = await upTo({
      mine: [mine(1, "Part one", { linkedIssues: [issue], checks: "failing" }), mine(4, "Stack base", { head: "a" }), mine(5, "Stack top", { head: "b", base: "a" })],
      assigned: [issueModel(key(50), { title: "Issue 50", url: issue.url, labels: ["bug"] })],
    });
    expect(lines).toEqual([`- 🐞 [Issue 50](${issue.url})`, `  - [Part one](${url(1)})`, `- 🔀 [Stack base](${url(4)})`, `  - [Stack top](${url(5)})`]);
  });

  it("ATT-25: a session at work on it counts as touching it", async () => {
    const live = { mine: [mine(1, "fix: older", { pushedAt: daysAgo(3), lastCommitAt: daysAgo(3) }), mine(2, "fix: newer")] };
    const lines = await upTo(live, (a) => a.paseo.agents.push(startedAgent("s1", key(1), "fix", { updatedAt: new Date().toISOString() })));
    expect(lines).toEqual([`- 🐞 [fix: older](${url(1)})`, `- 🐞 [fix: newer](${url(2)})`]);
  });

  it("ATT-25: an assigned issue with no type or kind of label takes its kind from its PR's title, not its own", async () => {
    const issue = { ...issue50, title: "fix: export", url: url(50, "issues") };
    const lines = await upTo({ mine: [mine(1, "feat: export", { linkedIssues: [issue] })], assigned: [issueModel(key(50), { title: issue.title, url: issue.url })] });
    expect(lines[0]).toBe(`- 🚀 [fix: export](${issue.url})`);
  });

  it.each([
    ["an unclaimed issue, whatever its type", "unclaimed", { title: "Export breaks", type: "Bug" }],
    ["an issue assigned to me known only by its title", "assigned", { title: "fix: export" }],
  ] as const)("ATT-25: on another host, %s leading my PR leaves the PR's title to tell its kind", async (_what, list, fields) => {
    const JIRA = "jira.example.com";
    const issue = issueModel(`${JIRA}/OPS-87`, { url: "https://jira.example.com/browse/OPS-87", ...fields });
    const h = await onMock({ mine: [pr(101, { head: "feature/OPS-87", title: "feat: export" })] }, { mocks: (clock) => [issuesHost(JIRA, { [list]: [issue] }, clock)] });
    await settle();
    expect(doingCopy(await now(h.service), []).text).toBe(`- 🚀 [${issue.title}](${issue.url})\n  - [feat: export](${pr(101).url})`);
  });

  it("ATT-25: ⌘K's Copy doing copies on Doing once its sessions are known, once per pick, and says what it copied", async () => {
    const a = await app({ has: { live: { mine: [mine(1, "fix: crash on save", { checks: "failing" })] } } });
    const picked = copyParams("copyDoing");
    expect(a.pick(picked)).toBeNull();
    await a.listSessions();
    expect(a.pick(picked)).toEqual({ tab: "doing", text: `- 🐞 [fix: crash on save](${url(1)})`, said: "Copied 1 link of what you're doing" });
    expect(a.pick(picked)).toBeNull();
  });

  it("ATT-25: ⌘K's Copy doing waits for a host still answering, so its work isn't left out", async () => {
    const JIRA = "jira.example.com";
    const issue = issueModel(`${JIRA}/OPS-87`, { title: "Export breaks", url: "https://jira.example.com/browse/OPS-87", labels: ["bug"] });
    let jira!: { release(): void };
    const h = await onMock(
      { mine: [pr(101, { head: "feature/OPS-87", title: "feat: export" })] },
      { mocks: (clock) => [issuesHost(JIRA, { assigned: [issue] }, clock)].map((mock) => ((jira = mock.hold("live")), mock)) },
    );
    const picked = copyParams("copyDoing");
    expect(takeCopyPick(picked, await now(h.service), [])).toBeNull();
    jira.release();
    await settle();
    expect(takeCopyPick(picked, await now(h.service), [])?.text).toBe(`- 🐞 [Export breaks](${issue.url})\n  - [feat: export](${pr(101).url})`);
  });

  it("ATT-25: ⌘K's Copy doing doesn't take a failed host as the last to answer while another still is", async () => {
    const GITLAB = "gitlab.example.com";
    const mr = changeModel(`${GITLAB}/me/app!3`, personAt("me", GITLAB), { title: "Their side", url: `https://${GITLAB}/me/app/-/merge_requests/3`, decision: "approved" });
    let gitlab!: { release(): void };
    const h = await onMock(
      { mine: [pr(101, { title: "feat: export" })] },
      {
        mocks: (clock) => [
          ((jira) => ((jira.has.down = { live: "Jira didn't answer." }), jira))(issuesHost("jira.example.com", {}, clock)),
          ((slow) => ((gitlab = slow.hold("live")), slow))(issuesHost(GITLAB, { mine: [mr] }, clock, "gitlab")),
        ],
      },
    );
    const picked = copyParams("copyDoing");
    expect(takeCopyPick(picked, await now(h.service), [])).toBeNull();
    gitlab.release();
    await settle();
    expect(takeCopyPick(picked, await now(h.service), [])?.text).toContain("[Their side]");
  });

  it("ATT-25: ⌘K's Copy doing doesn't wait on a later refresh once each host has answered or failed", async () => {
    const h = await onMock(
      { mine: [pr(101, { title: "feat: export" })] },
      { mocks: (clock) => [((jira) => ((jira.has.down = { live: "Jira didn't answer." }), jira))(issuesHost("jira.example.com", {}, clock))] },
    );
    const held = h.mock.hold("live");
    const live = h.service.get("live");
    await settle();
    const view = await now(h.service);
    expect([view.feeds.live.refreshing, takeCopyPick(copyParams("copyDoing"), view, [])?.text]).toEqual([true, `- 🚀 [feat: export](${pr(101).url})`]);
    held.release();
    await live;
  });

  it("ATT-25: an issue I started is copied once it's assigned to me, not one I'm only investigating", async () => {
    const lines = await upTo(
      { assigned: [issueModel(key(6), { title: "Mine", url: url(6, "issues"), type: "Feature" })], unclaimed: [issueModel(key(7), { title: "Not mine", url: url(7, "issues") })] },
      (a) => a.paseo.agents.push(startedAgent("s6", key(6), "start"), startedAgent("s7", key(7), "start")),
    );
    expect(lines).toEqual([`- 🚀 [Mine](${url(6, "issues")})`]);
  });
});
