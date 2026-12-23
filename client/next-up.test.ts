import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextUpIssue } from "../shared/attention";
import { nextUpSources } from "../shared/config";
import { shortValue } from "../shared/format";
import { CLEAR_FILTER, type FilterKind, nextUpFilter, repoGroups } from "../shared/next-up-filter";
import { issueModel, paseoAgent, personAt } from "../shared/test-builders";
import type { Issue } from "../server/model";
import { mockAdapter, type MockHas, mockHost } from "../server/mock/source";
import { plugin, settle } from "../server/test-harness";
import type { ConfigStatus } from "../shared/setup";
import { COVERAGE_QUERY_KEY, settingsSaving } from "./settings-save";
import { newIssueStart } from "./starts";
import { type App, type AppOptions, app, nextUp } from "./test-app";

// Next up: open issues to pick up, ranked, filtered and grouped as I choose, claimed, closed or started from the list, and a
// new issue filed from it [NXT-01…NXT-15, ISS-01, ISS-02]. The app runs over a made-up GitHub (`app({ has })`).

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const PRIORITY = ["🌋 P0 Urgent", "🏔 P1 High", "🏝 P3 Low"];
// Issue #`number` in acme/shop, nobody's, 10 days old, with these field values, unless `fields` says otherwise.
const issue = (number: number, values: Record<string, string> = {}, fields: Partial<Issue> = {}): Issue =>
  issueModel(`${fields.repo ?? "acme/shop"}#${number}`, {
    title: `Issue ${number}`,
    createdAt: daysAgo(10),
    defaultBranch: "main",
    fields: Object.entries(values).map(([name, value]) => ({ name, value, options: name === "Priority" ? PRIORITY : undefined })),
    ...fields,
  });
const open = (live: MockHas["live"], options: AppOptions = {}) => app({ has: { live }, ...options });
const numbers = (issues: Pick<NextUpIssue, "number">[]) => issues.map((one) => one.number);

// The filter as Next up makes it from the view, and ticks in its sheet, each saved before the view's polled again.
const filterOf = (a: App) => {
  const view = a.view();
  return nextUpFilter({
    unclaimed: view.unclaimed,
    selected: view.scopes,
    sources: nextUpSources(view.config, view.hosts),
    selectedSources: view.sources,
    projects: view.projects,
    selectedProjects: view.projectFilter,
  });
};
async function tick(a: App, ...taps: [FilterKind, string][]) {
  for (const [kind, id] of taps) {
    a.actions.filterNextUp(a.view(), filterOf(a).toggle(kind, id));
    await settle();
  }
  await a.poll();
}
const shown = (a: App) => numbers(filterOf(a).shown).toSorted((x, y) => x - y);
const options = (a: App, title: string) =>
  filterOf(a)
    .groups.find((group) => group.title === title)
    ?.options.map((option) => `${option.indent ? "  " : ""}${option.label}${option.dim ? " (dim)" : ""}${option.state ? ` [${option.state}]` : ""}`);

describe("what's next", () => {
  it("NXT-01, NXT-02, NXT-06: mine first, then unclaimed by priority, then effort, then age, those without a value last", async () => {
    const config = { nextUp: { effort: { field: "Effort", order: ["Small", "Large"] } } };
    const a = await open(
      {
        assigned: [issue(7)],
        unclaimed: [
          issue(1, { Priority: "🏝 P3 Low", Effort: "🦑 Large (1-2w)" }, { createdAt: daysAgo(50) }),
          issue(2, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, { createdAt: daysAgo(5) }),
          issue(3, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, { createdAt: daysAgo(20) }),
          issue(4, { Priority: "🏔 P1 High", Effort: "🦑 Large (1-2w)" }),
          issue(5),
        ],
      },
      { config },
    );
    expect(numbers(nextUp(a.view()))).toEqual([7, 4, 3, 2, 1, 5]);
  });

  it("NXT-02: each issue's priority ranks by its own org's order, as two orgs may order one field differently", async () => {
    const theirs = issue(2, {}, { repo: "globex/api", fields: [{ name: "Priority", value: "Low", options: ["Low", "High"] }] });
    const a = await open({ unclaimed: [issue(1, { Priority: "🏔 P1 High" }), theirs] });
    expect(numbers(a.view().unclaimed)).toEqual([2, 1]);
  });

  it("NXT-04: until I choose, the fields named priority, effort and scope are used whatever their case; one turned off isn't", async () => {
    const values = { priority: "🏔 P1 High", SCOPE: "Backend", Effort: "Small" };
    const fields = async (config: object) => (await open({ unclaimed: [issue(1, values)] }, { config })).view().unclaimed.map(({ priority, effort, scope }) => [priority, effort, scope]);
    expect(await fields({})).toEqual([["🏔 P1 High", "Small", "Backend"]]);
    expect(await fields({ nextUp: { priority: null, scope: { field: "Effort" } } })).toEqual([[undefined, "Small", "Small"]]);
  });

  it("NXT-04: where Next up looks and the fields it uses are chosen in Settings, and kept after a restart", async () => {
    const a = await open({});
    const at = settingsSaving(a.queryClient, () => a.calls).at({ host: "github.com", provider: "github" });
    await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
    await at.nextUpMine(true);
    await at.addNextUpOrg("acme");
    await at.field("effort", null);
    const again = await plugin({ dir: a.server.dir, adapters: [mockAdapter("github", Date.now, { hosts: [a.github] })] });
    const saved = await again.ask<ConfigStatus>("config.coverage");
    expect([saved.nextUp, saved.fields]).toEqual([{ mine: true, orgs: ["acme"], repos: [], mode: "listed" }, { effort: null }]);
  });

  it("NXT-08, NXT-13: with nothing chosen it looks in my Paseo projects' repositories; with none, it points to Settings", async () => {
    const looks = async (projects: string[]) => {
      const a = await open({ unclaimed: [issue(1), issue(2, {}, { repo: "stranger/app" })] }, { projects });
      // GitHub's search, as far as Next up goes: only where it's told to look.
      const live = a.github.source.live;
      a.github.source.live = async (ask) => {
        const found = await live(ask);
        const unclaimed = found.data.unclaimed.filter((one) => ask.projectRepos.includes(one.repo));
        return { data: { ...found.data, unclaimed }, unclaimedFrom: ask.projectRepos.length ? "projects" : "none" };
      };
      await a.refresh();
      return [numbers(a.view().unclaimed), a.screen().calm.next];
    };
    expect(await looks(["acme/shop"])).toEqual([[1], null]);
    expect(await looks([])).toEqual([[], "setup"]);
  });

  it("NXT-13: an empty Next up is calm only once a refresh confirmed it, not after one that failed", async () => {
    const a = await open({ unclaimed: [issue(1)] });
    expect(a.screen().calm.next).toBeNull();
    a.github.has.live = {};
    a.github.fail();
    await a.refresh();
    expect(a.screen().calm.next).toBeNull();
    await a.refresh();
    expect(a.screen().calm.next).toBe("clear");
  });
});

describe("filtering and grouping", () => {
  it("NXT-03: ticking a scope shows only its issues, remembered by the server; ticking it again shows all", async () => {
    const a = await open({ unclaimed: [issue(1, { Scope: "ui" }), issue(2, { Scope: "api" })] });
    expect(options(a, "Scope")).toEqual(["api", "ui"]);
    await tick(a, ["scopes", "ui"]);
    expect([shown(a), filterOf(a).picked, a.view().scopes]).toEqual([[1], 1, ["ui"]]);
    await tick(a, ["scopes", "ui"]);
    expect(shown(a)).toEqual([1, 2]);
  });

  it("NXT-03, NXT-12: each project lists its statuses in board order under it, then No status, and No project last; ticking it ticks them all", async () => {
    const board = (status?: string) => ({ id: "P1", title: "Roadmap", ...(status ? { status } : {}) });
    const statuses = ["Todo", "Doing", "Done"].map((name) => ({ name, color: "GRAY" as const }));
    const a = await open({ unclaimed: [issue(1, {}, { boards: [board("Doing")] }), issue(2, {}, { boards: [board()] }), issue(3, {}, { boards: [] }), issue(4)], boardStatuses: { P1: statuses } });
    expect(options(a, "Project")).toEqual(["Roadmap [off]", "  Todo (dim)", "  Doing", "  Done (dim)", "  No status", "No project"]);
    await tick(a, ["projects", "P1"]);
    expect([options(a, "Project")?.[0], shown(a)]).toEqual(["Roadmap [on]", [1, 2]]);
    // One whose boards weren't read is hidden by a project filter, rather than called on no project.
    await tick(a, ["projects", "P1"], ["projects", "noproject"]);
    expect(shown(a)).toEqual([3]);
  });

  it("NXT-09: filters by where issues came from only with more than one source, and Clear shows every issue again", async () => {
    const a = await open({ unclaimed: [issue(1, {}, { repo: "me/tool", sources: ["mine"] }), issue(2, {}, { sources: ["org:acme"] })] }, { config: { nextUp: { mine: true, orgs: ["acme"] } } });
    expect(options(a, "Source")).toEqual(["My repos", "acme"]);
    await tick(a, ["sources", "org:acme"]);
    expect(shown(a)).toEqual([2]);
    a.actions.filterNextUp(a.view(), CLEAR_FILTER);
    await settle();
    await a.poll();
    expect(shown(a)).toEqual([1, 2]);
    expect(options(await open({ unclaimed: [issue(1, {}, { sources: ["mine"] })] }, { config: { nextUp: { mine: true } } }), "Source")).toBeUndefined();
  });

  it("NXT-16, NXT-09: a source picked in the filter stops filtering once its host suggests from everything shown, so nothing is hidden by it", async () => {
    const a = await open({ unclaimed: [issue(1, {}, { repo: "me/tool", sources: ["mine"] }), issue(2, {}, { sources: ["org:acme"] })] }, { config: { nextUp: { mine: true, orgs: ["acme"] } } });
    await tick(a, ["sources", "org:acme"]);
    await a.calls.setNextUpMode({ mode: "coverage" });
    await a.poll();
    expect([options(a, "Source"), shown(a)]).toEqual([undefined, [1, 2]]);
  });

  it("NXT-09, SRC-07: a source picked in the filter stops filtering once its host is switched off, so another host's issues still show", async () => {
    const LAB = "git.example.com";
    const lab = mockHost("gitlab", LAB, Date.now, { has: { login: "me", live: { unclaimed: [issue(3, {}, { repo: `${LAB}/ops/app` })] } } });
    const adapters = [mockAdapter("gitlab", Date.now, { hosts: [lab] })];
    const a = await open(
      { unclaimed: [issue(1, {}, { repo: "me/tool", sources: ["mine"] }), issue(2, {}, { sources: ["org:acme"] })] },
      { adapters, config: { nextUp: { mine: true, orgs: ["acme"] } } },
    );
    await tick(a, ["sources", "org:acme"]);
    await a.calls.setHost({ host: "github.com", on: false });
    await a.poll();
    expect(shown(a)).toEqual([3]);
  });

  it("NXT-14: grouped by repository, the one with the top issue first, each in Next up's order, offered only with several repositories", async () => {
    const at = (number: number, repo: string, days: number) => issue(number, {}, { repo, createdAt: daysAgo(days) });
    const a = await open({ unclaimed: [at(1, "acme/shop", 9), at(2, "acme/api", 8), at(3, "acme/shop", 7), at(5, "acme/api", 5)] });
    a.actions.groupNextUp(a.view(), true);
    await settle();
    await a.poll();
    const groups = repoGroups(filterOf(a).shown)?.map((group) => `${group.repo}: ${numbers(group.issues).join(",")}`);
    expect([a.view().unclaimedByRepo, groups]).toEqual([true, ["acme/shop: 1,3", "acme/api: 2,5"]]);
    expect(repoGroups((await open({ unclaimed: [issue(1), issue(3)] })).view().unclaimed)).toBeNull();
  });
});

describe("an issue's card", () => {
  it("NXT-10: its pills drop the value's emoji and note, priority in its org's color or ranked where it colored none, and who's PR closes it", async () => {
    const colored = { name: "Priority", value: "🏔 P1 High", options: PRIORITY, colors: { "🏔 P1 High": "ORANGE" as const } };
    const opened = { openChanges: [{ number: 9, url: "https://github.com/acme/shop/pull/9", author: personAt("alice") }] };
    const a = await open({ unclaimed: [issue(1, {}, { fields: [colored], ...opened }), issue(2, { Priority: "🌋 P0 Urgent", Effort: "🐟 Tiny (< 4h)", Scope: "🔥" })] });
    const [one, two] = a.view().unclaimed.toSorted((x, y) => x.number - y.number);
    expect([one.priorityColor, one.openPrs.map(({ number, author }) => [number, author])]).toEqual(["ORANGE", [[9, "alice"]]]);
    expect([two.priorityColor, two.priorityRank, [two.priority, two.effort, two.scope].map((value) => shortValue(value!))]).toEqual([undefined, 0, ["P0 Urgent", "Tiny", "🔥"]]);
  });

  it("NXT-15: its kind is its type, else its labels, else a Conventional Commit title, and a type it doesn't know is named as it is", async () => {
    const kinds = [
      issue(1, {}, { labels: ["bug"] }),
      issue(2, {}, { type: "Epic" }),
      issue(3, {}, { title: "refactor: old tables", labels: [] }),
      issue(4, {}, { type: "Spike", labels: ["bug"] }),
      issue(5),
    ];
    const a = await open({ unclaimed: kinds });
    expect(Object.fromEntries(a.view().unclaimed.map((one) => [one.number, one.work]))).toEqual({
      1: { name: "bug", kind: "bug" },
      2: { name: "epic", kind: "epic" },
      3: expect.objectContaining({ name: "debt", kind: "debt" }),
      4: { name: "spike" },
      5: undefined,
    });
  });
});

describe("acting on an issue", () => {
  it("NXT-07, ATT-14: Claim makes it mine on GitHub with an Undo row; Undo, like giving it back, makes it unclaimed again", async () => {
    const a = await open({ unclaimed: [issue(11)] });
    await a.tap(() => a.actions.issueActions.onClaim(nextUp(a.view())[0], true));
    expect([numbers(a.view().assigned), a.github.has.live.assigned?.map((one) => one.number), a.undoRows()]).toEqual([[11], [11], ["Claimed #11"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect([numbers(a.view().unclaimed), a.github.has.live.assigned]).toEqual([[11], []]);
    await a.tap(() => a.actions.issueActions.onClaim(nextUp(a.view())[0], true));
    await a.tap(() => a.actions.issueActions.onClaim(nextUp(a.view())[0], false));
    expect(numbers(a.view().unclaimed)).toEqual([11]);
  });

  it("NXT-05: Claim & investigate assigns it, then starts a session on a branch named for it off its default branch", async () => {
    const a = await open({ unclaimed: [issue(11, {}, { title: "Export fails" })] });
    await a.listSessions();
    await a.tap(() => a.actions.issueActions.onStart(nextUp(a.view())[0], true));
    expect(numbers(a.view().assigned)).toEqual([11]);
    expect(a.paseo.workspaces.map((workspace) => workspace.source)).toEqual([expect.objectContaining({ action: "branch-off", baseBranch: "main", branchName: "issue-11-export-fails" })]);
    expect(a.sessions().map(({ itemKey }) => itemKey)).toEqual(["acme/shop#11"]);
  });

  it("NXT-11, ATT-14: closing as not planned, with my comment, closes it so and it leaves Next up; Undo reopens it", async () => {
    const a = await open({ assigned: [issue(11)] });
    const sent: unknown[] = [];
    const close = a.github.source.closeIssue!;
    a.github.source.closeIssue = async (target, reason, comment) => (sent.push([reason, comment]), close(target, reason, comment));
    await a.tap(() => a.actions.issueActions.onCloseIssue(nextUp(a.view())[0], "not_planned", "Covered by #3"));
    expect([sent, nextUp(a.view()), a.undoRows()]).toEqual([[["not_planned", "Covered by #3"]], [], ["Closed #11 as not planned"]]);
    await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
    expect(numbers(nextUp(a.view()))).toEqual([11]);
  });
});

describe("a new issue", () => {
  const filed = async (a: App, repo = "acme/shop", more: Partial<Parameters<typeof newIssueStart>[2]> = {}) => {
    const started = await a.actions.startElsewhere(
      newIssueStart(a.paseo.api as never, a.calls, {
        view: a.view(),
        repo,
        codeRepo: "acme/shop",
        checkout: { repo: "acme/shop", projectId: "project-acme/shop", rootPath: "/src/acme/shop" },
        message: "Export fails\non empty months",
        profile: null,
        request: {},
        from: null,
        withContext: true,
        ...more,
      }),
    );
    expect(started).toBe(true);
    return a.paseo.agents.at(-1)!;
  };

  it("ISS-01: is offered in the repositories I cover and my projects', and starts in my checkout from my words, following the repository's templates", async () => {
    const a = await open({}, { config: { orgs: ["acme"], repos: ["solo/tool"] }, projects: ["acme/api", "other/thing"] });
    expect(a.view().newIssue.repos).toEqual(["acme/api", "solo/tool"]);
    const agent = await filed(a);
    expect(a.paseo.workspaces.find((workspace) => workspace.id === agent.workspaceId)?.workspaceDirectory).toBe("/src/acme/shop");
    for (const said of ["> Export fails\n> on empty months", "You are in my checkout of acme/shop", ".github/ISSUE_TEMPLATE/", "Post it / Change something / Cancel"])
      expect(agent.prompt).toContain(said);
    expect([a.view().newIssue.repo, (await filed(a, "acme/issues")).prompt]).toEqual(["acme/shop", expect.stringContaining("where acme/issues's code lives")]);
  });

  it("ISS-01: from a session, it's told which session, where, and its last words", async () => {
    const a = await open({});
    a.paseo.agents.push({ ...paseoAgent("s1", { title: "Export flow" }), prompt: "December is missing" });
    const from = { projectId: "project-acme/shop", name: "wt-export", directory: "/src/wt-export", branch: "fix-export" };
    const { prompt } = await filed(a, "acme/shop", { request: { agentId: "s1", workspaceId: "w0" }, from });
    expect(prompt).toMatch(/"Export flow" in wt-export on branch fix-export[^]*December is missing/);
  });

  it("ISS-02: the agent looks for a likely duplicate first, and lets me file anyway, comment there or cancel", async () => {
    const { prompt } = await filed(await open({}));
    expect(prompt).toContain("File anyway / Comment there instead / Cancel");
  });
});
