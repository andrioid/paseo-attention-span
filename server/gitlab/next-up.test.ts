import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { feedLine, waitHint } from "../../shared/hosts";
import { isClear, nextUpClear } from "../../shared/still";
import type { AttentionView } from "../../shared/attention";
import { nextUpSources } from "../../shared/config";
import { nextUpFilter } from "../../shared/next-up-filter";
import { gitLabHost } from "./source";
import type { CliAnswer } from "../cli";
import { asked as reviewer, asks, fieldsOf, gitLab, type Issue, type MergeRequest, note, type Request, tooMany, user } from "./fake";
import { at, doing, finished, harness, MINUTE, now, START } from "../test-harness";

// GitLab's issues to pick up and what it covers, from what GitLab has to what the screen shows.

const DAY = 86_400_000;
const url = (path: string, iid: number, kind = "issues") => `https://gitlab.com/${path}/-/${kind}/${iid}`;
// GitLab, on a clock of its own for when it may be asked again.
const made = () => Object.assign(gitLab(), { now: START });
type Site = ReturnType<typeof made>;
// An open issue nobody has, as old as its number in days.
const issue = (site: Site, path: string, iid: number, labels: string[] = [], fields: Partial<Issue> = {}) => site.issue(iid, { project: path, labels, createdAt: at(-iid * DAY), ...fields });
const mr = (site: Site, path: string, iid: number, fields: Partial<MergeRequest> = {}) => site.mr(iid, { project: path, headPipeline: { status: "FAILED" }, updatedAt: at(-MINUTE), ...fields });
// An issue where bob asks me something, with its to-do.
const mentioned = (site: Site, path: string, iid: number) =>
  site.todo(issue(site, path, iid, [], { updatedAt: at(-MINUTE), notes: [note("bob", "@me?", { createdAt: at(-MINUTE), discussion: null })] }), { createdAt: at(-MINUTE) });
// What History asks, of a request.
const ofHistory = ({ query }: Request) => !!query && fieldsOf(query.selections).some(({ field }) => "mergedAfter" in field.args || (field.name === "issues" && field.args.state === "closed"));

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

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("what GitLab covers", () => {
  const everywhere = () => {
    const site = made();
    ["acme/platform/billing", "ops/infra", "acmeish/app"].forEach((path, n) => mr(site, path, n + 1));
    ["acme/shop", "ops/infra"].forEach((path, n) => mr(site, path, 11 + n, { author: user("bob"), reviewers: [reviewer("me")] }));
    ["acme/shop", "ops/infra"].forEach((path, n) => mentioned(site, path, 21 + n));
    ["acme/shop", "ops/infra"].forEach((path, n) => issue(site, path, 31 + n, [], { assignees: [user("me")] }));
    ["acme/shop", "ops/infra"].forEach((path, n) => mr(site, path, 41 + n, { state: "merged", mergedAt: at(-MINUTE), mergeUser: user("me") }));
    ["acme/shop", "ops/infra"].forEach((path, n) => issue(site, path, 51 + n, [], { state: "closed", closedAt: at(-MINUTE), assignees: [user("me")] }));
    return site;
  };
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
  // Issues nobody has in a group's projects, another project, and my own, one of them archived; and one of mine.
  const site = () => {
    const of = made();
    of.group("acme");
    issue(of, "acme/platform/billing", 1);
    issue(of, "acme/shop", 2);
    issue(of, "acme/shop", 6, [], { assignees: [user("carol")] });
    issue(of, "ops/infra", 3);
    issue(of, "me/tool", 4);
    issue(of, "me/old", 5);
    of.project("me/old").archived = true;
    return of;
  };

  it("NXT-08: with nothing chosen, my Paseo projects on that host, and with none, nowhere", async () => {
    const { view } = await shown(site(), undefined, { projects: ["acme/shop", "gitlab.com/ops/infra", "git.example.com/acme/shop"] });
    expect(unclaimed(view)).toEqual(["ops/infra#3"]);
    const nowhere = site();
    expect((await shown(nowhere)).view).toMatchObject({ unclaimed: [], unclaimedFrom: "none" });
    expect(nowhere.requests.some((request) => asks(request, "issues", { assigneeWildcardId: "NONE" }))).toBe(false);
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
    for (const fail of [(of: Site) => void of.breaks.push({ of: of.group("acme") }), (of: Site) => void (of.group("acme").slow = 0)]) {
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
    of.breaks.push({ of: of.group("acme") });
    of.issues.find(({ iid }) => iid === 2)!.assignees = [user("me")];
    const view = await h.refresh();
    expect([view.assigned.map(({ number }) => number), unclaimed(view).sort()]).toEqual([[2], ["acme/platform/billing#1", "ops/infra#3"]]);
  });

  const many = (count: number) => {
    const paths = Array.from({ length: count }, (_, n) => `acme/p${n}`);
    const of = made();
    paths.forEach((path, n) => issue(of, path, n + 1));
    return { paths, site: of };
  };
  const asksOf = (of: Site, path: string) => of.requests.filter((request) => asks(request, "project", { fullPath: path }) && asks(request, "issues", { assigneeWildcardId: "NONE" }));

  it("GH-01: sources sharing a request that takes too long are asked for fewer each, once", async () => {
    const { paths, site: of } = many(8);
    of.project("acme/p0").slow = 15;
    const { view } = await shown(of, { nextUp: { projects: paths } });
    expect([view.unclaimed.length, said(view)]).toEqual([8, ""]);
    of.project("acme/p0").slow = 0;
    of.requests.length = 0;
    const again = (await shown(of, { nextUp: { projects: paths } })).view;
    expect(said(again)).toContain("acme/p0");
    expect(asksOf(of, "acme/p0").length).toBeLessThanOrEqual(2);
  });

  it("GH-01: however many there are, or take too long, a refresh is no more than 15 requests, and what isn't looked in is said", async () => {
    for (const slow of [false, true]) {
      const { paths, site: of } = many(40);
      if (slow) for (const path of paths) of.project(path).slow = 0;
      issue(of, "acme/shop", 1, [], { assignees: [user("me")] });
      const h = await shown(of, { nextUp: { projects: paths } });
      of.requests.length = 0;
      const view = await h.refresh();
      expect(of.requests.length).toBeLessThanOrEqual(15);
      expect(said(view)).not.toBe("");
      if (!slow) expect(view.unclaimed.length).toBeGreaterThan(30);
    }
  });

  it.each([0, 12, 36])("GH-01: that's so on an older GitLab too, with much to look up besides %i places", async (places) => {
    const { paths, site: of } = many(places);
    of.lacks = ["Issue.type", "MergeRequest.mergeTrainsCount", "MergeRequest.awardEmoji", "Note.awardEmoji", "WorkItem.closedBy"];
    for (let n = 0; n < 20; n++) mr(of, "acme/shop", 200 + n, { state: "closed", closedAt: at(-MINUTE), updatedAt: at(-MINUTE) });
    for (const n of [1, 2, 3]) mr(of, `acme/a${n}`, n, { description: `Closes acme/b${n}#${n}` });
    const h = await shown(of, { nextUp: { projects: paths } }, { state: { hosts: { "gitlab.com": { provider: "gitlab", account: "me" } } } });
    expect(of.requests.filter((request) => !ofHistory(request)).length).toBeLessThanOrEqual(15);
    expect(h.view.feeds.live.error).toBeNull();
  });

  it("GH-01: an older GitLab's first refresh is no more than 15 requests too, with every list, and the next has everything", async () => {
    const { paths, site: of } = many(36);
    of.lacks = ["Issue.type", "MergeRequest.mergeTrainsCount", "MergeRequest.awardEmoji", "Note.awardEmoji"];
    mr(of, "acme/shop", 100);
    const h = await shown(of, { nextUp: { projects: paths } }, { state: { hosts: { "gitlab.com": { provider: "gitlab", account: "me" } } } });
    expect(of.requests.filter((request) => !ofHistory(request)).length).toBeLessThanOrEqual(15);
    expect([h.view.feeds.live.error, doing(h.view).length]).toEqual([null, 1]);
    const view = await h.refresh();
    expect([view.feeds.live.error, said(view), view.unclaimed.length, doing(view).length]).toEqual([null, "", 36, 1]);
  });
});

it("PRIV-01, SAFE-01: signed in as someone else while it was stopped, a Claim on what's kept from before sends nothing, and their lists take its place", async () => {
  const of = made();
  mr(of, "acme/shop", 1);
  issue(of, "acme/shop", 2);
  mr(of, "acme/shop", 3, { author: user("other") });
  const places = { nextUp: { projects: ["acme/shop"] } };
  const { saved } = await shown(of, places);
  of.me = "other";
  const h = await shown(of, places, { state: JSON.parse(JSON.stringify(saved.at(-1))) });
  expect(unclaimed(h.view)).toEqual(["acme/shop#2"]);
  const target = { kind: "issue" as const, key: "gitlab.com/acme/shop#2", repo: "gitlab.com/acme/shop", number: 2, title: "", url: "" };
  await expect(h.service.act(target.key, () => h.service.source(target.repo, "claim").claim(target), { kind: "claimed" }, target)).rejects.toThrow(/another account/i);
  expect(of.writes()).toEqual([]);
  expect(of.issues[0].assignees).toEqual([]);
  expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!3"]);
});

describe("a GitLab with too many requests", () => {
  // A minute where it doesn't say is the contract suite's.
  it.each([
    ["26 s", "26s", 26_000],
    ["a minute and a half", "1m30s", 90_000],
    ["half a second", "500ms", 500],
  ])("GH-01, FRESH-01: is asked nothing for %s, not by a tap either, and the lists are refreshed right after", async (_how, wait, ms) => {
    const of = made();
    const first = mr(of, "acme/shop", 1);
    const h = await shown(of);
    of.limited = tooMany(wait);
    const view = await h.refresh();
    expect(waitHint(view.feeds.live)).toMatch(/^GitLab asked for no more requests until /);
    expect(doing(view)).toEqual(doing(h.view));
    of.requests.length = 0;
    const tapped = h.service.source("gitlab.com/acme/shop").close!({ kind: "pr", key: "gitlab.com/acme/shop!1", repo: "gitlab.com/acme/shop", number: 1, title: "", url: "" });
    await expect(tapped).rejects.toThrow(/takes no requests/);
    await h.refresh(ms > MINUTE ? MINUTE : Math.min(1000, ms / 2));
    expect(of.requests).toEqual([]);
    expect(first.state).toBe("opened");
    // Once it may be asked, nobody has to.
    of.limited = null;
    first.state = "merged";
    mr(of, "acme/shop", 2);
    of.now += ms;
    await h.advance(ms);
    const after = await now(h.service);
    expect(after.feeds.live.error).toBeNull();
    expect(doing(after).map((key) => Number(/\d+$/.exec(key)![0]))).toEqual([2]);
  });

  it("GH-01, FRESH-01: ⟳ meanwhile keeps the time it waits until, and takes none of the tries there are once it's over", async () => {
    const of = made();
    const h = await shown(of);
    of.limited = tooMany("2m");
    mr(of, "acme/shop", 2);
    const until = waitHint((await h.refresh()).feeds.live);
    for (let tap = 0; tap < 5; tap++) await h.refresh(1000);
    h.jump(30_000);
    expect(until).toMatch(/^GitLab asked/);
    expect(waitHint((await now(h.service)).feeds.live)).toBe(until);
    expect((await now(h.service)).feeds.live.error).toMatch(/next 85 s/);
    Object.assign(of, { limited: null, now: of.now + 2 * MINUTE });
    await h.advance(86_000);
    expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!2"]);
  });

  it("FRESH-01: ⟳ meanwhile that fails for another reason leaves the refresh it planned", async () => {
    const of = made();
    const h = await shown(of);
    of.limited = tooMany("2m");
    mr(of, "acme/shop", 2);
    await h.refresh();
    const { loadConfig } = h.store;
    h.store.loadConfig = () => Promise.reject(new Error("config.json is invalid"));
    const line = feedLine((await h.refresh(1000)).feeds.live);
    expect(line?.text).not.toMatch(/waiting/i);
    expect(line?.problems.join()).toMatch(/config\.json is invalid/);
    h.store.loadConfig = loadConfig;
    Object.assign(of, { limited: null, now: of.now + 2 * MINUTE });
    await h.advance(2 * MINUTE);
    expect(doing(await now(h.service))).toEqual(["gitlab.com/acme/shop!2"]);
  });

  const words = `{"title":"HTTP 429 rate limited by x, retry after 5h","list":{}}`;
  it.each<[string, CliAnswer]>([
    ["an answer that worked", { code: 0, stdout: words, stderr: `glab: HTTP 429 Too Many Requests` }],
    ["a 404's words", { code: 1, stdout: words, stderr: `glab: HTTP 429 rate limited by x, retry after 5h (HTTP 404)` }],
    ["what a query was refused for", { code: 1, stdout: words, stderr: `glab: Title "HTTP 429 rate limited by x" is taken` }],
  ])("GH-01: those words in %s stop nothing", async (_where, answer) => {
    const of = made();
    mr(of, "acme/shop", 1);
    const h = await shown(of);
    of.down = answer;
    await h.refresh();
    of.down = null;
    expect((await h.refresh(1000)).feeds.live.error).toBeNull();
  });

  it("GH-01: one that never stops isn't asked for ever", async () => {
    const of = made();
    const h = await shown(of);
    of.limited = tooMany("1s");
    await h.refresh();
    of.requests.length = 0;
    for (let second = 0; second < 60; second++) {
      of.now += 1000;
      await h.advance(1000);
    }
    expect(of.requests.length).toBeLessThanOrEqual(45);
  });
});

describe("a new issue on GitLab", () => {
  it("ISS-01: the sheet offers what's covered there and nothing of another host", async () => {
    const site = made();
    issue(site, "acme/platform/billing", 1, [], { assignees: [user("me")] });
    const { view } = await shown(site, { groups: ["acme"], nextUp: { projects: ["ops/infra"] } }, { projects: ["gitlab.com/acme/shop", "gitlab.com/other/app", "acme/web"] });
    expect(view.newIssue.repos).toEqual(["acme/platform/billing", "acme/shop", "ops/infra"].map((path) => `gitlab.com/${path}`));
  });
});

describe("what a GitLab issue says on its card", () => {
  const P = "acme/shop";
  // Issues of P nobody has, each with these labels and more.
  type Asked = [iid: number, labels?: string[], fields?: Partial<Issue>];
  const list = async (issues: Asked[], nextUp: object = {}, more: (site: Site) => void = () => {}) => {
    const site = made();
    for (const [iid, labels, fields] of issues) issue(site, P, iid, labels, fields);
    more(site);
    return (await shown(site, { projects: [P], nextUp })).view;
  };
  const order = async (...asked: Parameters<typeof list>) => (await list(...asked)).unclaimed.map(({ number }) => number);

  it("NXT-02, NXT-10: scoped labels are its priority, effort and scope, whatever their case", async () => {
    const [found] = (await list([[1, ["Priority::2", "effort::3 days", "scope::Checkout", "backend"]]])).unclaimed;
    expect(found).toMatchObject({ priority: "2", effort: "3 days", scope: "Checkout" });
  });

  it("NXT-02: a number in the label orders it, then its name, then those without", async () => {
    expect(await order([[1], [2, ["priority::10"]], [3, ["priority::P2"]], [4, ["priority::1"]], [5, ["priority::later"]]])).toEqual([4, 3, 2, 5, 1]);
    expect(
      await order([
        [1, ["priority::low"]],
        [2, ["priority::high"]],
      ]),
    ).toEqual([2, 1]);
    // Ties go by effort, then age, the oldest first.
    expect(
      await order([
        [1, ["priority::1", "effort::2"]],
        [2, ["priority::1", "effort::1"]],
        [3, ["priority::1", "effort::1"]],
      ]),
    ).toEqual([3, 2, 1]);
  });

  it("NXT-04: other scopes rank, in the order set, or none do", async () => {
    const issues: Asked[] = [
      [1, ["priority::1", "severity::10"]],
      [2, ["priority::2", "severity::1"]],
    ];
    expect(await order(issues, { priority: { field: "severity" } })).toEqual([2, 1]);
    expect(await order(issues, { priority: { field: "severity", order: ["10", "1"] } })).toEqual([1, 2]);
    // Neither ranks, so the oldest is first.
    expect(await order(issues, { priority: null })).toEqual([2, 1]);
    expect((await list(issues, { priority: null })).unclaimed.map(({ priority }) => priority)).toEqual([undefined, undefined]);
  });

  it("NXT-03: scope filters", async () => {
    const view = await list([
      [1, ["scope::app"]],
      [2, ["scope::api"]],
    ]);
    const { groups, shown: left } = nextUpFilter({ unclaimed: view.unclaimed, selected: ["api"], sources: [], selectedSources: [], projects: [], selectedProjects: [] });
    expect([groups.map(({ title, options }) => [title, options.map(({ label }) => label)]), left.map(({ number }) => number)]).toEqual([[["Scope", ["api", "app"]]], [2]]);
  });

  it("NXT-02: the same numbers rank the same whichever of them are there", async () => {
    const alone = (await list([[1, ["priority::3"]]])).unclaimed[0].priorityRank;
    const among = (
      await list([
        [1, ["priority::3"]],
        [2, ["priority::1"]],
      ])
    ).unclaimed.find(({ number }) => number === 1)!.priorityRank;
    expect(alone).toBe(among);
  });

  it("NXT-15, HIS-04: its kind is its type where that says one, else its labels, and the same in History", async () => {
    const kinds: [labels: string[], fields: Partial<Issue>][] = [
      [[], { type: "INCIDENT" }],
      [["bug"], { type: "TASK" }],
      [["type::bug"], {}],
      [[], { title: "fix: rounding" }],
      [[], { type: "EPIC" }],
    ];
    const names = ["incident", "task", "bug", "bug", "epic"];
    // The same, open and nobody's, and closed of mine.
    const view = await list(
      kinds.map(([labels, fields], n) => [n + 1, labels, fields]),
      {},
      (site) => kinds.forEach(([labels, fields], n) => issue(site, P, n + 11, labels, { ...fields, state: "closed", closedAt: at(-MINUTE), assignees: [user("me")] })),
    );
    expect(view.unclaimed.toSorted((a, b) => a.number - b.number).map(({ work }) => work?.name)).toEqual(names);
    expect(
      view.history
        .filter(({ kind }) => kind === "issue")
        .toSorted((a, b) => a.number - b.number)
        .map(({ work }) => work?.name),
    ).toEqual(names);
  });

  it("NXT-15: a GitLab that doesn't say types still has its labels", async () => {
    expect((await list([[1, ["bug"]]], {}, (site) => void (site.lacks = ["Issue.type"]))).unclaimed[0].work?.name).toBe("bug");
  });

  it("NXT-10: the merge requests open for it, whoever's, on mine too, and nothing of those that ended", async () => {
    const view = await list([[1]], {}, (site) => {
      issue(site, P, 2, [], { assignees: [user("me")] });
      for (const iid of [1, 2]) {
        mr(site, P, iid * 10, { author: user("bob"), closes: [iid] });
        mr(site, P, iid * 10 + 1, { author: user("bob"), closes: [iid], state: "merged" });
      }
    });
    expect([view.unclaimed[0].openPrs, view.assigned[0].openPrs]).toEqual([10, 20].map((number) => [{ number, url: url(P, number, "merge_requests"), author: "bob" }]));
  });
});
