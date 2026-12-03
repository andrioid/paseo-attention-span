import { describe, expect, it, vi } from "vitest";
import { type AttentionView, sessionTitle } from "../../shared/attention";
import { feedLine, hostRows } from "../../shared/hosts";
import { renderPrompt } from "../../shared/prompts";
import { isClear } from "../../shared/still";
import { AttentionConfig } from "../../shared/config";
import { contextText } from "../session-context";
import { changeModel, personAt } from "../../shared/test-builders";
import { jiraSite } from "./source";
import type { Adf } from "./adf";
import { at, harness, MINUTE, now, START } from "../test-harness";
import { DAY, DOING, DONE, EMAIL, HOST, type Item, ME, item, jira, jiraTime, key, mine, user } from "./fake";

// Jira, from what it answers to what the screen shows. Jira and twg are made up.

async function started(items: Item[], config: Record<string, unknown> = {}, state?: unknown) {
  const { site, run } = jira(items);
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: [jiraSite(run, () => START)], state });
  await h.start();
  const refresh = async (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed));
  return { ...h, site, refresh };
}
const OPS = { jira: { nextUp: { projects: ["OPS"] } } };
const keys = (issues: { key: string }[]) => issues.map((issue) => issue.key);
const errors = () => vi.spyOn(console, "error").mockImplementation(() => {});

describe("Jira in Next up", () => {
  it("NXT-06, SRC-08: with no project chosen, what's assigned to me shows, from any project, and nothing unclaimed", async () => {
    const h = await started([mine("OPS-1"), mine("PAY-2", { issuetype: { name: "Epic", hierarchyLevel: 1 } }), item("OPS-3")]);
    const view = await now(h.service);
    expect(keys(view.assigned)).toEqual([key("OPS-1"), key("PAY-2")]);
    expect(view.unclaimed).toEqual([]);
    expect(view.unclaimedFrom).toBe("none");
    expect([view.doing, view.waiting]).toEqual([[], []]);
  });

  it("NXT-01, NXT-02, NXT-10: a chosen project's unclaimed issues show without epics, as the site ranks them, then by age", async () => {
    const h = await started(
      [
        item("OPS-3", { created: jiraTime(-2 * DAY) }),
        item("OPS-4", { created: jiraTime(-9 * DAY) }),
        item("OPS-5", { priority: { id: "1", name: "Highest" }, status: DOING, issuetype: { name: "Bug", hierarchyLevel: 0 } }),
        item("OPS-6", { priority: { id: "5", name: "Lowest" }, issuetype: { name: "Sub-task", hierarchyLevel: -1 } }),
        item("OPS-7", { issuetype: { name: "Epic", hierarchyLevel: 1 } }),
        item("PAY-8"),
      ],
      OPS,
    );
    const view = await now(h.service);
    expect(keys(view.unclaimed)).toEqual(["OPS-5", "OPS-4", "OPS-3", "OPS-6"].map(key));
    expect(view.unclaimed[0]).toMatchObject({
      priority: "Highest",
      priorityColor: "RED",
      work: { kind: "bug" },
      url: `https://${HOST}/browse/OPS-5`,
      projects: [{ title: "Operations", status: "Building", color: "BLUE" }],
    });
    expect(view.unclaimed[3]).toMatchObject({ work: { kind: "task" } });
    expect(view.unclaimed[3].priorityColor).toBeUndefined();
    // The filter has the statuses there are, to do before in progress [NXT-03].
    expect(view.projects.map(({ title, statuses }) => [title, statuses.map(({ name }) => name)])).toEqual([["Operations", ["To Do", "Building"]]]);
  });

  it("NXT-02: without the priorities' order issues still show, oldest first, and that's said", async () => {
    errors();
    const { site, run } = jira([item("OPS-3", { priority: { id: "1", name: "Highest" }, created: jiraTime(-DAY) }), item("OPS-4")]);
    site.failing = { when: "priorities", error: { message: "Down", statusCode: 500 } };
    const h = harness({ refreshMinutes: 600, ...OPS }, { gitHub: false, adapters: [jiraSite(run, () => START)] });
    await h.start();
    const view = await now(h.service);
    expect(keys(view.unclaimed)).toEqual(["OPS-4", "OPS-3"].map(key));
    expect(feedLine(view.feeds.live)?.problems).toEqual(["Couldn't read Jira's priorities."]);
  });

  it("NXT-08, FRESH-01: a chosen project I can't see any more is named, as Jira answers it with nothing", async () => {
    const h = await started([item("OPS-3")], { jira: { nextUp: { projects: ["OPS", "GONE"] } } });
    const view = await now(h.service);
    expect(keys(view.unclaimed)).toEqual([key("OPS-3")]);
    expect(feedLine(view.feeds.live)).toMatchObject({ text: "Partly updated", problems: [expect.stringContaining("GONE")] });
  });

  it("ATT-18: an account that sees no project at all isn't calm", async () => {
    const h = await started([]);
    expect(isClear(await now(h.service))).toBe(true);
    h.site.projects = [];
    expect(isClear(await h.refresh())).toBe(false);
  });

  it("a name that isn't a project's never reaches Jira's query", async () => {
    const h = await started([item("OPS-3")], { jira: { nextUp: { projects: ["OPS", '") OR project = "PAY'] } } });
    expect(h.site.ran.flat().join(" ")).not.toContain("OR project");
    expect(keys((await now(h.service)).unclaimed)).toEqual([key("OPS-3")]);
  });

  it("NXT-05, NXT-07: Claim assigns it to me and Unclaim to nobody, and the list follows", async () => {
    const h = await started([item("OPS-3")], OPS);
    const source = h.service.source(key("OPS-3").replace(/-3$/, ""), "claim");
    const target = { kind: "issue" as const, repo: `${HOST}/OPS`, number: 3, title: "t", url: "u" };
    await source.claim(target);
    let view = await h.refresh();
    expect([keys(view.assigned), keys(view.unclaimed)]).toEqual([[key("OPS-3")], []]);
    await source.unclaim(target);
    view = await h.refresh();
    expect([keys(view.assigned), keys(view.unclaimed)]).toEqual([[], [key("OPS-3")]]);
  });

  it("SAFE-01: whoever took it since keeps it, whether I claim it or give it back", async () => {
    const h = await started([item("OPS-3")], OPS);
    const bob = user("557058:bob", "Bob");
    h.site.items = [item("OPS-3", { assignee: bob })];
    const source = h.service.source(`${HOST}/OPS`, "claim");
    const target = { kind: "issue" as const, repo: `${HOST}/OPS`, number: 3, title: "t", url: "u" };
    for (const change of [source.claim, source.unclaim]) await expect(change(target)).rejects.toThrow("OPS-3 is assigned to Bob now.");
    expect(h.site.items[0].assignee).toBe(bob);
  });

  it("SAFE-01: someone else signed in while a claim is under way makes no change, and one signed in as it was made is said", async () => {
    const target = { kind: "issue" as const, repo: `${HOST}/OPS`, number: 3, title: "t", url: "u" };
    for (const [when, assigned] of [
      ["workitem get", false],
      ["workitem update", true],
    ] as const) {
      const h = await started([item("OPS-3")], OPS);
      h.site.switchesAfter = when;
      await expect(h.service.source(`${HOST}/OPS`, "claim").claim(target)).rejects.toThrow(/Another account/);
      expect(!!h.site.items[0].assignee).toBe(assigned);
    }
  });

  it("NXT-06, FRESH-01: more assigned to me than a page shows too, and past a few pages that's said", async () => {
    const h = await started(Array.from({ length: 7 }, (_, n) => mine(`OPS-${n + 1}`)));
    h.site.pageSize = 3;
    let view = await h.refresh();
    expect([view.assigned.length, feedLine(view.feeds.live)]).toEqual([7, null]);
    h.site.pageSize = 2;
    view = await h.refresh();
    expect(view.assigned.length).toBe(6);
    expect(feedLine(view.feeds.live)?.problems).toEqual([expect.stringMatching(/Only the first/)]);
    expect(isClear(view)).toBe(false);
  });

  it("SAFE-01, PRIV-01: Claim does nothing as another account than the one whose cards show, and nothing else can be changed", async () => {
    const h = await started([item("OPS-3")], OPS);
    h.site.profiles = [{ ...h.site.profiles[0], userId: "557058:other" }];
    const target = { kind: "issue" as const, repo: `${HOST}/OPS`, number: 3, title: "t", url: "u" };
    await expect(h.service.source(`${HOST}/OPS`, "claim").claim(target)).rejects.toThrow(/Another account/);
    expect(h.site.items[0].assignee).toBeNull();
    expect(() => h.service.source(`${HOST}/OPS`, "closeIssue")).toThrow(/can't close/);
    expect(() => h.service.source(`${HOST}/OPS`, "merge")).toThrow(/can't merge/);
  });

  it("ATT-03: a pull request whose branch names one of mine goes under it", async () => {
    const { run } = jira([mine("OPS-87")]);
    const adapter = jiraSite(run, () => START);
    const found = changeModel("acme/shop#101", personAt("me"), { head: "OPS-87-fix-login", checks: "failing" });
    const h = harness({ refreshMinutes: 600 }, { gitHub: { live: { mine: [found] } }, others: [adapter.source(HOST)] });
    await h.start();
    const card = (await now(h.service)).doing.flatMap(({ items }) => items).find((of) => of.key === key("OPS-87"));
    expect(card?.children.map((child) => child.key)).toEqual(["acme/shop#101"]);
  });
});

describe("Jira in History", () => {
  it("HIS-01, HIS-03, HIS-04: what's assigned to me and done shows by when it got there; what won't be done isn't in the week's copy", async () => {
    const h = await started([
      mine("OPS-1", { status: DONE, resolution: { name: "Done" }, issuetype: { name: "Story", hierarchyLevel: 0 } }),
      mine("OPS-2", { status: DONE, resolution: { name: "Won't Do" } }),
      mine("OPS-3", { status: DONE, resolution: { name: "Duplicate" } }),
      mine("OPS-4", { status: DONE, statuscategorychangedate: jiraTime(-300 * DAY) }),
      mine("OPS-5"),
    ]);
    const view = await h.refresh("history");
    const shown = view.history.map(({ key: of, notPlanned, closedAt, work, closedBy }) => ({ of, notPlanned: !!notPlanned, closedAt, kind: work?.kind, closedBy }));
    expect(shown.map(({ of, notPlanned }) => [of, notPlanned]).sort(([x], [y]) => String(x).localeCompare(String(y)))).toEqual([
      [key("OPS-1"), false],
      [key("OPS-2"), true],
      [key("OPS-3"), true],
    ]);
    expect(shown.find(({ of }) => of === key("OPS-1"))).toMatchObject({ closedAt: at(-DAY), kind: "feature", closedBy: undefined });
  });
});

describe("Jira's sign-in", () => {
  const listed = async (h: Awaited<ReturnType<typeof started>>) => (await h.service.setup()).hosts;
  const row = async (h: Awaited<ReturnType<typeof started>>, projects: string[] = []) =>
    hostRows(await listed(h), { orgs: [], repos: [], jira: { orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: projects }, fields: {} } }, new Set())[0];

  it("SRC-07: it's there where twg is signed in, by name, and says what it covers", async () => {
    const h = await started([]);
    expect((await row(h)).text).toBe("Signed in as Kim with twg · issues assigned to you");
    expect((await row(h, ["OPS"])).text).toContain("1 project");
  });

  it("SRC-07: without twg, a sign-in, or Jira on its site, it isn't mentioned", async () => {
    for (const change of [{ missing: true }, { profiles: [] }, { failing: { when: "space query", error: { message: "No access", statusCode: 403 } } }]) {
      const { site, run } = jira([]);
      Object.assign(site, change);
      const h = harness({ refreshMinutes: 600 }, { gitHub: false, adapters: [jiraSite(run, () => START)] });
      await h.start();
      expect([(await h.service.setup()).hosts, h.service.unchecked]).toEqual([[], []]);
    }
  });

  it("SRC-07, FRESH-01: signed out later, its issues stay and that's said, also after a restart", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    h.site.profiles = [];
    const view = await h.refresh();
    expect(keys(view.assigned)).toEqual([key("OPS-1")]);
    expect(view.feeds.live.error).toMatch(/isn't signed in/);
    const again = await started([], {}, JSON.parse(JSON.stringify(h.saved.at(-1))));
    again.site.profiles = [];
    expect((await listed(again)).map(({ host, status }) => [host, status?.login])).toEqual([[HOST, null]]);
  });

  it("PRIV-01: another account by the refresh's end fails it, and its own refresh shows only its issues", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    const { profiles } = h.site;
    let asked = 0;
    Object.defineProperty(h.site, "profiles", { get: () => [{ ...profiles[0], userId: asked++ ? "557058:other" : ME }] });
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(/Another account/);
    expect(keys(view.assigned)).toEqual([key("OPS-1")]);
  });

  it("PRIV-01: issues answered as assigned to another account fail the refresh, and mine stay", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    h.site.items = [item("OPS-2", { assignee: user("557058:other", "Lee") })];
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(/Another account/);
    expect(keys(view.assigned)).toEqual([key("OPS-1")]);
  });

  it("FRESH-01: an answer from another site fails the refresh", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    h.site.answeredBy = "other.atlassian.net";
    expect((await h.refresh()).feeds.live.error).not.toBeNull();
  });

  it("PRIV-01: no email address is shown, saved or logged", async () => {
    const log = errors();
    const h = await started([mine("OPS-1"), item("OPS-2")], OPS);
    h.site.failing = { when: "workitem query", error: { message: `Failed for ${EMAIL}`, statusCode: 500 } };
    const view: AttentionView = await h.refresh();
    expect(view.feeds.live.error).not.toBeNull();
    expect(JSON.stringify([view, h.saved, await listed(h), log.mock.calls.map(String)])).not.toContain(EMAIL);
  });

  it("ISS-01: a new issue isn't offered there", async () => {
    const h = await started([mine("OPS-1"), item("OPS-2")], OPS);
    expect((await now(h.service)).newIssue.repos).toEqual([]);
  });

  it("SRC-02: a project is checked as it's added, by its key or address, and a typo is named", async () => {
    const h = await started([]);
    const check = (input: string) => h.service.sourceAt(HOST).checkCoverage!("repo", input);
    expect(await check("ops")).toEqual({ name: "OPS", error: null });
    expect(await check(`https://${HOST}/jira/software/projects/PAY/boards/1`)).toEqual({ name: "PAY", error: null });
    expect((await check("OPPS")).error).toMatch(/OPPS wasn't found/);
    expect((await check("not a key")).error).toMatch(/key/);
  });
});

describe("a session and sheet on a Jira issue", () => {
  const text = (value: string, ...marks: string[]): Adf => ({ type: "text", text: value, marks: marks.map((type) => ({ type })) });
  const paragraph = (...content: Adf[]): Adf => ({ type: "paragraph", content });
  const description: Adf = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
      { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("Open "), text("login", "strong"))] }] },
      { type: "codeBlock", attrs: { language: "sh" }, content: [text("npm start")] },
      paragraph({ type: "mention", attrs: { text: "@Kim" } }, text(" knows more: "), { type: "text", text: "log", marks: [{ type: "link", attrs: { href: "https://x.example/log" } }] }),
    ],
  };
  const comments = Array.from({ length: 7 }, (_, n) => ({ author: user("557058:bob", "Bob"), body: { type: "doc", content: [paragraph(text(`Comment ${n}`))] }, created: jiraTime(n * MINUTE) }));
  const target = { kind: "issue" as const, repo: `${HOST}/OPS`, number: 3, title: "Login times out", url: `https://${HOST}/browse/OPS-3` };
  const hosts = { [HOST]: { provider: "jira" as const, supports: [] } };
  async function on() {
    const h = await started([item("OPS-3")], OPS);
    h.site.talk["OPS-3"] = { description, comments };
    return { h, source: h.service.source(target.repo) };
  }

  it("ATT-06: the sheet has its description", async () => {
    const { source } = await on();
    const details = await source.itemDetails(target, undefined, false);
    expect(details.description).toBe("## Steps\n\n- Open **login**\n\n```sh\nnpm start\n```\n\n@Kim knows more: [log](https://x.example/log)");
  });

  describe("its description, as the sheet shows it", () => {
    const node = (type: string, content: Adf[] = [], attrs: Record<string, unknown> = {}): Adf => ({ type, content, attrs });
    const said = (value: string, ...marks: NonNullable<Adf["marks"]>): Adf => ({ type: "text", text: value, marks });
    const p = (...content: Adf[]) => node("paragraph", content);
    const listed = (...content: Adf[]) => node("listItem", content);
    const doc = (...content: Adf[]) => node("doc", content);
    // The sheet's description of OPS-3 once Jira has `description` for it.
    async function sheet(description: Adf | string | null) {
      const { h, source } = await on();
      h.site.talk["OPS-3"] = { description };
      return (await source.itemDetails(target, undefined, false)).description;
    }

    it.each<[string, Adf, string]>([
      ["marks", doc(p(said("a "), said("b", { type: "strong" }), said(" "), said("c", { type: "em" }), said(" "), said("d*", { type: "code" }, { type: "strong" }))), "a **b** *c* `d*`"],
      [
        "a link, once where it's its own text",
        doc(p(said("log", { type: "link", attrs: { href: "https://x.example" } }), said(" "), said("https://y.example", { type: "link", attrs: { href: "https://y.example" } }))),
        "[log](https://x.example) <https://y.example>",
      ],
      ["paragraphs and a line break", doc(p(said("a"), node("hardBreak"), said("b")), p(), p(said("c"))), "a\nb\n\nc"],
      [
        "nested lists, and one that starts elsewhere",
        doc(node("bulletList", [listed(p(said("a")), node("orderedList", [listed(p(said("b"))), listed(p(said("c")))], { order: 3 }))])),
        "- a\n  3. b\n  4. c",
      ],
      ["tasks", doc(node("taskList", [node("taskItem", [said("done")], { state: "DONE" }), node("taskItem", [said("to do")], { state: "TODO" })])), "- [x] done\n- [ ] to do"],
      ["code as it is", doc(node("codeBlock", [said("a\n  b")], { language: "sh" })), "```sh\na\n  b\n```"],
      ["a panel and a quote", doc(node("panel", [p(said("a")), p(said("b"))]), node("blockquote", [p(said("c"))])), "> a\n> \n> b\n\n> c"],
      [
        "a table",
        doc(
          node("table", [
            node("tableRow", [node("tableHeader", [p(said("h"))]), node("tableHeader", [p(said("i|j"))])]),
            node("tableRow", [node("tableCell", [p(said("1")), p(said("2"))]), node("tableCell")]),
          ]),
        ),
        "| h | i\\|j |\n| --- | --- |\n| 1 2 |  |",
      ],
      [
        "who, when and how it's going",
        doc(p(node("mention", [], { text: "@Kim" }), said(" "), node("date", [], { timestamp: "1796083200000" }), said(" "), node("status", [], { text: "BLOCKED" }))),
        "@Kim 2026-12-01 BLOCKED",
      ],
      ["what's attached", doc(node("mediaSingle", [node("media", [], { alt: "login.png" })]), node("mediaGroup", [node("media")])), "(attachment: login.png)\n\n(attachment)"],
      [
        "what's folded away, and anything it doesn't know",
        doc(node("expand", [p(said("a"))], { title: "More" }), node("layoutSection", [node("layoutColumn", [p(said("b"))])]), node("madeUpLater", [p(said("c"))])),
        "**More**\n\na\n\nb\n\nc",
      ],
    ])("ATT-06: shows %s", async (_what, description, shown) => {
      expect(await sheet(description)).toBe(shown);
    });

    it.each<[string, Adf, string]>([
      ["stars, brackets and tags", doc(p(said("*a* [b](https://wrong.example) <c> `d`"))), "\\*a\\* \\[b\\](<https://wrong.example>) \\<c> \\`d\\`"],
      ["a name as it's spelled, and underscores around a word", doc(p(said("max_retry_count _a_"))), "max_retry_count \\_a\\_"],
      ["what starts a line", doc(p(said("# a")), p(said("- b")), p(said("1. c"), node("hardBreak"), said("> d")), p(said("-5 and #7"))), "\\# a\n\n\\- b\n\n1\\. c\n\\> d\n\n-5 and #7"],
      ["backticks in code", doc(p(said("a`b", { type: "code" })), node("codeBlock", [said("```\n*x*\n```")])), "``a`b``\n\n````\n```\n*x*\n```\n````"],
      [
        "a link with parentheses, and one that isn't to the web",
        doc(p(said("a", { type: "link", attrs: { href: "https://x.example/a_(b)" } }), said(" "), said("c", { type: "link", attrs: { href: "javascript:alert(1)" } }))),
        "[a](https://x.example/a_%28b%29) c",
      ],
      [
        "a card's address, and one that isn't to the web",
        doc(p(node("inlineCard", [], { url: "https://x.example/a" })), node("blockCard", [], { url: "mailto:[open](file:///tmp/report.txt)" }), node("embedCard", [], { url: "file:///[a](b)" })),
        "<https://x.example/a>\n\n<mailto:%5Bopen%5D%28file:///tmp/report.txt%29>\n\nfile\\:///\\[a\\](b)",
      ],
      [
        "an emoji's name, and an address to neither the web nor mail",
        doc(p(node("emoji", [], { shortName: "[a](b)" }), said(" ftp://x.example ftp"), said("://y.example ftp:", { type: "strong" }), said("//z.example"))),
        "\\[a\\](b) ftp\\://x.example ftp**\\://y.example ftp:**//z.example",
      ],
      [
        "rules, underlined titles, entities and tables",
        doc(p(said("---")), p(said("Title"), node("hardBreak"), said("===")), p(said("&copy; R&D A & B https://x.example/?a=1&b=2_c")), p(said(">a | b"))),
        "\\---\n\nTitle\n\\===\n\n\\&copy; R&D A & B <https://x.example/?a=1&b=2_c>\n\n\\>a \\| b",
      ],
      ["a link shown by its own address", doc(p(said("https://x.example/[a](b)", { type: "link", attrs: { href: "https://x.example/[a](b)" } }))), "<https://x.example/%5Ba%5D%28b%29>"],
    ])("ATT-06: what was typed stays that: %s", async (_what, description, shown) => {
      expect(await sheet(description)).toBe(shown);
    });

    it("ATT-06: a long one ends between blocks, so nothing is cut into something else, and says there's more", async () => {
      const long = `https://x.example/[open](file:///tmp/a)/${"a".repeat(2_100)}`;
      const of = (...paragraphs: string[]) => doc(...paragraphs.map((one) => p(said(one))));
      expect(await sheet(of("One", "two *three*", long))).toBe("One\n\ntwo \\*three\\*\n\n…");
      for (const cut of [await sheet(of(long)), await sheet(long)]) expect(cut).toMatch(/^https\\:\/\/x\.example\/\\\[open\\\]\(file\\:\/\/.*a…$/);
      expect(await sheet(doc(node("bulletList", [listed(p(said("first"))), listed(p(said("x".repeat(2_100))))])))).toMatch(/^first x+…$/);
    });

    it("ATT-06: has none where there's nothing, and text from before the format as it was typed", async () => {
      expect([await sheet(null), await sheet(doc()), await sheet(" plain [a](b) ")]).toEqual([undefined, undefined, "plain \\[a\\](b)"]);
    });
  });

  it("SES-04, SES-09: the prompt names it by its key with its description and last comments, and says to leave Jira alone", async () => {
    const { source } = await on();
    const prompt = renderPrompt("start", target, contextText(await source.sessionContext("start", target)), AttentionConfig.parse({}), hosts);
    for (const said of ["OPS-3", "Open **login**", "Bob: Comment 6", "Comment 2", "Don't change it there"]) expect(prompt).toContain(said);
    expect(prompt).not.toContain("Comment 1");
    expect(prompt).not.toContain(EMAIL);
    expect(sessionTitle("start", target, hosts)).toBe("OPS-3: Login times out");
  });

  it("SES-04: one that can't be read says so rather than that it's empty", async () => {
    const { h, source } = await on();
    h.site.failing = { when: "workitem get", error: { message: "Down", statusCode: 500 } };
    const prompt = contextText(await source.sessionContext("start", target));
    expect(prompt).toMatch(/couldn't be read/);
    expect(prompt).not.toContain("(empty)");
  });
});
