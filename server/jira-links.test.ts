import { describe, expect, it } from "vitest";
import type { AttentionView, Item } from "../shared/attention";
import { bitbucketCloud } from "./bitbucket/source";
import { bitbucket, HOST as BITBUCKET, made as madeOnBitbucket, me as meOnBitbucket, key as bitbucketKey, reviewer, bob, HOUR } from "./bitbucket/fake";
import { jira, key as jiraKey, mine } from "./jira/fake";
import { jiraSite } from "./jira/source";
import { GITHUB_HOST } from "../shared/identity";
import { changeModel, personAt } from "../shared/test-builders";
import { mockHost } from "./mock/source";
import { at, harness, now, START } from "./test-harness";

// Jira's issues leading the pull requests made for them on Bitbucket and GitHub, each from its real adapter [ATT-03].

const cards = (view: AttentionView): Item[] => [...view.doing, ...view.waiting].flatMap(({ items }) => items);
const card = (view: AttentionView, of: string) => cards(view).find((item) => item.key === of);
const shown = (view: AttentionView) => cards(view).map((item) => item.key);
const nextUp = (view: AttentionView) => [...view.assigned, ...view.unclaimed].map((issue) => issue.key);
const beneath = (view: AttentionView, of: string) => card(view, of)?.children.map((child) => child.key);

async function onJiraAndBitbucket(prs: ReturnType<typeof madeOnBitbucket>[]) {
  const site = { jira: jira([mine("OPS-87"), mine("OPS-88")]), bitbucket: bitbucket() };
  site.bitbucket.site.prs = prs;
  const h = harness({ refreshMinutes: 600 }, undefined, { gitHub: false, adapters: [jiraSite(site.jira.run, () => START), bitbucketCloud(site.bitbucket.run, () => START)] });
  await h.start();
  return { ...h, site };
}

describe("a Jira issue and its pull request on Bitbucket", () => {
  const approved = { reviewers: [bob], participants: [reviewer(bob, "approved", at(-HOUR))] };
  const ready = (fields: Parameters<typeof madeOnBitbucket>[3]) => madeOnBitbucket("acme/shop", 1, meOnBitbucket, { ...approved, ...fields });
  const branch = (name: string) => ({ ...ready({}).pr.source, branch: { name } });

  it.each([
    ["its branch", ready({ source: branch("OPS-87-import") })],
    ["its title", ready({ title: "OPS-87: import prices" })],
    ["a link in its description", ready({ description: "For https://acme.atlassian.net/browse/OPS-87." })],
  ])("ATT-03, SAFE-01: named by %s, it's beneath the issue, which leaves Next up, and Merge merges it on Bitbucket", async (_by, pr) => {
    const h = await onJiraAndBitbucket([pr]);
    const view = await now(h.service);
    expect([shown(view), beneath(view, jiraKey("OPS-87")), nextUp(view)]).toEqual([[jiraKey("OPS-87")], [bitbucketKey("acme/shop", 1)], [jiraKey("OPS-88")]]);
    const item = card(view, jiraKey("OPS-87"))!;
    expect(item.actions).toContain("merge");
    await h.service.source(`${BITBUCKET}/acme/shop`, "merge").merge(item.target);
    expect(h.site.bitbucket.site.merged).toEqual([{ id: 1, strategy: "squash" }]);
  });

  it("ATT-03: one that names no issue is a card of its own, and the issue stays in Next up", async () => {
    const view = await now((await onJiraAndBitbucket([ready({})])).service);
    expect([shown(view), nextUp(view)]).toEqual([[bitbucketKey("acme/shop", 1)], [jiraKey("OPS-87"), jiraKey("OPS-88")]]);
  });
});

describe("a Jira issue and its pull request on GitHub", () => {
  const pr = (fields: Parameters<typeof changeModel>[2]) => changeModel("acme/shop#101", personAt("me"), fields);

  it.each([
    ["its branch", pr({ head: "OPS-88-export" })],
    ["its description", pr({ head: "export", describes: ["OPS-88"] })],
  ])("ATT-03: named by %s, it's beneath the issue, which leaves Next up", async (_by, found) => {
    const { run } = jira([mine("OPS-87"), mine("OPS-88")]);
    const github = (clock: () => number) => [mockHost("github", GITHUB_HOST, clock, { has: { live: { mine: [found] } } })];
    const h = harness({ refreshMinutes: 600 }, undefined, { gitHub: false, adapters: [jiraSite(run, () => START)], mocks: github });
    await h.start();
    const view = await now(h.service);
    expect(beneath(view, jiraKey("OPS-88"))).toEqual(["acme/shop#101"]);
    expect(nextUp(view)).toEqual([jiraKey("OPS-87")]);
  });
});
