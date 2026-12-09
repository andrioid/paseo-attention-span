import { describe, expect, it } from "vitest";
import type { Change } from "../server/model";
import type { MockHas } from "../server/mock/source";
import { changeModel, issueModel, personAt } from "../shared/test-builders";
import { app } from "./test-app";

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
  it("SES-12: on my approved PR, its number, why it's in Doing, and Merge on the right", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(7))).toEqual({ refs: ["pr 7"], status: "Ready to merge", muted: false, action: "Merge" });
  });

  it("SES-12: with CI failing it offers nothing, as Fix CI is a session and I'm in one", async () => {
    expect(await footerOn({ mine: [pr(5, { checks: "failing" })] }, key(5))).toEqual({ refs: ["pr 5"], status: "CI failing", muted: false, action: undefined });
  });

  it("SES-12: while it's out of my hands it's muted, with nothing to press", async () => {
    expect(await footerOn({ mine: [pr(3, { requested: [bob] })] }, key(3))).toEqual({ refs: ["pr 3"], status: "Waiting for review", muted: true, action: undefined });
  });

  it("SES-12: on an issue's PR, the issue first, then the PR its actions apply to", async () => {
    const live = { mine: [pr(1, { linkedIssues: [issue50], checks: "failing" }), pr(2, { linkedIssues: [issue50], decision: "approved" })], assigned: [issueModel(key(50))] };
    expect(await footerOn(live, key(1))).toEqual({ refs: ["issue 50", "pr 2"], status: "Ready to merge", muted: false, action: "Merge" });
  });

  it("SES-12: a session on nothing in Doing or Waiting has no footer", async () => {
    expect(await footerOn({ mine: [pr(7, { decision: "approved" })] }, key(99))).toBeNull();
  });
});
