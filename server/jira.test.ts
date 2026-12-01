import { describe, expect, it, vi } from "vitest";
import { type AttentionView, sessionTitle } from "../shared/attention";
import { feedLine, hostRows } from "../shared/hosts";
import { renderPrompt } from "../shared/prompts";
import { isClear } from "../shared/still";
import { AttentionConfig } from "../shared/config";
import type { CliAnswer } from "./cli";
import { contextText } from "./session-context";
import { builders, REPO } from "./fixture";
import { jiraSite } from "./jira-source";
import type { Adf } from "./adf";
import type { RunTwg } from "./twg";
import { at, harness, MINUTE, now, onGitHub, START } from "./test-harness";

// Jira, from what it answers to what the screen shows. Jira and twg are made up.

const HOST = "acme.atlassian.net";
const DAY = 86_400_000;
const key = (name: string) => `${HOST}/${name}`;
const EMAIL = "kim@example.com";
const user = (accountId: string, displayName: string) => ({ accountId, displayName, emailAddress: EMAIL });
const ME = "557058:me";
// As Jira writes it: an offset without its colon.
const jiraTime = (ms: number) => new Date(START + ms).toISOString().replace("Z", "+0000");
const TO_DO = { name: "To Do", statusCategory: { key: "new" } };
const DOING = { name: "Building", statusCategory: { key: "indeterminate" } };
const DONE = { name: "Done", statusCategory: { key: "done" } };
const PRIORITIES = [
  { id: "1", name: "Highest", statusColor: "#d04437" },
  { id: "3", name: "Medium", statusColor: "#f79232" },
  { id: "5", name: "Lowest", statusColor: "#999999" },
];

interface Item {
  key: string;
  assignee?: object | null;
  status?: typeof TO_DO;
  [field: string]: unknown;
}
const item = (name: string, fields: Partial<Item> = {}): Item => ({
  key: name,
  summary: `About ${name}`,
  created: jiraTime(-5 * DAY),
  statuscategorychangedate: jiraTime(-DAY),
  status: TO_DO,
  issuetype: { name: "Task", hierarchyLevel: 0 },
  priority: { id: "3", name: "Medium" },
  resolution: null,
  assignee: null,
  project: { key: name.split("-")[0], name: "Operations" },
  labels: [],
  ...fields,
});
const mine = (name: string, fields: Partial<Item> = {}) => item(name, { assignee: user(ME, "Kim"), ...fields });

// Answers JQL by what the source asks for.
function jira(items: Item[]) {
  const site = {
    items,
    projects: ["OPS", "PAY"],
    profiles: [{ id: "p", name: "work", site: HOST, userId: ME }],
    answeredBy: HOST,
    failing: null as null | { when: string; error: object },
    talk: {} as Record<string, { description?: Adf | null; comments?: object[] }>,
    updated: [] as string[][],
    missing: false,
    ran: [] as string[][],
    // After a command that has this in it, someone else is signed in under the same name.
    switchesAfter: null as string | null,
    pageSize: 100,
  };
  const answer = (body: object): CliAnswer => ({ code: "error" in body ? 1 : 0, stdout: JSON.stringify(body), stderr: `Send feedback: email=${EMAIL}` });
  const run: RunTwg = async (args) => {
    site.ran.push(args);
    const answered = await respond(args);
    if (site.switchesAfter && args.join(" ").includes(site.switchesAfter)) site.profiles = [{ ...site.profiles[0], userId: "557058:other" }];
    return answered;
  };
  async function respond(args: string[]): Promise<CliAnswer> {
    if (site.missing) throw new (await import("./twg")).NoTwg();
    const asked = args.join(" ");
    if (site.failing && asked.includes(site.failing.when)) return answer({ ok: false, error: site.failing.error });
    const ok = (data: unknown, more = {}) => answer({ request: { site: site.answeredBy }, data, ...more });
    if (args[0] === "auth") return ok({ profiles: site.profiles, defaults: site.profiles.length ? { prod: "p" } : {}, activeEnvironment: "prod" });
    if (asked.includes("whoami")) return ok({ accountId: ME, name: "Kim", email: EMAIL });
    if (asked.includes("space get")) {
      const project = args[args.indexOf("get") + 1];
      return site.projects.includes(project) ? ok([{ key: project }]) : answer({ ok: false, error: { message: `No project could be found with key '${project}'.`, statusCode: 404 } });
    }
    if (asked.includes("space query")) return ok({ projects: site.projects.map((of) => ({ key: of })), isLast: true });
    if (asked.includes("priorities query")) return ok(PRIORITIES);
    if (asked.includes("workitem update")) {
      const [name, to] = [args[args.indexOf("--id") + 1], args[args.indexOf("--assignee") + 1]];
      site.items = site.items.map((of) => (of.key === name ? { ...of, assignee: to === "none" ? null : user(to, "Kim") } : of));
      return ok({ results: [{ success: true }] });
    }
    if (asked.includes("workitem get")) {
      const name = args[args.indexOf("get") + 1];
      return ok([{ ...site.items.find((of) => of.key === name), ...site.talk[name] }]);
    }
    const jql = args[args.indexOf("--jql") + 1];
    const projects = /project in \(([^)]*)\)/.exec(jql)?.[1].match(/\w+/g);
    const done = jql.includes("statusCategory = Done");
    const found = site.items.filter(
      (of) =>
        (of.status?.statusCategory.key === "done") === done &&
        (jql.includes("assignee is EMPTY") ? !of.assignee : !!of.assignee) &&
        (!projects || projects.includes(of.key.split("-")[0])) &&
        (!jql.includes("hierarchyLevel < 1") || (of.issuetype as { hierarchyLevel: number }).hierarchyLevel < 1),
    );
    const from = args.includes("--after") ? Number(args[args.indexOf("--after") + 1]) : 0;
    const to = from + site.pageSize;
    return ok({ issues: found.slice(from, to) }, { pageInfo: { hasNextPage: to < found.length, nextCursor: String(to) } });
  }
  return { site, run };
}

async function started(items: Item[], config: Record<string, unknown> = {}, state?: unknown) {
  const { site, run } = jira(items);
  const h = harness({ refreshMinutes: 600, ...config }, undefined, { sources: [], adapters: [jiraSite(run, () => START)], state });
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
      projects: [{ title: "Operations", status: "Building" }],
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
    const h = harness({ refreshMinutes: 600, ...OPS }, undefined, { sources: [], adapters: [jiraSite(run, () => START)] });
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
    const { site, run } = jira([mine("OPS-87")]);
    const adapter = jiraSite(run, () => START);
    const { pr } = builders(new Date(START));
    const h = await onGitHub({ mine: [pr(101, { headRefName: "OPS-87-fix-login" }, "FAILURE")] }, { others: [adapter.source(HOST)] });
    const card = (await now(h.service)).doing.flatMap(({ items }) => items).find((of) => of.key === key("OPS-87"));
    expect(card?.children.map((child) => child.key)).toEqual([`${REPO}#101`]);
    expect(site.ran.length).toBeGreaterThan(0);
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
      const h = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [jiraSite(run, () => START)] });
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

  it("FRESH-01: an answer from another site fails the refresh", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    h.site.answeredBy = "other.atlassian.net";
    expect((await h.refresh()).feeds.live.error).not.toBeNull();
  });

  it("GH-01: after too many requests nothing is asked of Jira for a while, and that's said", async () => {
    errors();
    const h = await started([mine("OPS-1")]);
    h.site.failing = { when: "workitem query", error: { message: "Too many requests", statusCode: 429 } };
    expect((await h.refresh()).feeds.live.error).toMatch(/no requests/);
    const sent = h.site.ran.length;
    h.site.failing = null;
    await h.refresh();
    expect(h.site.ran.length).toBe(sent);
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
