import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Target } from "../../shared/attention";
import { changeModel, personAt } from "../../shared/test-builders";
import { jiraSite } from "./source";
import type { Adf } from "./adf";
import { harness, MINUTE, now, plugin, START } from "../test-harness";
import { EMAIL, HOST, type Item, item, jira, key, mine, user } from "./fake";

// What only Jira does, from what twg answers to what's shown, and what reaches Jira from a tap.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
const OPS = { jira: { nextUp: { projects: ["OPS"] } } };
const keys = (issues: { key: string }[]) => issues.map((one) => one.key);
const target: Target = { kind: "issue", repo: `${HOST}/OPS`, number: 3, title: "t", url: "u" };
async function started(items: Item[], config: Record<string, unknown> = {}) {
  const { site, run } = jira(items);
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: [jiraSite(run, () => START)] });
  await h.start();
  return { ...h, site, source: h.service.source(target.repo), refresh: async () => (h.jump(MINUTE), h.service.get("live")) };
}

describe("Jira's issues", () => {
  it("SRC-08, NXT-06, NXT-01, NXT-02: mine from any project, then the chosen projects' unclaimed without epics, as the site ranks them", async () => {
    const epic = { issuetype: { name: "Epic", hierarchyLevel: 1 } };
    const h = await started([mine("PAY-1"), item("OPS-3"), item("OPS-5", { priority: { id: "1", name: "Highest" } }), item("OPS-7", epic), item("PAY-8")], OPS);
    const view = await now(h.service);
    expect([keys(view.assigned), keys(view.unclaimed)]).toEqual([[key("PAY-1")], [key("OPS-5"), key("OPS-3")]]);
  });

  it("ATT-03: a pull request whose branch names one of mine goes under it", async () => {
    const { run } = jira([mine("OPS-87")]);
    const found = changeModel("acme/shop#101", personAt("me"), { head: "OPS-87-fix-login", checks: "failing" });
    const h = harness({ refreshMinutes: 600 }, { gitHub: { live: { mine: [found] } }, others: [jiraSite(run, () => START).source(HOST)] });
    await h.start();
    const card = (await now(h.service)).doing.flatMap(({ items }) => items).find((of) => of.key === key("OPS-87"));
    expect(card?.children.map((child) => child.key)).toEqual(["acme/shop#101"]);
  });

  it("SRC-07, PRIV-01: it's there where twg has a profile for the site, named, never by email; without one it isn't mentioned", async () => {
    const h = await started([]);
    const hosts = (await h.service.setup()).hosts;
    expect([hosts.map(({ host, status }) => [host, status?.name]), JSON.stringify(hosts).includes(EMAIL)]).toEqual([[[HOST, "Kim"]], false]);
    const { site, run } = jira([]);
    site.profiles = [];
    const none = harness({ refreshMinutes: 600 }, { gitHub: false, adapters: [jiraSite(run, () => START)] });
    await none.start();
    expect((await none.service.setup()).hosts).toEqual([]);
  });
});

describe("adding a project in Settings", () => {
  it("SRC-02: projects are found by key or by name, with the name they show under", async () => {
    const { run } = jira([]);
    const server = await plugin({ adapters: [jiraSite(run, () => START)] });
    await server.ask("setup.status");
    const find = (query: string) => server.ask<{ projects: unknown[] }>("config.find-projects", { host: HOST, query }).then(({ projects }) => projects);
    expect(await Promise.all(["", "pay", "operations", "nothing"].map(find))).toEqual([
      [
        { key: "OPS", name: "Operations" },
        { key: "PAY", name: "Payments" },
      ],
      [{ key: "PAY", name: "Payments" }],
      [{ key: "OPS", name: "Operations" }],
      [],
    ]);
  });
});

describe("what a tap sends Jira", () => {
  it("NXT-05, NXT-07: Claim assigns it to me and Unclaim to nobody, and the list follows", async () => {
    const h = await started([item("OPS-3")], OPS);
    await h.source.claim!(target);
    const claimed = await h.refresh();
    await h.source.unclaim!(target);
    const given = await h.refresh();
    expect([claimed, given].map((view) => [keys(view.assigned), keys(view.unclaimed)])).toEqual([
      [[key("OPS-3")], []],
      [[], [key("OPS-3")]],
    ]);
  });

  it("SAFE-01: whoever took it since keeps it, whether I claim it or give it back", async () => {
    const h = await started([item("OPS-3")], OPS);
    const bob = user("557058:bob", "Bob");
    h.site.items = [item("OPS-3", { assignee: bob })];
    for (const change of [h.source.claim!, h.source.unclaim!]) await expect(change(target)).rejects.toThrow("OPS-3 is assigned to Bob now.");
    expect(h.site.items[0].assignee).toBe(bob);
  });

  it("ATT-06: the sheet has its description, from Jira's own format", async () => {
    const h = await started([item("OPS-3")], OPS);
    const text = (value: string, ...marks: string[]): Adf => ({ type: "text", text: value, marks: marks.map((type) => ({ type })) });
    const description: Adf = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("Open "), text("login", "strong")] }] }] },
        { type: "codeBlock", attrs: { language: "sh" }, content: [text("npm start")] },
      ],
    };
    h.site.talk["OPS-3"] = { description };
    expect((await h.source.itemDetails(target, undefined, false)).description).toBe("## Steps\n\n- Open **login**\n\n```sh\nnpm start\n```");
  });
});
