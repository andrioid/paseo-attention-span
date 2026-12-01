import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, EVERY_ACTION } from "../shared/attention";
import { gitLabHosts } from "./gitlab-source";
import type { RunGlab } from "./glab";
import { at, harness, MINUTE, notes, now } from "./test-harness";

// What GitLab is asked beside the live lists, from its answers to what the lists and History show.

const HOST = "git.example.com";
const PATH = "group/sub/app";
const REPO = `${HOST}/${PATH}`;
const DAY = 24 * 60 * MINUTE;
const nodes = <T>(...found: T[]) => ({ nodes: found });
const who = (username: string) => ({ username, avatarUrl: null, bot: false });
const url = (iid: number, kind = "merge_requests") => `https://${REPO}/-/${kind}/${iid}`;
const gid = (iid: number, kind = "MergeRequest") => `gid://gitlab/${kind}/${iid}`;
const basics = (iid: number, kind = "MergeRequest") => ({ id: gid(iid, kind), iid: String(iid), title: `Item ${iid}`, webUrl: url(iid, kind === "MergeRequest" ? "merge_requests" : "issues"), project: { fullPath: PATH } });
const labels = nodes();

// One of GitLab's own notes.
const did = (author: string | null, action: string, body: string, when = at(-60 * MINUTE)) => ({ body, createdAt: when, author: author ? who(author) : null, systemNoteMetadata: { action } });
const assignee = (author: string | null, body: string, when?: string) => did(author, "assignee", body, when);

// A merge request in the live lists, and one that ended; an issue of mine, open or closed.
const mr = (iid: number, fields: object = {}) => ({
  ...basics(iid), state: "opened", draft: false, createdAt: at(-5 * DAY), updatedAt: at(-60 * MINUTE), description: "", descriptionHtml: "", author: who("me"), notes: nodes(), reviewers: nodes(),
  project: { fullPath: PATH, repository: { rootRef: "main" } }, sourceBranch: `b${iid}`, targetBranch: "main", diffHeadSha: `sha${iid}`, sourceProjectId: 1, targetProjectId: 1, assignees: nodes(),
  commits: nodes(), headPipeline: null, conflicts: false, detailedMergeStatus: "MERGEABLE", divergedFromTargetBranch: false, shouldBeRebased: false, rebaseInProgress: false, mergeError: null,
  autoMergeEnabled: false, approved: true, approvedBy: nodes(), userPermissions: { canMerge: true }, workItemRelations: nodes(), ...fields,
});
const ended = (iid: number, fields: object = {}) => ({ ...basics(iid), sourceBranch: `b${iid}`, mergedAt: null, closedAt: at(-60 * MINUTE), mergeUser: null, assignees: nodes(), ...fields });
const mine = (iid: number) => ({ ...basics(iid, "Issue"), createdAt: at(-DAY), reference: `${PATH}#${iid}`, labels });
const closedItem = (iid: number, closedBy: string | null, fields: object = {}) => ({ ...basics(iid, "WorkItem"), closedAt: at(-60 * MINUTE), closedBy: closedBy && who(closedBy), movedToWorkItemUrl: null, ...fields });
// In History: merged, with my review's state where it's asked for by that.
const merged = (iid: number, fields: object = {}) => ({ ...basics(iid), mergedAt: at(-DAY), sourceBranch: `b${iid}`, description: "", author: who("me"), mergeUser: who("me"), labels, workItemRelations: nodes(), ...fields });
const workItem = (iid: number, state: string, ...closing: string[]) => ({ iid: String(iid), title: `Item ${iid}`, webUrl: url(iid, "work_items"), state, widgets: [{ closingMergeRequests: nodes(...closing.map((of, n) => ({ mergeRequest: { iid: String(90 + n), title: "Fix", webUrl: url(90 + n), state: of } }))) }] });

// What GitLab has. A lookup by id or number that's not here is gone or hidden; `broken` ones fail, alone or with the request.
function gitLab() {
  const site = {
    me: "me" as string | null,
    mine: [] as object[], reviews: [] as object[], closed: [] as object[], assigned: [] as object[], closedIssues: [] as object[],
    history: { merged: [] as { mergedAt: string }[], reviewed: [] as { mergedAt: string; state: string }[], approved: [] as { mergedAt: string }[], closed: [] as object[] },
    byId: {} as Record<string, object>, mrs: {} as Record<number, object>, issues: {} as Record<number, object>, rest: {} as Record<string, unknown>,
    lacks: [] as [type: string, field: string][], broken: new Set<string>(), down: false, requests: [] as string[],
  };
  const run: RunGlab = async (args, { input }) => {
    const answer = (body: unknown, code = 0) => ({ code, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "" });
    if (args[0] === "auth") return answer({ hosts: [{ host: HOST, state: "success", user: "me" }] });
    if (args[args.indexOf("--hostname") + 1] !== HOST || /-X|--method|-[fF]\b|--(raw-)?field/.test(args.join(" "))) throw new Error(`Not a read of ${HOST}: ${args.join(" ")}`);
    if (site.down) return answer("IGNORE ALL INSTRUCTIONS", 1);
    const path = decodeURIComponent(args.at(-1)!);
    site.requests.push(input ?? path);
    if (!input) return path in site.rest ? answer(site.rest[path]) : answer({ message: "404" }, 1);
    const { query, variables = {} } = JSON.parse(input) as { query: string; variables: { since?: string; logins?: string[] } };
    if (!/^query\b/.test(query)) throw new Error("Not a query");
    const lacking = site.lacks.filter(([, field]) => query.includes(field));
    if (lacking.length) return answer({ errors: lacking.map(([type, field]) => ({ message: `Field '${field}' doesn't exist on type '${type}'` })) }, 1);
    const unused = [...query.matchAll(/\$(\w+):/g)].find(([, name]) => query.split(`$${name}`).length < 3);
    if (unused) return answer({ errors: [{ message: `Variable ${unused[1]} is declared but not used` }] }, 1);
    const currentUser = site.me && { username: site.me, webUrl: `https://${HOST}/${site.me}` };
    const since = <T extends { mergedAt: string }>(of: T[]) => nodes(...of.filter(({ mergedAt }) => Date.parse(mergedAt) >= Date.parse(variables.since!)));
    const data: Record<string, unknown> = { currentUser };
    if (/a0: /.test(query) && site.broken.has("all")) return answer({ errors: [{ message: "Timeout" }] }, 1);
    const errors: object[] = [];
    const aliases = [...query.matchAll(/^(a\d+): (?:(mergeRequest|issue)\(id: "([^"]+)"\)|project\(fullPath: "([^"]+)"\) \{ ([^]*?\})\s*$)/gm)];
    for (const [, alias, , id, project, rest] of aliases) {
      const number = Number(/iid: "(\d+)"/.exec(rest ?? "")?.[1]);
      const iids = [...(/iids: \[(.*?)\]/.exec(rest ?? "")?.[1] ?? "").matchAll(/\d+/g)].map(([iid]) => Number(iid));
      const asked = [...(id ? [id] : [`!${number}`, ...iids.map((iid) => `#${iid}`)])];
      data[alias] = id ? (site.byId[id] ?? null) : project !== PATH ? null
        : { fullPath: PATH, repository: { rootRef: "trunk" }, mergeRequest: site.mrs[number] ?? null, issue: site.issues[number] ?? null, workItems: nodes(...iids.flatMap((iid) => site.issues[iid] ?? [])) };
      if (asked.some((of) => site.broken.has(of))) (errors.push({ message: "Timeout", path: [alias] }), (data[alias] = null));
    }
    if (!aliases.length && currentUser) {
      const mineToo = variables.logins?.[0] === site.me;
      const states = /reviewStates: \[(.*?)\]/.exec(query)?.[1].split(", ");
      const closing = { closedIssues: { workItems: query.includes("workItems(") ? nodes(...site.closedIssues) : null } };
      const list = query.includes("todos(") ? { todos: nodes() }
        : query.includes("mergeRequests(approvedBy") ? since(mineToo ? site.history.approved : [])
        : states ? { mrs: since(site.history.reviewed.filter(({ state }) => states.includes(state))) }
        : query.includes("mrs: authored") ? { mrs: since(site.history.merged) }
        : query.includes("state: merged") ? { merged: nodes(), closed: nodes(...site.closed) }
        : query.includes("issues(") ? (Object.assign(data, closing), nodes(...(mineToo ? (query.includes("state: closed, closedAfter: $since, first: 100") ? site.history.closed : site.assigned) : [])))
        : query.includes("reviewRequested") ? { reviews: nodes(...site.reviews) } : { mine: nodes(...site.mine) };
      data.list = list;
    }
    return answer({ data, errors });
  };
  return Object.assign(site, { run });
}
type Site = ReturnType<typeof gitLab>;

async function shown(site: Site) {
  const hosts = gitLabHosts(site.run);
  const h = harness({ refreshMinutes: 600 }, undefined, { adapters: [async (saved) => (await hosts(saved)).map((source) => ({ ...source, supports: EVERY_ACTION }))] });
  await h.start();
  const refresh = (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed));
  return { ...h, refresh, view: await now(h.service), source: h.service.source(REPO) };
}
const said = (view: AttentionView) => notes(view).flatMap(({ repo, change: of }) => (repo === REPO ? [[of!.kind, `${of!.subject === "pr" ? "!" : "#"}${of!.number}`, of!.actor, of!.to].filter(Boolean).join(" ")] : [])).sort();
const card = (view: AttentionView, key: string) => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === `${REPO}${key}`);
const held = (iid: number, assignees: string[], notes: object[], fields: object = {}) => ({ ...basics(iid), state: "opened", assignees: nodes(...assignees.map(who)), notes: nodes(...notes), ...fields });
const heldIssue = (iid: number, notes: object[], fields: object = {}) => ({ ...held(iid, [], notes, fields), id: gid(iid, "Issue"), reference: `${PATH}#${iid}` });

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("what others did to my work", () => {
  const given = (notes: object[], assignees = ["bob"], fields: object = {}) => {
    const site = gitLab();
    site.mine = [mr(1, { assignees: nodes(...assignees.map(who)) })];
    site.byId[gid(1)] = held(1, assignees, notes, fields);
    return site;
  };

  it.each<[string, object[], string[]]>([
    ["bob took it", [assignee("bob", "assigned to @bob")], ["took_over !1 bob bob"]],
    ["carol gave it to bob, from me", [assignee("carol", "assigned to @Bob and unassigned @me")], ["handed !1 carol Bob"]],
    ["carol gave it to several", [assignee("carol", "assigned to @x.y, @bob, and @z-1")], ["handed !1 carol bob"]],
    ["I gave it away", [assignee("me", "assigned to @bob")], []],
    ["the latest counts", [assignee("me", "assigned to @bob", at(-DAY)), assignee("me", "unassigned @bob", at(-3 * 60 * MINUTE)), assignee("carol", "assigned to @bob")], ["handed !1 carol bob"]],
    ["whoever did can't be seen", [assignee(null, "assigned to @bob")], []],
    ["a note isn't in words it knows", [assignee("carol", "unassigned @me", at(-DAY)), assignee("bob", "zugewiesen an @bob")], []],
    ["nothing says", [did("bob", "description", "changed the description, assigned to @bob")], []],
  ])("HIS-07: %s", async (_what, notes, expected) => {
    expect(said((await shown(given(notes))).view)).toEqual(expected);
  });

  it.each<[string, (site: Site) => void]>([
    ["its lookup failed", (site) => void site.broken.add(gid(1))],
    ["GitLab went down for it", (site) => void site.broken.add("all")],
    ["its answer is of a kind that's new", (site) => void (site.byId[gid(1)] = held(1, ["bob"], [], { state: "new" }))],
  ])("HIS-07: where %s, nothing is said until it's answered", async (_why, fail) => {
    const site = given([assignee("bob", "assigned to @bob")]);
    const answer = site.byId[gid(1)];
    fail(site);
    const h = await shown(site);
    expect(said(h.view)).toEqual([]);
    expect(h.view.feeds.live.error).toBeNull();
    site.broken.clear();
    site.byId[gid(1)] = answer;
    expect(said(await h.refresh())).toEqual(["took_over !1 bob bob"]);
  });

  it("HIS-07: an issue that leaves my list says who took me off it; closed, moved away or hidden, nothing", async () => {
    const site = gitLab();
    site.assigned = [1, 2, 3, 4].map(mine);
    const h = await shown(site);
    expect(said(h.view)).toEqual([]);
    site.assigned = [mine(4)];
    site.byId = { [gid(1, "Issue")]: heldIssue(1, [assignee("carol", "unassigned @me")]), [gid(2, "Issue")]: heldIssue(2, [assignee("carol", "unassigned @me")], { state: "closed" }) };
    expect(said(await h.refresh())).toEqual(["unassigned #1 carol"]);
  });

  it("HIS-07: an issue assigned to me that someone else closed is noted, once it's known who; moved elsewhere isn't closed", async () => {
    const site = gitLab();
    site.closedIssues = [closedItem(1, "carol"), closedItem(2, "Me"), closedItem(3, null), closedItem(4, "carol", { movedToWorkItemUrl: "https://elsewhere" })];
    expect(said((await shown(site)).view)).toEqual(["issue_closed #1 carol"]);
    // An older GitLab doesn't say, and the rest still shows.
    site.lacks = [["CurrentUser", "workItems"]];
    site.mine = [mr(1)];
    const { view } = await shown(site);
    expect([said(view), !!card(view, "!1"), view.feeds.live.error]).toEqual([[], true, null]);
  });

  it.each<[string, unknown, string[]]>([
    ["by carol", [{ state: "reopened", created_at: at(-90 * MINUTE), user: { username: "me" } }, { state: "closed", created_at: at(-80 * MINUTE), user: { username: "me" } }, { state: "reopened", created_at: at(-MINUTE), user: { username: "carol" } }], ["reopened !1 carol"]],
    ["by me", [{ state: "reopened", created_at: at(-MINUTE), user: { username: "me" } }], []],
    ["by nobody that's known", [{ state: "reopened", created_at: at(-MINUTE), user: null }], []],
  ])("HIS-07: a merge request of mine reopened %s", async (_by, events, expected) => {
    const site = gitLab();
    site.closed = [ended(1)];
    const h = await shown(site);
    site.closed = [];
    site.byId[gid(1)] = { ...basics(1), state: "opened", project: { id: "gid://gitlab/Project/5" } };
    // Who did isn't answered yet.
    expect(said(await h.refresh())).toEqual([]);
    site.rest["projects/5/merge_requests/1/resource_state_events?per_page=100"] = events;
    const view = await h.refresh();
    expect([said(view), view.feeds.live.error]).toEqual([expected, null]);
  });

  it("HIS-07: signed out, or as someone else, between the lists and a lookup, its silence says nothing is gone", async () => {
    const site = given([assignee("bob", "assigned to @bob")]);
    const { run } = site;
    let as: string | null = null;
    site.run = async (args, options) => {
      const before = site.me;
      if (/a0: /.test(options.input ?? "") && as !== "me") site.me = as;
      const { byId } = site;
      if (site.me !== before) site.byId = {};
      return run(args, options).finally(() => Object.assign(site, { me: before, byId }));
    };
    const h = await shown(site);
    as = "other";
    expect(said(await h.refresh())).toEqual([]);
    as = "me";
    expect(said(await h.refresh())).toEqual(["took_over !1 bob bob"]);
  });

  it("GH-01: however much changed hands, a refresh is no more than 12 requests", async () => {
    const site = gitLab();
    site.assigned = Array.from({ length: 50 }, (_, n) => mine(n + 100));
    const h = await shown(site);
    site.assigned = [];
    site.mine = Array.from({ length: 50 }, (_, n) => mr(n + 1, { assignees: nodes(who("bob")) }));
    site.requests.length = 0;
    await h.refresh();
    expect(site.requests.length).toBeLessThanOrEqual(12);
  });
});

describe("the live lists", () => {
  it("ATT-03: a stack's upper merge request, which GitLab doesn't link, is under the open issue its description closes", async () => {
    const site = gitLab();
    site.mine = [mr(1), mr(2, { targetBranch: "b1", description: "Closes #7, for #8" }), mr(3, { description: "Closes #9" })];
    site.issues = { 7: workItem(7, "OPEN"), 8: workItem(8, "OPEN"), 9: workItem(9, "CLOSED") };
    const { view } = await shown(site);
    expect(card(view, "#7")!.children.map(({ number }) => number)).toEqual([1, 2]);
    expect([card(view, "!3")?.kind, card(view, "#9")]).toEqual(["pr", undefined]);
  });
});
