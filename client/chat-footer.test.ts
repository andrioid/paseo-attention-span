import { describe, expect, it } from "vitest";
import type { Change } from "../server/model";
import type { MockHas } from "../server/mock/source";
import { changeModel, endedModel, issueModel, mergedChangeModel, personAt, startedAgent } from "../shared/test-builders";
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
    expect(await footerOn(live, key(1))).toEqual({ refs: ["issue 50", "pr 2"], title: "Issue 50", status: "Ready to merge", muted: false });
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

  it("SES-12: while the session works there's no footer, and it's back once the turn ends", async () => {
    const a = await app({ has: { live: { mine: [pr(7, { decision: "approved" })] } } });
    const agentId = a.paseo.finished(key(7));
    const session = a.paseo.agents.find((agent) => agent.id === agentId)!;
    session.status = "running";
    await a.listSessions();
    expect(a.footer(agentId)).toBeNull();
    session.status = "idle";
    await a.listSessions();
    expect(a.footer(agentId)).toMatchObject({ refs: ["pr 7"] });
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
