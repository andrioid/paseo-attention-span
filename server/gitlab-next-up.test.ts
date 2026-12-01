import { describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { nextUpSources } from "../shared/config";
import { nextUpFilter } from "../shared/next-up-filter";
import { gitLabHost } from "./gitlab-source";
import type { RunGlab } from "./glab";
import { at, doing, finished, harness, MINUTE, now } from "./test-harness";

// GitLab's issues to pick up and what it covers, from what GitLab answers to what the screen shows. GitLab and glab are made up.

const DAY = 86_400_000;
const nodes = <T>(...found: T[]) => ({ nodes: found });
const who = (username: string) => ({ username, avatarUrl: null, bot: false });
const url = (path: string, iid: number, kind = "issues") => `https://gitlab.com/${path}/-/${kind}/${iid}`;
const issue = (path: string, iid: number, labels: string[] = [], fields: object = {}) =>
  ({ id: `gid://gitlab/Issue/${iid}`, iid: String(iid), title: `Issue ${iid}`, webUrl: url(path, iid), createdAt: at(-iid * DAY), reference: `${path}#${iid}`, type: "ISSUE", labels: nodes(...labels.map((title) => ({ title }))), ...fields });
const brief = (path: string, iid: number, fields: object = {}) =>
  ({ id: `gid://gitlab/MergeRequest/${path}/${iid}`, iid: String(iid), title: `Change ${iid}`, webUrl: url(path, iid, "merge_requests"), project: { fullPath: path, repository: { rootRef: "main" } }, assignees: nodes(), labels: nodes(), author: who("me"), mergeUser: who("me"), ...fields });
const mr = (path: string, iid: number, fields: object = {}) =>
  brief(path, iid, { state: "opened", createdAt: at(-5 * DAY), updatedAt: at(-MINUTE), description: "", notes: nodes(), diffHeadSha: "a", commits: nodes(), sourceBranch: `b${iid}`, targetBranch: "main", headPipeline: { status: "FAILED" }, approvedBy: nodes(), reviewers: nodes(), detailedMergeStatus: "MERGEABLE", userPermissions: { canMerge: true }, ...fields });
const mentioned = (path: string, iid: number) =>
  ({ createdAt: at(-MINUTE), target: { __typename: "Issue", ...issue(path, iid), state: "opened", updatedAt: at(-MINUTE), author: who("bob"), description: "", descriptionHtml: "", notes: nodes({ id: `n${iid}`, createdAt: at(-MINUTE), system: false, body: "@me?", bodyHtml: '<a class="gfm gfm-project_member" data-user="7" data-original="@me">@me</a>?', author: who("bob"), discussion: null, awardEmoji: nodes() }) } });

// What GitLab has, and each request's query. `places` answers for a group, a project or my namespace by its path.
function gitLab() {
  const site = {
    mine: [] as object[], reviews: [] as object[], todos: [] as object[], assigned: [] as object[], merged: [] as object[], closed: [] as object[],
    places: {} as Record<string, object | null>, closers: {} as Record<string, object[]>, broken: null as string | null, lacksType: false, queries: [] as string[],
  };
  const run: RunGlab = async (args, { input }) => {
    const answer = (body: unknown, code = 0) => ({ code, stdout: JSON.stringify(body), stderr: "" });
    if (args[0] === "config") return { code: 0, stdout: "gitlab.com\n", stderr: "" };
    if (args[0] === "auth") return answer({ hosts: [{ host: "gitlab.com", state: "success", user: "me" }] });
    if (!input) return answer({ message: "404 Not Found" }, 1);
    const { query } = JSON.parse(input) as { query: string };
    site.queries.push(query);
    if (site.lacksType && /reference\(full: true\) type/.test(query)) return answer({ errors: [{ message: "Field 'type' doesn't exist on type 'Issue'" }] }, 1);
    const currentUser = { username: "me", webUrl: "https://gitlab.com/me" };
    if (/\ba0: /.test(query)) {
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
    const list = query.includes("mrs:") ? { mrs: query.includes("authored") ? nodes(...site.merged) : nodes() } : query.includes("mergeRequests(approvedBy") ? nodes()
      : query.includes("issues(") ? nodes(...(query.includes("closedAt moved") ? site.closed : site.assigned))
      : query.includes("todos(") ? { todos: nodes(...site.todos) } : query.includes("state: merged") ? { merged: nodes(), closed: nodes() }
      : query.includes("reviewRequested") ? { reviews: nodes(...site.reviews) } : { mine: nodes(...site.mine) };
    return answer({ data: { currentUser, list } });
  };
  return Object.assign(site, { run });
}
type Site = ReturnType<typeof gitLab>;

async function shown(site: Site, gitlab?: object, { projects = [] as string[], config = {} } = {}) {
  const h = harness({ refreshMinutes: 600, hostsOff: ["github.com"], ...config, ...(gitlab ? { gitlab } : {}) }, undefined, { adapters: [gitLabHost(site.run)], state: { projectRepos: projects } });
  await h.start();
  return { ...h, view: await now(h.service) };
}
const unclaimed = ({ unclaimed: issues }: AttentionView) => issues.map(({ key }) => key.replace("gitlab.com/", ""));
const from = (issues: ReturnType<typeof issue>[]) => ({ archived: false, issues: nodes(...issues) });

describe("what GitLab covers", () => {
  const everywhere = () => Object.assign(gitLab(), {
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
  const site = () => Object.assign(gitLab(), {
    places: {
      acme: from([issue("acme/platform/billing", 1), issue("acme/shop", 2)]), "acme/shop": from([issue("acme/shop", 2)]), "ops/infra": from([issue("ops/infra", 3)]),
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
      return nextUpFilter({ unclaimed: view.unclaimed, selected: [], sources, selectedSources: ids, projects: [], selectedProjects: [] }).shown.map(({ number }) => number).sort();
    };
    expect([picked("acme"), picked("acme · gitlab.com"), picked("acme/shop · gitlab.com")]).toEqual([[], [1, 2], [2]]);
  });

  it("NXT-01: a source that couldn't be read fails the refresh, rather than have nothing to pick up", async () => {
    const { view } = await shown(Object.assign(site(), { broken: "acme" }), { nextUp: { groups: ["acme"] } });
    expect(view.feeds.live.error).toMatch(/acme/);
  });

  it("GH-01: however many are chosen, they're asked in no more than 10 requests, each answered", async () => {
    const paths = Array.from({ length: 35 }, (_, n) => `acme/p${n}`);
    const many = Object.assign(gitLab(), { places: Object.fromEntries(paths.map((path, n) => [path, from([issue(path, n + 1)])])) });
    const { view } = await shown(many, { nextUp: { projects: paths } });
    expect(view.unclaimed).toHaveLength(35);
    expect(many.queries.filter((query) => query.includes("NONE")).length).toBeLessThanOrEqual(10);
  });
});
