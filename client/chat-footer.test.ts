import { describe, expect, it } from "vitest";
import type { Change } from "../server/model";
import type { MockHas } from "../server/mock/source";
import { messageModel, conversationModel, changeModel, endedModel, issueModel, mergedChangeModel, personAt, startedAgent } from "../shared/test-builders";
import { setReady } from "../shared/rpc";
import { app, card, nextUp } from "./test-app";

// The item a session works on, at the bottom of its chat [SES-12], in the app over a made-up GitHub and Paseo.

const key = (number: number) => `acme/shop#${number}`;
const [me, bob] = [personAt("me"), personAt("bob")];
const pr = (number: number, fields: Partial<Change> = {}) => changeModel(key(number), me, { title: `PR ${number}`, head: `b${number}`, decision: "undecided", ...fields });
const now = new Date().toISOString();
const merged = (number: number, fields: Parameters<typeof mergedChangeModel>[2] = {}) => mergedChangeModel(key(number), now, { title: `PR ${number}`, head: `b${number}`, mergedBy: me, ...fields });
const issue50 = { key: key(50), repo: "acme/shop", number: 50, title: "Issue 50", url: "u50" };

// The footer of a session on `itemKey`, with these lists.
async function footerOn(live: MockHas["live"], itemKey: string) {
  const a = await app({ has: { live } });
  const agentId = a.paseo.finished(itemKey);
  await a.listSessions();
  return a.footer(agentId);
}

describe("a session's chat footer", () => {
  it("SES-12: on my approved PR, its number and title, and why it's in Doing", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(7))).toEqual({ refs: ["pr 7"], title: "PR 7", status: "Ready to merge", muted: false });
  });

  it("SES-12: while it's out of my hands it's muted", async () => {
    expect(await footerOn({ mine: [pr(3, { requested: [bob] })] }, key(3))).toEqual({ refs: ["pr 3"], title: "PR 3", status: "Waiting for review", muted: true });
  });

  it("SES-12: on an issue's PR, the issue first, then the PR its actions apply to, under the issue's title", async () => {
    const live = { mine: [pr(1, { linkedIssues: [issue50], checks: "failing" }), pr(2, { linkedIssues: [issue50], decision: "approved" })], assigned: [issueModel(key(50))] };
    expect(await footerOn(live, key(1))).toEqual({ refs: ["issue 50", "pr 1"], title: "Issue 50", status: "CI failing", muted: false });
    expect(await footerOn(live, key(2))).toEqual({ refs: ["issue 50", "pr 2"], title: "Issue 50", status: "Ready to merge", muted: false });
  });

  it("SES-12: while a change from the footer's sheet runs, the screen's card waits for it too, and the other way round", async () => {
    const a = await app({ has: { live: { mine: [pr(6, { draft: true })] } } });
    const footer = a.footerActions();
    const stop = [footer.subscribe(() => {}), a.actions.subscribe(() => {})];
    const release = a.hold(setReady.name);
    footer.itemActions(a.view(), a.sessions()).act(card(a.view(), 6)!, "ready");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(a.actions.state().busy.has(key(6))).toBe(true);
    release();
    await a.tap(() => {});
    expect(a.actions.state().busy.size).toBe(0);
    stop.forEach((unsubscribe) => unsubscribe());
  });

  it("SES-12: the PR stays accessible throughout an agent turn", async () => {
    const a = await app({ has: { live: { mine: [pr(7, { decision: "approved" })] } } });
    const agentId = a.paseo.finished(key(7));
    const session = a.paseo.agents.find((agent) => agent.id === agentId)!;
    session.status = "running";
    await a.listSessions();
    expect(a.footer(agentId)).toMatchObject({ refs: ["pr 7"] });
    session.status = "idle";
    await a.listSessions();
    expect(a.footer(agentId)).toMatchObject({ refs: ["pr 7"] });
  });

  it("SES-12: a merged PR remains identifiable without cleanup while an agent still works", async () => {
    const a = await app({ has: { live: { ended: [endedModel(key(7), me, { title: "PR 7", head: "b7", mergedAt: now, closedAt: now })] }, history: { merged: [merged(7)] } } });
    const id = a.paseo.finished(key(7));
    a.paseo.agents[0].status = "running";
    await a.listSessions();
    expect(a.footer(id)?.refs).toEqual(["pr 7"]);
    expect(a.footerSheet(id)).not.toContain("archive");
    expect(a.sidebar()[0].bucket).toBe("active");
  });
  it("SES-12: once my PR merges, its footer stays, saying it's in Wrap up, and its sheet archives the session", async () => {
    const a = await app({ has: { live: { ended: [endedModel(key(7), me, { title: "PR 7", head: "b7", mergedAt: now, closedAt: now })] }, history: { merged: [merged(7)] } } });
    const agentId = a.paseo.finished(key(7));
    await a.listSessions();
    expect([a.footer(agentId), a.footerSheet(agentId)]).toEqual([{ refs: ["pr 7"], title: "PR 7", status: "Wrap up", muted: false }, ["github", "archive"]]);
  });

  it("SES-12: on an issue Wrap up asks to close, its sheet closes it or keeps it open", async () => {
    const referenced = { [key(50)]: { ...issue50, open: true, openChange: false } };
    const a = await app({ has: { live: { assigned: [issueModel(key(50), { title: "Issue 50" })] }, history: { merged: [merged(7, { closing: [key(50)] })], referenced } } });
    const agentId = a.paseo.finished(key(50));
    await a.listSessions();
    expect([a.footer(agentId)?.status, a.footerSheet(agentId)]).toEqual(["Wrap up", ["github", "start", "close", "keep"]]);
  });

  it("SES-12, SES-11: on an issue I started from Next up, before there's a pull request, its number and title, In progress", async () => {
    const a = await app({ has: { live: { assigned: [issueModel(key(50), { title: "Issue 50" })] } } });
    await a.listSessions();
    await a.tap(() => a.actions.issueActions.onStart(nextUp(a.view())[0], false));
    const session = a.paseo.agents.at(-1)!;
    session.status = "idle";
    await a.listSessions();
    expect(a.footer(session.id)).toEqual({ refs: ["issue 50"], title: "Issue 50", status: "In progress", muted: false });
  });

  it("SES-12, SES-11: on an issue I started that Next up doesn't know, its number and its session's title", async () => {
    const a = await app({ has: { live: {} } });
    a.paseo.agents.push(startedAgent("s", key(60), "start", { title: "Fix the export" }));
    await a.listSessions();
    expect(a.footer("s")).toEqual({ refs: ["issue 60"], title: "Fix the export", status: "In progress", muted: false });
  });

  it("SES-12: a session on nothing in Doing or Waiting has no footer", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(99))).toBeNull();
  });
});

describe("session navigation", () => {
  it("NAV-10, ATT-14: closing a session’s own PR leaves the leading PR open and offers Undo", async () => {
    const a = await app({
      has: { live: { mine: [pr(1, { linkedIssues: [issue50], checks: "failing" }), pr(2, { linkedIssues: [issue50], decision: "approved" })], assigned: [issueModel(key(50))] } },
    });
    const id = a.paseo.finished(key(1));
    await a.listSessions();
    await a.tap(() => a.closeFromSession(id));
    expect(a.github.has.live.mine?.map((p) => p.number)).toEqual([2]);
    expect(a.undoRows()).toContain("PR 1 closed");
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(a.github.has.live.mine?.some((p) => p.number === 1)).toBe(true);
  });
  it("NAV-13: project cleanup leaves another project alone, and global cleanup still skips dirty sessions", async () => {
    const numbers = [7, 8, 9];
    const a = await app({
      has: { live: { ended: numbers.map((n) => endedModel(key(n), me, { title: "PR " + n, head: "b" + n, mergedAt: now, closedAt: now })) }, history: { merged: numbers.map((n) => merged(n)) } },
    });
    for (const n of numbers) a.paseo.finished(key(n), { project: n === 8 ? "other" : "shop", dirty: n === 9 });
    await a.listSessions();
    await a.archiveMerged("shop");
    expect(a.sidebar().map((row) => row.title)).toEqual(["On " + key(8), "On " + key(9)]);
    await a.archiveMerged();
    expect(a.sidebar().map((row) => row.title)).toEqual(["On " + key(9)]);
  });
  it("WAI-07: a review stays off the list while I owe a reply and returns after dismissal", async () => {
    const request = conversationModel(key(2), me, [messageModel(bob, "@me which one?", new Date(Date.now() - 60000).toISOString())], { kind: "pr" });
    const a = await app({
      has: {
        live: {
          mine: [pr(1, { requested: [bob], linkedIssues: [issue50] }), pr(2, { requested: [bob], linkedIssues: [issue50] }), pr(3, { requested: [bob] })],
          mentions: [request],
          assigned: [issueModel(key(50))],
        },
      },
    });
    const id = a.paseo.finished(key(3));
    await a.listSessions();
    expect(a.copyWaiting(id, "bob")).toContain("[PR 1]");
    expect(a.copyWaiting(id, "bob")).not.toContain("[PR 2]");
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).dismiss(card(a.view(), 50)!));
    expect(a.copyWaiting(id, "bob")).toContain("[PR 2]");
  });
  it("NAV-03, NAV-08: a shared PR has two searchable conversations alongside my unlinked chat", async () => {
    const a = await app({ has: { live: { mine: [pr(1, { linkedIssues: [issue50] })], assigned: [issueModel(key(50))] } } });
    a.paseo.finished(key(1));
    const agent = a.paseo.agents[0];
    agent.title = "Implement";
    a.paseo.agents.push({ ...agent, id: "review", title: "Review" }, { id: "notes", title: "Notes", status: "idle" });
    await a.listSessions();
    expect(a.sidebar("Issue 50").map((s) => s.title)).toEqual(["Implement", "Review"]);
    expect(a.sidebar("#1").map((s) => s.refs)).toEqual([
      ["50", "1"],
      ["50", "1"],
    ]);
    expect(a.sidebar().map((s) => s.title)).toContain("Notes");
  });
  it("NAV-09, NAV-11: a finished result stays active until read while failing checks stay visible", async () => {
    const a = await app({ has: { live: { mine: [pr(1, { requested: [bob] }), pr(2, { checks: "failing" })] } } });
    a.paseo.finished(key(1));
    a.paseo.finished(key(2));
    const agent = a.paseo.agents[0];
    agent.requiresAttention = true;
    agent.attentionReason = "finished";
    await a.listSessions();
    expect(a.sidebar()).toMatchObject([
      { bucket: "active", unread: true },
      { bucket: "active", ci: true },
    ]);
    agent.requiresAttention = false;
    await a.listSessions();
    expect(a.sidebar()[0].bucket).toBe("waiting");
  });
  it("NAV-07, NAV-13: Recent keeps a merged session with local edits and ignores background activity", async () => {
    const a = await app({ has: { live: { ended: [endedModel(key(7), me, { title: "PR 7", head: "b7", mergedAt: now, closedAt: now })] }, history: { merged: [merged(7)] } } });
    a.paseo.finished(key(7), { dirty: true });
    a.paseo.agents[0].lastUserMessageAt = now;
    a.paseo.agents.push(
      { id: "old", title: "Older", status: "running", updatedAt: now, lastUserMessageAt: "2025-01-01T00:00:00Z" },
      { id: "read", title: "Just read", status: "idle", updatedAt: now },
    );
    await a.listSessions();
    expect(a.sidebar("", true)).toMatchObject([{ bucket: "merged" }, { title: "Older" }]);
  });
  it("WAI-06: copy distinct requests under the same issue, including a PR without a session, leaving out blocked work", async () => {
    const mine = [1, 2, 3].map((n) => pr(n, { requested: [bob], url: "https://github.com/acme/shop/pull/" + n, linkedIssues: n === 3 ? [] : [issue50], checks: n === 3 ? "failing" : "passing" }));
    const a = await app({ has: { live: { mine, assigned: [issueModel(key(50))] } } });
    const id = a.paseo.finished(key(1));
    a.paseo.finished(key(1));
    await a.listSessions();
    expect(a.copyWaiting(id, "bob")?.split("\n")).toEqual(expect.arrayContaining([expect.stringContaining("[PR 1]"), expect.stringContaining("[PR 2]")]));
    expect(a.copyWaiting(id, "bob", "PR 2")?.split("\n")).toEqual([expect.stringContaining("[PR 1]")]);
  });
});
