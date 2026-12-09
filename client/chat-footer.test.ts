import { describe, expect, it } from "vitest";
import type { Change } from "../server/model";
import type { MockHas } from "../server/mock/source";
import { changeModel, issueModel, personAt } from "../shared/test-builders";
import { setReady } from "../shared/rpc";
import { app, card } from "./test-app";

// The item a session works on, at the bottom of its chat [SES-12], in the app over a made-up GitHub and Paseo.

const key = (number: number) => `acme/shop#${number}`;
const [me, bob] = [personAt("me"), personAt("bob")];
const pr = (number: number, fields: Partial<Change> = {}) => changeModel(key(number), me, { title: `PR ${number}`, head: `b${number}`, decision: "undecided", ...fields });
const issue50 = { key: key(50), repo: "acme/shop", number: 50, title: "Issue 50", url: "u50" };

// The footer of a session on `itemKey`, with these lists.
async function footerOn(live: MockHas["live"], itemKey: string) {
  const a = await app({ has: { live } });
  const agentId = a.paseo.finished(itemKey);
  await a.listSessions();
  return a.footer(agentId);
}

describe("a session's chat footer", () => {
  it("SES-12: on my approved PR, its number and title, why it's in Doing, and Merge on the right", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(7))).toEqual({ refs: ["pr 7"], title: "PR 7", status: "Ready to merge", muted: false, action: "Merge" });
  });

  it("SES-12: with CI failing it offers nothing, as Fix CI is a session and I'm in one", async () => {
    expect(await footerOn({ mine: [pr(5, { checks: "failing" })] }, key(5))).toEqual({ refs: ["pr 5"], title: "PR 5", status: "CI failing", muted: false, action: undefined });
  });

  it("SES-12: while it's out of my hands it's muted, with nothing to press", async () => {
    expect(await footerOn({ mine: [pr(3, { requested: [bob] })] }, key(3))).toEqual({ refs: ["pr 3"], title: "PR 3", status: "Waiting for review", muted: true, action: undefined });
  });

  it("SES-12: on an issue's PR, the issue first, then the PR its actions apply to, under the issue's title", async () => {
    const live = { mine: [pr(1, { linkedIssues: [issue50], checks: "failing" }), pr(2, { linkedIssues: [issue50], decision: "approved" })], assigned: [issueModel(key(50))] };
    expect(await footerOn(live, key(1))).toEqual({ refs: ["issue 50", "pr 2"], title: "Issue 50", status: "Ready to merge", muted: false, action: "Merge" });
  });

  it("SES-12: when it needs a reviewer, Request review, which opens the card's picker", async () => {
    expect(await footerOn({ mine: [pr(8)] }, key(8))).toEqual({ refs: ["pr 8"], title: "PR 8", status: "Needs a reviewer", muted: false, action: "Request review" });
  });

  it("SES-12: while the footer's change runs, the screen's card waits for it too, and the other way round", async () => {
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
    expect(a.footer(agentId)).toMatchObject({ refs: ["pr 7"], action: "Merge" });
  });

  it("SES-12: a session on nothing in Doing or Waiting has no footer", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(99))).toBeNull();
  });
});
