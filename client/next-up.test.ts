import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { settle } from "../server/test-harness";
import { nextUpSources } from "../shared/config";
import { CLEAR_FILTER, type FilterKind, nextUpFilter, repoGroups } from "../shared/next-up-filter";
import { type App, type AppOptions, app } from "./test-app";

// Next up's filter and its grouping by repository, as the screen shows them from the app's view, with each tick saved by the
// plugin's server [NXT-03, NXT-09, NXT-12, NXT-14].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (command: string, args: string[]) => {
    if (command !== "gh") throw new Error(`${command} ran`);
    return site.spawn(args);
  },
}));

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

// The filter as Next up makes it from the view.
function filterOf(a: App) {
  const view = a.view();
  return nextUpFilter({
    unclaimed: view.unclaimed,
    selected: view.scopes,
    sources: nextUpSources(view.config, view.hosts),
    selectedSources: view.sources,
    projects: view.projects,
    selectedProjects: view.projectFilter,
  });
}
// Ticks in the filter's sheet, each saved before the view's polled again.
async function tick(a: App, ...taps: [FilterKind, string][]) {
  for (const [kind, id] of taps) {
    a.actions.filterNextUp(a.view(), filterOf(a).toggle(kind, id));
    await settle();
  }
  await a.poll();
}
const shown = (a: App) =>
  filterOf(a)
    .shown.map((issue) => issue.number)
    .toSorted((x, y) => x - y);
const options = (a: App, title: string) =>
  filterOf(a)
    .groups.find((group) => group.title === title)
    ?.options.map((option) => `${option.indent ? "  " : ""}${option.label}${option.dim ? " (dim)" : ""}${option.state ? ` [${option.state}]` : ""}`);

// Unclaimed issues in acme, by Scope where `scopes` give one.
async function scoped(scopes: (string | null)[], options: AppOptions = {}) {
  site.org("acme", { fields: [{ name: "Scope", options: [{ name: "ui" }, { name: "api" }] }] });
  scopes.forEach((scope, n) => site.issue(n + 1, scope ? { fields: { Scope: scope } } : {}));
  return app({ config: { orgs: ["acme"], nextUp: { scope: { field: "Scope" } } }, ...options });
}
// Unclaimed issues on the acme board Roadmap, with these statuses, or none; `false` for an issue on no board.
async function onBoard(statuses: (string | null | false)[], config: Record<string, unknown> = {}) {
  const board = site.board("Roadmap", [
    { name: "Todo", color: "GRAY" },
    { name: "Doing", color: "YELLOW" },
    { name: "Done", color: "GREEN" },
  ]);
  statuses.forEach((status, n) => site.issue(n + 1, { items: status === false ? [] : [{ board: board.id, ...(status ? { status } : {}) }] }));
  return { a: await app({ config: { orgs: ["acme"], ...config } }), board };
}

describe("Next up's filter", () => {
  it("NXT-03: ticking a scope shows only its issues, also after the next poll, and the button counts it; ticking it again shows all", async () => {
    const a = await scoped(["ui", "api"]);
    await tick(a, ["scopes", "ui"]);
    expect([shown(a), filterOf(a).picked]).toEqual([[1], 1]);
    await tick(a, ["scopes", "ui"]);
    expect(shown(a)).toEqual([1, 2]);
  });

  it("NXT-03: scopes are offered in order, and there's nothing to filter when no issue has one", async () => {
    expect(options(await scoped(["ui", "api"]), "Scope")).toEqual(["api", "ui"]);
    site = gitHub({ now: Date.now });
    expect(options(await scoped([null]), "Scope")).toBeUndefined();
  });

  it("NXT-03: a scope ticked before that no issue has any more is ignored", async () => {
    const a = await scoped(["ui", "api"]);
    await tick(a, ["scopes", "ui"]);
    site.issues[0].fields = {};
    await a.refresh();
    expect([shown(a), filterOf(a).picked, filterOf(a).empty]).toEqual([[1, 2], 0, "No unclaimed issues."]);
  });

  it("NXT-09: filters by source only when Next up looks in more than one, and a tick of one no longer in settings doesn't narrow", async () => {
    site.issue(1, { repo: "me/tool" });
    site.issue(2);
    const a = await app({ config: { nextUp: { mine: true, orgs: ["acme"] } } });
    expect(options(a, "Source")).toEqual(["My repos", "acme"]);
    await tick(a, ["sources", "org:acme"]);
    expect(shown(a)).toEqual([2]);
    const one = await app({ config: { nextUp: { mine: true } } });
    await one.calls.setSources({ sources: ["org:acme"] });
    await one.poll();
    expect([options(one, "Source"), shown(one)]).toEqual([undefined, [1]]);
  });

  it("NXT-03, NXT-12: a project lists the board's statuses in order, dimming unused ones, then No status, and No project last", async () => {
    const { a } = await onBoard(["Doing", null, false]);
    expect(options(a, "Project")).toEqual(["Roadmap [off]", "  Todo (dim)", "  Doing", "  Done (dim)", "  No status", "No project"]);
  });

  it("NXT-12: with no board readable there's no Project choice", async () => {
    site.issue(1);
    site.scopes = ["repo", "read:org"];
    expect(filterOf(await app({ config: { orgs: ["acme"] } })).groups).toEqual([]);
  });

  it("NXT-03, NXT-12: ticking a project ticks all its statuses and counts once; partly ticked, ticking it clears them", async () => {
    const { a, board } = await onBoard(["Doing", "Todo", false]);
    await tick(a, ["projects", board.id]);
    expect([options(a, "Project")?.[0], filterOf(a).picked, shown(a)]).toEqual(["Roadmap [on]", 1, [1, 2]]);
    await tick(a, ["projects", board.id], ["projects", `status:${board.id}:Doing`], ["projects", "noproject"]);
    expect([options(a, "Project")?.[0], filterOf(a).picked, shown(a)]).toEqual(["Roadmap [partial]", 2, [1, 3]]);
    await tick(a, ["projects", board.id]);
    expect([options(a, "Project")?.[0], shown(a)]).toEqual(["Roadmap [off]", [3]]);
  });

  it("NXT-12: an issue whose boards GitHub didn't say is hidden by a project filter rather than called on no project", async () => {
    const { a } = await onBoard([false, false]);
    site.breaks.push({ of: site.issues[0], at: "projectItems" });
    await a.refresh();
    await tick(a, ["projects", "noproject"]);
    expect(shown(a)).toEqual([2]);
  });

  it("NXT-03, NXT-09, NXT-12: Clear empties a source, a project and a scope in one go, showing every issue again, also after the next poll", async () => {
    site.org("acme", { fields: [{ name: "Scope", options: [{ name: "ui" }, { name: "api" }] }] });
    const board = site.board("Roadmap", [{ name: "Todo", color: "GRAY" }]);
    site.issue(1, { repo: "me/tool", fields: {}, items: [{ board: board.id, status: "Todo" }] });
    site.issue(2, { fields: { Scope: "api" } });
    const a = await app({ config: { nextUp: { mine: true, orgs: ["acme"], scope: { field: "Scope" } } } });
    await tick(a, ["sources", "org:acme"], ["scopes", "api"], ["projects", "noproject"]);
    expect([shown(a), filterOf(a).picked]).toEqual([[2], 3]);
    a.actions.filterNextUp(a.view(), CLEAR_FILTER);
    await settle();
    await a.poll();
    expect([shown(a), filterOf(a).picked]).toEqual([[1, 2], 0]);
  });

  it("NXT-03, NXT-09: with nothing left, Unclaimed says what narrowed it", async () => {
    site.org("acme", { fields: [{ name: "Scope", options: [{ name: "ui" }, { name: "api" }] }] });
    const board = site.board("Roadmap", [{ name: "Todo", color: "GRAY" }]);
    site.issue(1, { repo: "me/tool", items: [{ board: board.id, status: "Todo" }] });
    site.issue(2, { fields: { Scope: "api" } });
    const a = await app({ config: { nextUp: { mine: true, orgs: ["acme"], scope: { field: "Scope" } } } });
    await tick(a, ["sources", "mine"], ["scopes", "api"]);
    expect(filterOf(a).empty).toBe("No unclaimed issues in these sources and scopes.");
    await tick(a, ["projects", "noproject"]);
    expect(filterOf(a).empty).toBe("No unclaimed issues in these sources and projects and scopes.");
  });
});

describe("Unclaimed by repo", () => {
  const grouped = (a: App) => repoGroups(filterOf(a).shown)?.map((group) => `${group.repo}: ${group.issues.map((one) => one.number).join(",")}`);

  it("NXT-14: groups by repository, the one with the top issue first, each keeping Next up's order, whatever the case of its name", async () => {
    const day = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    site.issue(1, { createdAt: day(9) });
    site.issue(2, { repo: "acme/api", createdAt: day(8) });
    site.issue(3, { repo: "Acme/Shop", createdAt: day(7) });
    site.issue(4, { repo: "acme/web", createdAt: day(6) });
    site.issue(5, { repo: "acme/api", createdAt: day(5) });
    const a = await app({ config: { orgs: ["acme"] } });
    expect(grouped(a)).toEqual(["acme/shop: 1,3", "acme/api: 2,5", "acme/web: 4"]);
  });

  it("NXT-14: with one repository shown there's nothing to group, even when the filter narrowed it down", async () => {
    site.issue(1);
    site.issue(3);
    expect(grouped(await app({ config: { orgs: ["acme"] } }))).toBeUndefined();
    site = gitHub({ now: Date.now });
    site.issue(1);
    site.issue(4, { repo: "me/tool" });
    const a = await app({ config: { nextUp: { mine: true, orgs: ["acme"] } } });
    await tick(a, ["sources", "mine"]);
    expect(grouped(a)).toBeUndefined();
  });
});
