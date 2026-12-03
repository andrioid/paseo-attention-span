import { describe, expect, it } from "vitest";
import type { AttentionView, Item } from "../shared/attention";
import { bitbucketCloud } from "./bitbucket/source";
import { bitbucket, HOST as BITBUCKET, made as madeOnBitbucket, me as meOnBitbucket, key as bitbucketKey, reviewer, bob, HOUR } from "./bitbucket/fake";
import { gitLab } from "./gitlab/fake";
import { gitLabHost } from "./gitlab/source";
import { jira, key as jiraKey, mine } from "./jira/fake";
import { jiraSite } from "./jira/source";
import { changeModel, personAt } from "../shared/test-builders";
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
  const h = harness({ refreshMinutes: 600 }, { gitHub: false, adapters: [jiraSite(site.jira.run, () => START), bitbucketCloud(site.bitbucket.run, () => START)] });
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

describe("the Jira issue a description is about", () => {
  // The Jira issue my pull request #1 on Bitbucket is beneath once it says `description`, with OPS-87 and OPS-88 mine.
  const under = async (description: string) => {
    const view = await now((await onJiraAndBitbucket([madeOnBitbucket("acme/shop", 1, meOnBitbucket, { description })])).service);
    return cards(view).find((item) => item.children.some((child) => child.key === bitbucketKey("acme/shop", 1)))?.key ?? null;
  };

  it.each<[string, string, string | null]>([
    ["names it", "Jira: OPS-87", "OPS-87"],
    ["links to it", "See https://acme.atlassian.net/browse/OPS-87 for why.", "OPS-87"],
    ["names it first, though a quote of no lines names another before", ">>>\nOPS-88\n>>>\nFor OPS-87", "OPS-88"],
    ["names it past indented code naming another", "Example:\n\n    OPS-88\n\nFor OPS-87", "OPS-87"],
    ["names it past a quote naming another", "> OPS-88\nFor OPS-87", "OPS-87"],
    ["names it past inline code naming another", "Run ``OPS-88 `x` here`` or `a\nOPS-88` first.\nFor OPS-87", "OPS-87"],
    ["names it past fenced code with what looks like a comment", "```html\n<!-- OPS-88\n```OPS-88\n```\nFor OPS-87", "OPS-87"],
    ["names it past a comment mark in inline code", "The token `<!--` opens a comment.\n\nFor OPS-87 <!-- OPS-88 -->", "OPS-87"],
    ["names it after a quote of a quote", ">>> OPS-88 said\nFor OPS-87", "OPS-87"],
    ["only names it in code, quotes or template comments", "`OPS-87`\n\n```\nOPS-87\n```\n> OPS-87\n<!-- OPS-87 -->", null],
    ["only names another cut short where it's long", `${"x ".repeat(32_765)}OPS-871`, null],
  ])("ATT-03: one whose description %s is beneath that", async (_what, description, issue) => {
    expect(await under(description)).toBe(issue && jiraKey(issue));
  });

  it("ATT-03: on GitLab, a quote between lines of >>> names nothing", async () => {
    const site = { jira: jira([mine("OPS-87"), mine("OPS-88")]), gitlab: gitLab({ path: "group/app" }) };
    site.gitlab.mr(1, { description: ">>>\nOPS-88\n>>>\nFor OPS-87" });
    const h = harness({ refreshMinutes: 600 }, { gitHub: false, adapters: [jiraSite(site.jira.run, () => START), gitLabHost(site.gitlab.run)] });
    await h.start();
    expect(beneath(await now(h.service), jiraKey("OPS-87"))).toEqual(["gitlab.com/group/app!1"]);
  });
});

describe("a Jira issue and its pull request on GitHub", () => {
  const pr = (fields: Parameters<typeof changeModel>[2]) => changeModel("acme/shop#101", personAt("me"), fields);

  it.each([
    ["its branch", pr({ head: "OPS-88-export" })],
    ["its description", pr({ head: "export", describes: ["OPS-88"] })],
  ])("ATT-03: named by %s, it's beneath the issue, which leaves Next up", async (_by, found) => {
    const { run } = jira([mine("OPS-87"), mine("OPS-88")]);
    const h = harness({ refreshMinutes: 600 }, { gitHub: { live: { mine: [found] } }, adapters: [jiraSite(run, () => START)] });
    await h.start();
    const view = await now(h.service);
    expect(beneath(view, jiraKey("OPS-88"))).toEqual(["acme/shop#101"]);
    expect(nextUp(view)).toEqual([jiraKey("OPS-87")]);
  });
});
