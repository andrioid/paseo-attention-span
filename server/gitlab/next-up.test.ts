import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feedLine, waitHint } from "../../shared/hosts";
import { isClear, nextUpClear } from "../../shared/still";
import type { AttentionView } from "../../shared/attention";
import { nextUpSources } from "../../shared/config";
import { nextUpFilter } from "../../shared/next-up-filter";
import { gitLabHost } from "./source";
import type { CliAnswer } from "../cli";
import type { RunGlab } from "./glab";
import { at, doing, finished, harness, MINUTE, now, START } from "../test-harness";

// GitLab's issues to pick up and what it covers, from what GitLab answers to what the screen shows. GitLab and glab are made up.

const DAY = 86_400_000;
const nodes = <T>(...found: T[]) => ({ nodes: found });
const who = (username: string) => ({ username, avatarUrl: null, bot: false });
const url = (path: string, iid: number, kind = "issues") => `https://gitlab.com/${path}/-/${kind}/${iid}`;
const issue = (path: string, iid: number, labels: string[] = [], fields: object = {}) => ({
  id: `gid://gitlab/Issue/${iid}`,
  iid: String(iid),
  title: `Issue ${iid}`,
  webUrl: url(path, iid),
  createdAt: at(-iid * DAY),
  reference: `${path}#${iid}`,
  type: "ISSUE",
  labels: nodes(...labels.map((title) => ({ title }))),
  ...fields,
});
const brief = (path: string, iid: number, fields: object = {}) => ({
  id: `gid://gitlab/MergeRequest/${path}/${iid}`,
  iid: String(iid),
  title: `Change ${iid}`,
  webUrl: url(path, iid, "merge_requests"),
  project: { fullPath: path, repository: { rootRef: "main" } },
  assignees: nodes(),
  labels: nodes(),
  author: who("me"),
  mergeUser: who("me"),
  ...fields,
});
const mr = (path: string, iid: number, fields: object = {}) =>
  brief(path, iid, {
    state: "opened",
    createdAt: at(-5 * DAY),
    updatedAt: at(-MINUTE),
    description: "",
    notes: nodes(),
    diffHeadSha: "a",
    commits: nodes(),
    sourceBranch: `b${iid}`,
    targetBranch: "main",
    headPipeline: { status: "FAILED" },
    approvedBy: nodes(),
    reviewers: nodes(),
    detailedMergeStatus: "MERGEABLE",
    userPermissions: { canMerge: true },
    ...fields,
  });
const mentioned = (path: string, iid: number) => ({
  createdAt: at(-MINUTE),
  target: {
    __typename: "Issue",
    ...issue(path, iid),
    state: "opened",
    updatedAt: at(-MINUTE),
    author: who("bob"),
    description: "",
    descriptionHtml: "",
    notes: nodes({
      id: `n${iid}`,
      createdAt: at(-MINUTE),
      system: false,
      body: "@me?",
      bodyHtml: '<a class="gfm gfm-project_member" data-user="7" data-original="@me">@me</a>?',
      author: who("bob"),
      discussion: null,
      awardEmoji: nodes(),
    }),
  },
});

// What GitLab has, and each request's query. `places` answers for a group, a project or my namespace by its path.
function gitLab() {
  const site = {
    mine: [] as object[],
    reviews: [] as object[],
    todos: [] as object[],
    assigned: [] as object[],
    merged: [] as object[],
    closed: [] as object[],
    over: [] as object[],
    places: {} as Record<string, object | null>,
    closers: {} as Record<string, object[]>,
    broken: null as string | null,
    slow: (_query: string): boolean => false,
    limited: "",
    now: START,
    all: 0,
    lacks: [] as string[],
    says: (): CliAnswer | null => null,
    me: "me",
    queries: [] as string[],
  };
  const run: RunGlab = async (args, { input }) => {
    const answer = (body: unknown, code = 0) => ({ code, stdout: JSON.stringify(body), stderr: "" });
    if (args[0] === "config") return { code: 0, stdout: "gitlab.com\n", stderr: "" };
    if (args[0] === "auth") return answer({ hosts: [{ host: "gitlab.com", state: "success", user: "me" }] });
    site.all += 1;
    const says = site.says();
    if (says) return says;
    if (site.limited) return { code: 1, stdout: "Retry later", stderr: site.limited };
    if (!input) return answer({ message: "404 Not Found" }, 1);
    const { query } = JSON.parse(input) as { query: string };
    site.queries.push(query);
    const lacks = site.lacks.map((field) => field.split(".")).filter(([, field]) => query.includes(field === "type" ? "reference(full: true) type" : field));
    if (lacks.length) return answer({ errors: lacks.map(([type, field]) => ({ message: `Field '${field}' doesn't exist on type '${type}'` })) }, 1);
    const currentUser = { username: site.me, webUrl: `https://gitlab.com/${site.me}` };
    if (/\ba0: /.test(query)) {
      if (site.slow(query)) return answer({ errors: [{ message: "Request timed out. Please try a less complex query or a smaller set of records." }] }, 1);
      const errors: object[] = [];
      const found = [...query.matchAll(/(a\d+): (\w+)(?:\(fullPath: "([^"]+)"\))? (.*)/g)].map(([, alias, kind, path = "", asked]) => {
        if (asked.includes("workItems")) return [alias, { fullPath: path, workItems: nodes(...(site.closers[path] ?? [])) }];
        if (site.broken === path) errors.push({ message: "Timeout on validation of query", path: [alias] });
        // Only asked as open and nobody's are they those.
        const ok = /state: opened, assigneeWildcardId: NONE/.test(asked) && (kind !== "group" || asked.includes("includeSubgroups: true"));
        return [alias, ok ? (site.places[path] ?? null) : null];
      });
      return answer({ data: { currentUser, ...Object.fromEntries(found) }, ...(errors.length ? { errors } : {}) });
    }
    const list = query.includes("mrs:")
      ? { mrs: query.includes("authored") ? nodes(...site.merged) : nodes() }
      : query.includes("mergeRequests(approvedBy")
        ? nodes()
        : query.includes("issues(")
          ? nodes(...(query.includes("closedAt moved") ? site.closed : site.assigned))
          : query.includes("todos(")
            ? { todos: nodes(...site.todos) }
            : query.includes("state: merged")
              ? { merged: nodes(), closed: nodes(...site.over) }
              : query.includes("reviewRequested")
                ? { reviews: nodes(...site.reviews) }
                : { mine: nodes(...site.mine) };
    return answer({ data: { currentUser, list } });
  };
  return Object.assign(site, { run });
}
type Site = ReturnType<typeof gitLab>;

async function shown(site: Site, gitlab?: object, { projects = [] as string[], config = {}, state = {} } = {}) {
  const h = harness(
    { refreshMinutes: 600, hostsOff: ["github.com"], ...config, ...(gitlab ? { gitlab } : {}) },
    {
      adapters: [gitLabHost(site.run, () => site.now)],
      state: { projectRepos: projects, ...state },
    },
  );
  await h.start();
  const refresh = async (ms = MINUTE) => (h.jump(ms), (site.now += ms), h.service.get("live"));
  return { ...h, refresh, view: await now(h.service) };
}
const unclaimed = ({ unclaimed: issues }: AttentionView) => issues.map(({ key }) => key.replace("gitlab.com/", ""));
const from = (issues: ReturnType<typeof issue>[]) => ({ archived: false, issues: nodes(...issues) });

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("what GitLab covers", () => {
  const everywhere = () =>
    Object.assign(gitLab(), {
      mine: [mr("acme/platform/billing", 1), mr("ops/infra", 2), mr("acmeish/app", 3)],
      reviews: ["acme/shop", "ops/infra"].map((path, n) => mr(path, 11 + n, { author: who("bob"), reviewers: nodes({ ...who("me"), mergeRequestInteraction: { reviewState: "UNREVIEWED" } }) })),
      todos: [mentioned("acme/shop", 21), mentioned("ops/infra", 22)],
      assigned: [issue("acme/shop", 31), issue("ops/infra", 32)],
      merged: [brief("acme/shop", 41, { mergedAt: at(-MINUTE) }), brief("ops/infra", 42, { mergedAt: at(-MINUTE) })],
      closed: [issue("acme/shop", 51, [], { closedAt: at(-MINUTE) }), issue("ops/infra", 52, [], { closedAt: at(-MINUTE) })],
    });
  const everything = (view: AttentionView) => [...doing(view), ...view.assigned.map(({ key }) => key), ...finished(view)].map((key) => Number(/\d+$/.exec(key)![0])).sort((a, b) => a - b);

  it("SRC-01: a group covers its subgroups and nothing beside it, a project itself, and nothing chosen covers everything", async () => {
    expect(everything((await shown(everywhere())).view)).toEqual([1, 2, 3, 11, 12, 21, 22, 31, 32, 41, 42, 51, 52]);
    expect(everything((await shown(everywhere(), { groups: ["Acme"] })).view)).toEqual([1, 11, 21, 31, 41, 51]);
    expect(everything((await shown(everywhere(), { projects: ["OPS/infra"] })).view)).toEqual([2, 12, 22, 32, 42, 52]);
    expect(everything((await shown(everywhere(), { groups: ["acme/platform"], projects: ["ops/infra"] })).view)).toEqual([1, 2, 12, 22, 32, 42, 52]);
  });

  it("SRC-01: what's chosen for GitHub covers nothing of GitLab", async () => {
    expect(everything((await shown(everywhere(), undefined, { config: { orgs: ["acme"], repos: ["acme/shop"] } })).view)).toContain(2);
  });
});

describe("where unclaimed issues on GitLab come from", () => {
  const site = () =>
    Object.assign(gitLab(), {
      places: {
        acme: from([issue("acme/platform/billing", 1), issue("acme/shop", 2)]),
        "acme/shop": from([issue("acme/shop", 2)]),
        "ops/infra": from([issue("ops/infra", 3)]),
        "": { namespace: { projects: nodes(from([issue("me/tool", 4)]), { ...from([issue("me/old", 5)]), archived: true }) } },
      },
    });

  it("NXT-08: with nothing chosen, my Paseo projects on that host, and with none, nowhere", async () => {
    const { view } = await shown(site(), undefined, { projects: ["acme/shop", "gitlab.com/ops/infra", "git.example.com/acme/shop"] });
    expect(unclaimed(view)).toEqual(["ops/infra#3"]);
    const nowhere = site();
    expect((await shown(nowhere)).view).toMatchObject({ unclaimed: [], unclaimedFrom: "none" });
    expect(nowhere.queries.join()).not.toContain("NONE");
  });

  it("NXT-08, NXT-04: what's covered before my projects, and the sources chosen before that", async () => {
    const projects = ["gitlab.com/ops/infra"];
    expect(unclaimed((await shown(site(), { groups: ["acme"] }, { projects })).view).sort()).toEqual(["acme/platform/billing#1", "acme/shop#2"]);
    expect(unclaimed((await shown(site(), { groups: ["acme"], nextUp: { projects: ["ops/infra"] } })).view)).toEqual(["ops/infra#3"]);
    // Archived projects of mine aren't looked in.
    expect(unclaimed((await shown(site(), { nextUp: { mine: true } })).view)).toEqual(["me/tool#4"]);
  });

  it("NXT-09: the filter has each source, told from GitHub's, and an issue found by two shows under either", async () => {
    const { view } = await shown(site(), { nextUp: { groups: ["acme"], projects: ["acme/shop", "gone/project"] } }, { config: { nextUp: { orgs: ["acme"] } } });
    expect(unclaimed(view).sort()).toEqual(["acme/platform/billing#1", "acme/shop#2"]);
    const sources = nextUpSources(view.config, view.hosts);
    expect(sources.map(({ label }) => label)).toEqual(["acme", "acme · gitlab.com", "acme/shop · gitlab.com", "gone/project · gitlab.com"]);
    const picked = (...labels: string[]) => {
      const ids = sources.filter(({ label }) => labels.includes(label)).map(({ id }) => id);
      return nextUpFilter({ unclaimed: view.unclaimed, selected: [], sources, selectedSources: ids, projects: [], selectedProjects: [] })
        .shown.map(({ number }) => number)
        .sort((a, b) => a - b);
    };
    expect([picked("acme"), picked("acme · gitlab.com"), picked("acme/shop · gitlab.com")]).toEqual([[], [1, 2], [2]]);
  });

  const chosen = { nextUp: { groups: ["acme"], projects: ["ops/infra"] } };
  const said = (view: AttentionView) => feedLine(view.feeds.live)?.problems.join() ?? "";

  it("NXT-01, FRESH-01: a source that can't be read or takes too long is named and costs only itself, and what was there stays", async () => {
    for (const fail of [(of: Site) => void (of.broken = "acme"), (of: Site) => void (of.slow = (query) => /"acme"/.test(query) && query.includes("NONE"))]) {
      const of = site();
      fail(of);
      const first = (await shown(of, chosen)).view;
      expect([unclaimed(first), first.feeds.live.error]).toEqual([["ops/infra#3"], null]);
      expect(said(first)).toMatch(/\bacme\b/);
      expect(said(first)).not.toContain("ops/infra");
      // Unclaimed issues never need me.
      expect(isClear({ ...first, doing: [] })).toBe(true);
      expect(nextUpClear({ ...first, unclaimed: [], assigned: [] })).toBe("clear");
      const well = site();
      const h = await shown(well, chosen);
      fail(well);
      const view = await h.refresh();
      expect(unclaimed(view).sort()).toEqual(["acme/platform/billing#1", "acme/shop#2", "ops/infra#3"]);
      expect(said(view)).toMatch(/\bacme\b/);
    }
  });

  it("NXT-01, NXT-05: one kept of a source that can't be read, which I've claimed since, is listed once, as mine", async () => {
    const of = site();
    const h = await shown(of, chosen);
    Object.assign(of, { broken: "acme", assigned: [issue("acme/shop", 2)] });
    const view = await h.refresh();
    expect([view.assigned.map(({ number }) => number), unclaimed(view).sort()]).toEqual([[2], ["acme/platform/billing#1", "ops/infra#3"]]);
  });

  const many = (count: number) => {
    const paths = Array.from({ length: count }, (_, n) => `acme/p${n}`);
    return { paths, site: Object.assign(gitLab(), { places: Object.fromEntries(paths.map((path, n) => [path, from([issue(path, n + 1)])])) }) };
  };

  it("GH-01: sources sharing a request that takes too long are asked for fewer each, once", async () => {
    const { paths, site: of } = many(8);
    of.slow = (query) => query.includes("NONE") && query.includes("acme/p0") && /first: 50/.test(query);
    const { view } = await shown(of, { nextUp: { projects: paths } });
    expect([view.unclaimed.length, said(view)]).toEqual([8, ""]);
    of.slow = (query) => query.includes("NONE") && query.includes("acme/p0");
    of.queries.length = 0;
    const again = (await shown(of, { nextUp: { projects: paths } })).view;
    expect(said(again)).toContain("acme/p0");
    expect(of.queries.filter((query) => query.includes("acme/p0") && query.includes("NONE")).length).toBeLessThanOrEqual(2);
  });

  it("GH-01: however many there are, or take too long, a refresh is no more than 15 requests, and what isn't looked in is said", async () => {
    for (const slow of [false, true]) {
      const { paths, site: of } = many(40);
      of.slow = (query) => slow && query.includes("NONE");
      of.assigned = [issue("acme/shop", 1)];
      const h = await shown(of, { nextUp: { projects: paths } });
      of.all = 0;
      const view = await h.refresh();
      expect(of.all).toBeLessThanOrEqual(15);
      expect(said(view)).not.toBe("");
      if (!slow) expect(view.unclaimed.length).toBeGreaterThan(30);
    }
  });

  it.each([0, 12, 36])("GH-01: that's so on an older GitLab too, with much to look up besides %i places", async (places) => {
    const { paths, site: of } = many(places);
    const lacks = ["Issue.type", "MergeRequest.mergeTrainsCount", "MergeRequest.awardEmoji", "Note.awardEmoji", "WorkItem.closedBy"];
    const over = Array.from({ length: 20 }, (_, n) => brief("acme/shop", 200 + n, { closedAt: at(-MINUTE), state: "closed" }));
    Object.assign(of, { lacks, over, mine: [1, 2, 3].map((n) => mr(`acme/a${n}`, n, { description: `Closes acme/b${n}#${n}` })) });
    const { run } = of;
    let live = 0; // without History's
    of.run = (args, options) => (args[0] === "api" && !/mrs:|closedAt moved|approvedBy: \$/.test(options.input ?? "") && (live += 1), run(args, options));
    const h = await shown(of, { nextUp: { projects: paths } }, { state: { hosts: { "gitlab.com": { provider: "gitlab", account: "me" } } } });
    expect(live).toBeLessThanOrEqual(15);
    expect(h.view.feeds.live.error).toBeNull();
  });

  it("GH-01: an older GitLab's first refresh is no more than 15 requests too, with every list, and the next has everything", async () => {
    const { paths, site: of } = many(36);
    Object.assign(of, { lacks: ["Issue.type", "MergeRequest.mergeTrainsCount", "MergeRequest.awardEmoji", "Note.awardEmoji"], mine: [mr("acme/shop", 100)] });
    const { run } = of;
    let live = 0; // without History's
    of.run = (args, options) => (args[0] === "api" && !/mrs:|closedAt moved|approvedBy: \$/.test(options.input ?? "") && (live += 1), run(args, options));
    const h = await shown(of, { nextUp: { projects: paths } }, { state: { hosts: { "gitlab.com": { provider: "gitlab", account: "me" } } } });
    expect(live).toBeLessThanOrEqual(15);
    expect([h.view.feeds.live.error, doing(h.view).length]).toEqual([null, 1]);
    const view = await h.refresh();
    expect([view.feeds.live.error, said(view), view.unclaimed.length, doing(view).length]).toEqual([null, "", 36, 1]);
  });
});

it("PRIV-01, SAFE-01: signed in as someone else while it was stopped, a Claim on what's kept from before sends nothing, and their lists take its place", async () => {
  const of = Object.assign(gitLab(), { mine: [mr("acme/shop", 1)], places: { "acme/shop": from([issue("acme/shop", 2)]) } });
  const places = { nextUp: { projects: ["acme/shop"] } };
  const { saved } = await shown(of, places);
  Object.assign(of, { me: "other", mine: [mr("acme/shop", 3)] });
  const h = await shown(of, places, { state: JSON.parse(JSON.stringify(saved.at(-1))) });
  expect(unclaimed(h.view)).toEqual(["acme/shop#2"]);
  const target = { kind: "issue" as const, key: "gitlab.com/acme/shop#2", repo: "gitlab.com/acme/shop", number: 2, title: "", url: "" };
  await expect(h.service.act(target.key, () => h.service.source(target.repo, "claim").claim(target), { kind: "claimed" }, target)).rejects.toThrow(/another account/i);
  expect(of.queries.filter((query) => !query.startsWith("query"))).toEqual([]);
  expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!3"]);
});

describe("a GitLab with too many requests", () => {
  const limit = (wait: string) => `glab: HTTP 429 glab: rate limited by burst_traffic_per_user_free_plan${wait}`;

  // A minute where it doesn't say is the contract suite's.
  it.each([
    ["26 s", ", retry after 26s", 26_000],
    ["a minute and a half", ", retry after 1m30s", 90_000],
    ["half a second", ", retry after 500ms", 500],
  ])("GH-01, FRESH-01: is asked nothing for %s, not by a tap either, and the lists are refreshed right after", async (_how, wait, ms) => {
    const of = Object.assign(gitLab(), { mine: [mr("acme/shop", 1)] });
    const h = await shown(of);
    of.limited = limit(wait);
    const view = await h.refresh();
    expect(waitHint(view.feeds.live)).toMatch(/^GitLab asked for no more requests until /);
    expect(doing(view)).toEqual(doing(h.view));
    of.all = 0;
    const tapped = h.service.source("gitlab.com/acme/shop").close!({ kind: "pr", key: "gitlab.com/acme/shop!1", repo: "gitlab.com/acme/shop", number: 1, title: "", url: "" });
    await expect(tapped).rejects.toThrow(/takes no requests/);
    await h.refresh(ms > MINUTE ? MINUTE : Math.min(1000, ms / 2));
    expect(of.all).toBe(0);
    // Once it may be asked, nobody has to.
    Object.assign(of, { limited: "", mine: [mr("acme/shop", 2)], now: of.now + ms });
    await h.advance(ms);
    const after = await now(h.service);
    expect(after.feeds.live.error).toBeNull();
    expect(doing(after).map((key) => Number(/\d+$/.exec(key)![0]))).toEqual([2]);
  });

  it("GH-01, FRESH-01: ⟳ meanwhile keeps the time it waits until, and takes none of the tries there are once it's over", async () => {
    const of = gitLab();
    const h = await shown(of);
    Object.assign(of, { limited: limit(", retry after 2m"), mine: [mr("acme/shop", 2)] });
    const until = waitHint((await h.refresh()).feeds.live);
    for (let tap = 0; tap < 5; tap++) await h.refresh(1000);
    h.jump(30_000);
    expect(until).toMatch(/^GitLab asked/);
    expect(waitHint((await now(h.service)).feeds.live)).toBe(until);
    expect((await now(h.service)).feeds.live.error).toMatch(/next 85 s/);
    Object.assign(of, { limited: "", now: of.now + 2 * MINUTE });
    await h.advance(86_000);
    expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!2"]);
  });

  it("FRESH-01: ⟳ meanwhile that fails for another reason leaves the refresh it planned", async () => {
    const of = gitLab();
    const h = await shown(of);
    Object.assign(of, { limited: limit(", retry after 2m"), mine: [mr("acme/shop", 2)] });
    await h.refresh();
    const { loadConfig } = h.store;
    h.store.loadConfig = () => Promise.reject(new Error("config.json is invalid"));
    const line = feedLine((await h.refresh(1000)).feeds.live);
    expect(line?.text).not.toMatch(/waiting/i);
    expect(line?.problems.join()).toMatch(/config\.json is invalid/);
    h.store.loadConfig = loadConfig;
    Object.assign(of, { limited: "", now: of.now + 2 * MINUTE });
    await h.advance(2 * MINUTE);
    expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!2"]);
  });

  const words = `{"title":"HTTP 429 rate limited by x, retry after 5h","list":{}}`;
  it.each<[string, CliAnswer]>([
    ["an answer that worked", { code: 0, stdout: words, stderr: `glab: HTTP 429 Too Many Requests` }],
    ["a 404's words", { code: 1, stdout: words, stderr: `glab: HTTP 429 rate limited by x, retry after 5h (HTTP 404)` }],
    ["what a query was refused for", { code: 1, stdout: words, stderr: `glab: Title "HTTP 429 rate limited by x" is taken` }],
  ])("GH-01: those words in %s stop nothing", async (_where, answer) => {
    const of = Object.assign(gitLab(), { mine: [mr("acme/shop", 1)] });
    const h = await shown(of);
    of.says = () => answer;
    await h.refresh();
    of.says = () => null;
    expect((await h.refresh(1000)).feeds.live.error).toBeNull();
  });

  it("GH-01: one that never stops isn't asked for ever", async () => {
    const of = gitLab();
    const h = await shown(of);
    of.limited = limit(", retry after 1s");
    await h.refresh();
    of.all = 0;
    for (let second = 0; second < 60; second++) {
      of.now += 1000;
      await h.advance(1000);
    }
    expect(of.all).toBeLessThanOrEqual(45);
  });
});

describe("a new issue on GitLab", () => {
  it("ISS-01: the sheet offers what's covered there and nothing of another host", async () => {
    const site = Object.assign(gitLab(), { assigned: [issue("acme/platform/billing", 1)] });
    const { view } = await shown(site, { groups: ["acme"], nextUp: { projects: ["ops/infra"] } }, { projects: ["gitlab.com/acme/shop", "gitlab.com/other/app", "acme/web"] });
    expect(view.newIssue.repos).toEqual(["acme/platform/billing", "acme/shop", "ops/infra"].map((path) => `gitlab.com/${path}`));
  });
});

describe("what a GitLab issue says on its card", () => {
  const P = "acme/shop";
  const list = async (issues: ReturnType<typeof issue>[], nextUp: object = {}, more: Partial<Site> = {}) =>
    (await shown(Object.assign(gitLab(), { places: { [P]: from(issues) }, ...more }), { projects: [P], nextUp })).view;
  const order = async (...asked: Parameters<typeof list>) => (await list(...asked)).unclaimed.map(({ number }) => number);

  it("NXT-02, NXT-10: scoped labels are its priority, effort and scope, whatever their case", async () => {
    const [found] = (await list([issue(P, 1, ["Priority::2", "effort::3 days", "scope::Checkout", "backend"])])).unclaimed;
    expect(found).toMatchObject({ priority: "2", effort: "3 days", scope: "Checkout" });
  });

  it("NXT-02: a number in the label orders it, then its name, then those without", async () => {
    expect(await order([issue(P, 1), issue(P, 2, ["priority::10"]), issue(P, 3, ["priority::P2"]), issue(P, 4, ["priority::1"]), issue(P, 5, ["priority::later"])])).toEqual([4, 3, 2, 5, 1]);
    expect(await order([issue(P, 1, ["priority::low"]), issue(P, 2, ["priority::high"])])).toEqual([2, 1]);
    // Ties go by effort, then age, the oldest first.
    expect(await order([issue(P, 1, ["priority::1", "effort::2"]), issue(P, 2, ["priority::1", "effort::1"]), issue(P, 3, ["priority::1", "effort::1"])])).toEqual([3, 2, 1]);
  });

  it("NXT-04: other scopes rank, in the order set, or none do", async () => {
    const issues = [issue(P, 1, ["priority::1", "severity::10"]), issue(P, 2, ["priority::2", "severity::1"])];
    expect(await order(issues, { priority: { field: "severity" } })).toEqual([2, 1]);
    expect(await order(issues, { priority: { field: "severity", order: ["10", "1"] } })).toEqual([1, 2]);
    // Neither ranks, so the oldest is first.
    expect(await order(issues, { priority: null })).toEqual([2, 1]);
    expect((await list(issues, { priority: null })).unclaimed.map(({ priority }) => priority)).toEqual([undefined, undefined]);
  });

  it("NXT-03: scope filters", async () => {
    const view = await list([issue(P, 1, ["scope::app"]), issue(P, 2, ["scope::api"])]);
    const { groups, shown: left } = nextUpFilter({ unclaimed: view.unclaimed, selected: ["api"], sources: [], selectedSources: [], projects: [], selectedProjects: [] });
    expect([groups.map(({ title, options }) => [title, options.map(({ label }) => label)]), left.map(({ number }) => number)]).toEqual([[["Scope", ["api", "app"]]], [2]]);
  });

  it("NXT-02: the same numbers rank the same whichever of them are there", async () => {
    const alone = (await list([issue(P, 1, ["priority::3"])])).unclaimed[0].priorityRank;
    const among = (await list([issue(P, 1, ["priority::3"]), issue(P, 2, ["priority::1"])])).unclaimed.find(({ number }) => number === 1)!.priorityRank;
    expect(alone).toBe(among);
  });

  it("NXT-15, HIS-04: its kind is its type where that says one, else its labels, and the same in History", async () => {
    const kinds = [
      issue(P, 1, [], { type: "INCIDENT" }),
      issue(P, 2, ["bug"], { type: "TASK" }),
      issue(P, 3, ["type::bug"]),
      issue(P, 4, [], { title: "fix: rounding" }),
      issue(P, 5, [], { type: "EPIC" }),
    ];
    const view = await list(kinds, {}, { closed: kinds.map((one) => ({ ...one, closedAt: at(-MINUTE) })) });
    const names = ["incident", "task", "bug", "bug", "epic"];
    expect(view.unclaimed.toSorted((a, b) => a.number - b.number).map(({ work }) => work?.name)).toEqual(names);
    expect(
      view.history
        .filter(({ kind }) => kind === "issue")
        .toSorted((a, b) => a.number - b.number)
        .map(({ work }) => work?.name),
    ).toEqual(names);
  });

  it("NXT-15: a GitLab that doesn't say types still has its labels", async () => {
    expect((await list([issue(P, 1, ["bug"], { type: undefined })], {}, { lacks: ["Issue.type"] })).unclaimed[0].work?.name).toBe("bug");
  });

  it("NXT-10: the merge requests open for it, whoever's, on mine too, and nothing of those that ended", async () => {
    const closer = (iid: number, state: string) => ({ mergeRequest: { iid: String(iid), title: "t", webUrl: url(P, iid, "merge_requests"), state, author: who("bob") } });
    const closers = {
      [P]: [1, 2].map((iid) => ({
        iid: String(iid),
        title: "t",
        webUrl: url(P, iid),
        state: "OPEN",
        widgets: [{ closingMergeRequests: nodes(closer(iid * 10, "opened"), closer(iid * 10 + 1, "merged")) }],
      })),
    };
    const view = await list([issue(P, 1)], {}, { closers, assigned: [issue(P, 2)] });
    expect([view.unclaimed[0].openPrs, view.assigned[0].openPrs]).toEqual([10, 20].map((number) => [{ number, url: url(P, number, "merge_requests"), author: "bob" }]));
  });
});
