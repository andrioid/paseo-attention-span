import { me as tangledMe, repo as tangledRepo, tangled, ticket } from "../server/tangled/fake";
import { tangledSite } from "../server/tangled/source";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Item, itemSessions } from "../shared/attention";
import { sheetPlan } from "../shared/item-view";
import { changeModel, conversationModel, endedModel, issueModel, mergedChangeModel, messageModel, paseoAgent, paseoWorkspace, personAt, startedAgent } from "../shared/test-builders";
import type { Change } from "../server/model";
import { mockAdapter, type MockHas, mockHost } from "../server/mock/source";
import { plugin } from "../server/test-harness";
import type { ConfigStatus } from "../shared/setup";
import { COVERAGE_QUERY_KEY, settingsSaving } from "./settings-save";
import { type App, type AppOptions, app, card, nextUp } from "./test-app";

// Starting, finding and naming an item's Paseo sessions [SES-01…SES-11], in the app over a made-up GitHub and Paseo.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const key = (number: number) => `acme/shop#${number}`;
const [me, alice] = [personAt("me"), personAt("alice")];
const pr = (number: number, fields: Partial<Change> = {}) => changeModel(key(number), me, { title: `PR ${number}`, head: `b${number}`, decision: "undecided", ...fields });
const review = (number: number, fields: Partial<Change> = {}) => pr(number, { author: alice, ...fields });
const issue50 = { key: key(50), repo: "acme/shop", number: 50, title: "Issue 50", url: "u50" };
const on = (a: App) => a.actions.itemActions(a.view(), a.sessions());
const started = (a: App) => a.paseo.agents.at(-1)!;
// The app with these lists, and Paseo's sessions listed.
async function open(live: MockHas["live"], options: AppOptions = {}) {
  const a = await app({ has: { live }, ...options });
  await a.listSessions();
  return a;
}
// Starts `action` on card #`number`, as its sheet's line does.
const act = async (a: App, number: number, action: "fix" | "review" | "address") => a.tap(() => on(a).act(card(a.view(), number)!, action));
// The card's sheet, a session's line naming it.
const sheet = (a: App, item: Item) =>
  sheetPlan(item, itemSessions(a.sessions(), item), a.view()).map((step) =>
    step.kind === "session" ? `${step.label} (${step.agent.id})` : step.kind === "ask" ? `${step.label}…` : step.kind === "start" && step.any ? "start another" : step.kind,
  );

describe("starting a session", () => {
  it("SES-01, SES-10, SES-03: Review checks the PR out in a worktree of my checkout, leaves me here saying so, and the card then offers it", async () => {
    const a = await open({ reviews: [review(9)] });
    await act(a, 9, "review");
    expect(a.paseo.workspaces.map(({ source }) => source)).toEqual([expect.objectContaining({ cwd: "/src/acme/shop", action: "checkout", checkoutSource: expect.objectContaining({ number: 9 }) })]);
    expect([a.opened, a.said(), sheet(a, card(a.view(), 9)!)]).toEqual([[], ["Session started on #9"], ["Review (a2)", "github", "start another", "dismiss"]]);
  });

  it("SES-01, SES-06: the profile config.json names for the action, else its default; without any, the first ready provider; none ready starts nothing", async () => {
    const agentOf = async (options: AppOptions, set: (a: App) => void = () => {}) => {
      const a = await open({ reviews: [review(9)] }, options);
      if (options.config) a.paseo.profiles.push({ id: "p1", name: "Review", provider: "claude", modeId: "plan" }, { id: "p2", name: "Deep", provider: "claude", model: "sonnet" });
      set(a);
      await act(a, 9, "review");
      return a.errors()[0] ?? a.paseo.agents.at(-1)?.config;
    };
    expect(await agentOf({ config: { profiles: { review: "Review", default: "Deep" } } })).toMatchObject({ provider: "claude/opus", modeId: "plan" });
    expect(await agentOf({ config: { profiles: { default: "Deep" } } })).toMatchObject({ provider: "claude/sonnet" });
    const gemini = { provider: "gemini", label: "Gemini", status: "ready", enabled: true, models: [{ id: "flash" }, { id: "pro", isDefault: true }] };
    expect(await agentOf({}, (a) => a.paseo.providers.splice(0, 1, { ...a.paseo.providers[0], status: "loading" }, gemini))).toMatchObject({ provider: "gemini/pro" });
    expect(await agentOf({}, (a) => void (a.paseo.providers.length = 0))).toBe("Starting the session failed: No agent provider is ready on this host.");
  });

  it("SES-02: what I choose before it starts wins: my prompt, a profile, and a workspace already on the branch", async () => {
    const a = await open({ reviews: [review(9)] });
    a.paseo.profiles.push({ id: "p2", name: "Deep", provider: "claude", model: "sonnet" });
    a.paseo.workspaces.push(paseoWorkspace("w0", "b9"));
    const item = card(a.view(), 9)!;
    const checkout = { repo: "acme/shop", project: { repo: "acme/shop", projectId: "project-acme/shop", rootPath: "/src/acme/shop" } };
    await a.actions.startWithChoice({ itemKey: item.key, title: "Review", kind: "review", target: item.target }, { prompt: "Only the tests, please.", checkout, profileId: "p2", workspaceId: "w0" });
    expect([a.paseo.workspaces.length, started(a).workspaceId, started(a).prompt, started(a).config?.provider]).toEqual([1, "w0", "Only the tests, please.", "claude/sonnet"]);
  });

  it("SES-04, SAFE-01: a session is told the item's context from its host: Fix CI the failing log, Address the unresolved threads, Review never to post", async () => {
    const asked = { decision: "changes_requested" as const, reviews: [{ by: alice, state: "changes_requested" as const, at: "2026-11-01T00:00:00Z" }] };
    const a = await open({ mine: [pr(5, { checks: "failing" }), pr(6, asked)], reviews: [review(9)] });
    const thread = { place: "src/tax.ts:3", resolved: false, remarks: [{ by: "alice", body: "Round half up here" }], more: 0 };
    a.github.source.sessionContext = async (_kind, { url }) => ({
      provider: "github",
      url,
      checks: { heading: "Failing", failed: [{ name: "lint" }], logs: [{ heading: "lint", text: "Error: expected 2, got 3" }] },
      feedback: { reviews: [], threads: [thread], moreThreads: false, unread: [] },
    });
    const told = async (number: number, action: "fix" | "address" | "review") => (await act(a, number, action), started(a).prompt!);
    expect(await told(5, "fix")).toEqual(expect.stringMatching(/acme\/shop#5[^]*Error: expected 2, got 3/));
    const address = await told(6, "address");
    expect(["src/tax.ts:3\n  @alice: Round half up here", "Commit, but don't push.", "Do not reply on GitHub."].filter((line) => !address.includes(line))).toEqual([]);
    const reviewing = await told(9, "review");
    expect([reviewing.includes("Do not post anything to GitHub."), reviewing.includes("{{")]).toEqual([true, false]);
  });

  // Starts what the sheet's Start a session… line starts on card #`number`, as its options sheet does.
  const startFromSheet = async (a: App, number: number) => {
    const item = card(a.view(), number)!;
    const start = sheetPlan(item, [], a.view()).find((step) => step.kind === "start");
    const checkout = { repo: "acme/shop", project: { repo: "acme/shop", projectId: "project-acme/shop", rootPath: "/src/acme/shop" } };
    if (start?.kind === "start") await a.actions.startWithChoice({ itemKey: item.key, title: "Start session", kind: start.session, target: item.target }, { prompt: "Go", checkout });
    return started(a);
  };

  it("SES-01, SES-09: Start a session… fixes my own PR, named as my work; anyone else's, or one only a mention brought, is a review", async () => {
    const mention = conversationModel(key(7), alice, [messageModel(alice, "@me which one?", new Date().toISOString())], { kind: "pr", title: "PR 7" });
    const a = await open({ mine: [pr(5)], reviews: [review(9)], mentions: [mention] });
    const titles = [];
    for (const number of [5, 9, 7]) titles.push((await startFromSheet(a, number)).title);
    expect(titles).toEqual(["PR 5: PR 5", "Review PR 9: PR 9", "Review PR 7: PR 7"]);
  });

  it("SES-01, SES-06: Fix my PR takes the default profile, not Review's", async () => {
    const a = await open({ mine: [pr(5)] }, { config: { profiles: { review: "Review", default: "Deep" } } });
    a.paseo.profiles.push({ id: "p1", name: "Review", provider: "claude", modeId: "plan" }, { id: "p2", name: "Deep", provider: "claude", model: "sonnet" });
    expect((await startFromSheet(a, 5)).config).toMatchObject({ provider: "claude/sonnet" });
  });

  it("SES-01: a session is given its profile's system prompt and provider options", async () => {
    const a = await open({ reviews: [review(9)] }, { config: { profiles: { review: "Reviewer" } } });
    a.paseo.profiles.push({ id: "p1", name: "Reviewer", provider: "claude", options: { fast_mode: true }, systemPrompt: "Give each finding its severity." });
    await act(a, 9, "review");
    expect(started(a).config).toMatchObject({ options: { fast_mode: true }, systemPrompt: "Give each finding its severity." });
  });

  it("SES-01: Settings picks the profile for reviews and for everything else, by id, and it's kept after a restart", async () => {
    const a = await open({ mine: [pr(5)], reviews: [review(9)] });
    a.paseo.profiles.push({ id: "p1", name: "Sol", provider: "claude", modeId: "plan" }, { id: "p2", name: "Fable", provider: "claude", model: "sonnet" });
    const save = settingsSaving(a.queryClient, () => a.calls);
    await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
    await save.profile("review", "p1");
    await save.profile("default", "p2");
    await a.poll();
    a.paseo.profiles[1].name = "Fable 2";
    await act(a, 9, "review");
    const reviewing = started(a).config;
    expect([reviewing, (await startFromSheet(a, 5)).config]).toEqual([expect.objectContaining({ provider: "claude/opus", modeId: "plan" }), expect.objectContaining({ provider: "claude/sonnet" })]);
    const again = await plugin({ dir: a.server.dir, adapters: [mockAdapter("github", Date.now, { hosts: [a.github] })] });
    expect((await again.ask<ConfigStatus>("config.coverage")).profiles).toEqual({ review: "p1", default: "p2" });
  });

  it("SES-01: switching Another for reviews off leaves reviews to the Agent profile, after a restart too", async () => {
    const a = await open({ reviews: [review(9)] });
    a.paseo.profiles.push({ id: "p1", name: "Sol", provider: "claude", modeId: "plan" }, { id: "p2", name: "Fable", provider: "claude", model: "sonnet" });
    const save = settingsSaving(a.queryClient, () => a.calls);
    await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
    await save.profile("review", "p1");
    await save.profile("default", "p2");
    await save.profile("review", null);
    await a.poll();
    await act(a, 9, "review");
    const again = await plugin({ dir: a.server.dir, adapters: [mockAdapter("github", Date.now, { hosts: [a.github] })] });
    expect([started(a).config?.provider, (await again.ask<ConfigStatus>("config.coverage")).profiles]).toEqual(["claude/sonnet", { default: "p2" }]);
  });

  it("SES-01, SES-06: reviews without a profile of their own use everything else's; Paseo's default is picked back, named with its model", async () => {
    const a = await open({ reviews: [review(9)] });
    a.paseo.profiles.push({ id: "p2", name: "Fable", provider: "claude", model: "sonnet" });
    const save = settingsSaving(a.queryClient, () => a.calls);
    await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
    await save.profile("default", "p2");
    await a.poll();
    await act(a, 9, "review");
    await save.profile("default", null);
    await a.poll();
    await a.tap(() => on(a).act(card(a.view(), 9)!, "review"));
    expect([a.paseo.agents.map(({ config }) => config?.provider), (await a.calls.agentChoices({})).paseoDefault]).toEqual([["claude/sonnet", "claude/opus"], "Paseo default (Claude, opus)"]);
  });

  it("SES-06: a profile is used only when it's picked, never for its name, and one that's gone leaves Paseo's default", async () => {
    const agentOf = async (config: object) => {
      const a = await open({ reviews: [review(9)] }, { config });
      a.paseo.profiles.push({ id: "p1", name: "review", provider: "claude", modeId: "plan" }, { id: "p2", name: "default", provider: "claude", model: "sonnet" });
      await act(a, 9, "review");
      return started(a).config;
    };
    expect(await agentOf({})).toEqual({ provider: "claude/opus" });
    expect(await agentOf({ profiles: { review: "p9", default: "p8" } })).toEqual({ provider: "claude/opus" });
  });

  it("SES-03: a Fix my PR session's line on its card continues it", async () => {
    const a = await open({ mine: [pr(5)] });
    const { id } = await startFromSheet(a, 5);
    await a.listSessions();
    expect(sheet(a, card(a.view(), 5)!)[0]).toBe(`Continue session (${id})`);
  });

  it("SES-05: a PR starts in the project whose remote is its repository, however Paseo spelled it; with none, it says so and starts nothing", async () => {
    const a = await open({ reviews: [review(9), changeModel("acme/web#4", alice)] });
    a.paseo.api.projects.list = async () => ({ projects: [{ projectId: "p", projectKey: "remote:ssh.github.com/Acme/Shop", projectRootPath: "/src/shop" }] });
    await act(a, 9, "review");
    await a.tap(() => on(a).act(card(a.view(), 4)!, "review"));
    expect([a.paseo.workspaces.map(({ source }) => source?.kind === "worktree" && source.cwd), a.errors()]).toEqual([
      ["/src/shop"],
      ["Starting the session failed: No Paseo project has acme/web as its GitHub remote. Add the repository as a project first."],
    ]);
  });

  it("SES-07: an issue whose code no project has asks where it lives before claiming it, remembers that, and starts there off its default branch", async () => {
    const unclaimed = [issueModel("acme/issues#11", { title: "Export fails" }), issueModel("acme/issues#12", { title: "Rates" })];
    const a = await open({ unclaimed }, { config: { nextUp: { repos: ["acme/issues"] } } });
    a.github.source.defaultBranch = async () => "trunk";
    const start = (n: number) =>
      a.actions.issueActions.onStart(
        nextUp(a.view()).find((one) => one.number === n)!,
        true,
      );
    start(11);
    await vi.waitFor(() => expect(a.actions.state().placing?.missing).toBe("acme/issues"));
    expect([a.github.has.live.assigned ?? [], a.paseo.workspaces]).toEqual([[], []]);
    await a.tap(() => a.actions.place("acme/shop"));
    await a.tap(() => start(12));
    expect(a.paseo.workspaces.map(({ source }) => source?.kind === "worktree" && [source.cwd, source.baseBranch, source.branchName])).toEqual([
      ["/src/acme/shop", "trunk", "issue-11-export-fails"],
      ["/src/acme/shop", "trunk", "issue-12-rates"],
    ]);
  });

  describe("an issue whose code lives in several repositories", () => {
    const unclaimed = [issueModel("acme/issues#11", { title: "Export fails" }), issueModel("acme/issues#12", { title: "Rates" })];
    const projects = ["acme/shop", "acme/web", "acme/api"];
    const openOn = (codeRepos: Record<string, string | string[]>) => open({ unclaimed }, { projects, config: { nextUp: { repos: ["acme/issues"] }, codeRepos } });
    const startOn = (a: App, n: number) =>
      a.actions.issueActions.onStart(
        nextUp(a.view()).find((one) => one.number === n)!,
        false,
      );
    const cwds = (a: App) => a.paseo.workspaces.flatMap(({ archivedAt, source }) => (!archivedAt && source?.kind === "worktree" ? [source.cwd] : []));
    const saved = async (a: App) => (await a.calls.getCoverage({})).codeRepos?.["acme/issues"];

    it("SES-07: with one known it goes straight there; with several it asks, starts where I pick, and keeps them all in the order added", async () => {
      const one = await openOn({ "acme/issues": "acme/shop" });
      await one.tap(() => startOn(one, 11));
      expect([one.actions.state().placing, cwds(one)]).toEqual([null, ["/src/acme/shop"]]);

      const a = await openOn({ "acme/issues": ["acme/shop", "acme/web"] });
      startOn(a, 11);
      await vi.waitFor(() => expect(a.actions.state().placing?.saved).toEqual(["acme/shop", "acme/web"]));
      expect(cwds(a)).toEqual([]);
      await a.tap(() => a.actions.place("acme/web"));
      startOn(a, 12);
      await vi.waitFor(() => expect(a.actions.state().placing).not.toBeNull());
      await a.tap(() => a.actions.place("acme/api"));
      expect([cwds(a), await saved(a)]).toEqual([
        ["/src/acme/web", "/src/acme/api"],
        ["acme/shop", "acme/web", "acme/api"],
      ]);
    });

    it("SES-14: a start that went to the one known repository can move: Change repo puts the new session and worktree away and asks where", async () => {
      const a = await openOn({ "acme/issues": ["acme/shop"] });
      await a.tap(() => startOn(a, 11));
      const row = a.actions.state().undoable[0];
      expect([row.text, row.label]).toEqual(["Started in acme/shop", "Change repo"]);
      await a.tap(() => a.actions.undo(row));
      expect([a.paseo.agents.every((agent) => agent.archivedAt), cwds(a), a.actions.state().placing?.saved]).toEqual([true, [], ["acme/shop"]]);
      await a.tap(() => a.actions.place("acme/web"));
      expect([cwds(a), await saved(a)]).toEqual([["/src/acme/web"], ["acme/shop", "acme/web"]]);
    });

    it("SES-14, NAV-10: Change repo on a sidebar start moves only the new session and keeps my prompt and profile", async () => {
      const a = await open({ assigned: [unclaimed[0]] }, { projects, config: { codeRepos: { "acme/issues": ["acme/shop"] } } });
      a.paseo.workspaces.push({ id: "original-space", workspaceKind: "directory", name: "Investigate export" });
      a.paseo.agents.push({ ...startedAgent("original", "acme/issues#11", "start", { title: "Investigate export" }), workspaceId: "original-space" });
      a.paseo.profiles.push({ id: "deep", name: "Deep", provider: "claude", model: "sonnet" });
      await a.listSessions();
      await a.startAnotherFromSidebar("original", "acme/shop", "Focus on the CSV parser.", "deep");
      expect(cwds(a)).toEqual(["/src/acme/shop"]);
      const sidebar = a.sidebarActions;
      const change = sidebar.state().undoable.find((row) => row.label === "Change repo");
      expect(change?.text).toBe("Started in acme/shop");
      await a.tap(() => sidebar.undo(change!), sidebar);
      expect(sidebar.state().placing?.saved).toEqual(["acme/shop"]);
      await a.tap(() => sidebar.place("acme/web"), sidebar);
      expect(cwds(a)).toEqual(["/src/acme/web"]);
      expect(a.sidebar().map((row) => row.title)).toContain("Investigate export");
      expect(started(a)).toMatchObject({ prompt: "Focus on the CSV parser.", config: { provider: "claude/sonnet" } });
    });

    it("SES-14, ATT-22: Change repo stops the new session, and a worktree it already changed stays in Wrap up, saying so", async () => {
      const a = await openOn({ "acme/issues": ["acme/shop"] });
      await a.tap(() => startOn(a, 11));
      const made = a.paseo.workspaces.at(-1)!;
      made.gitRuntime!.isDirty = true;
      // Others listed before it, so it's on a later page of Paseo's list.
      a.paseo.workspaces.unshift(...[1, 2, 3].map((n) => ({ ...made, id: `other-${n}`, gitRuntime: { ...made.gitRuntime! } })));
      await a.tap(() => a.actions.undo(a.actions.state().undoable[0]));
      expect([
        a.paseo.agents.every((agent) => agent.archivedAt),
        !made.archivedAt,
        a.view().kept?.map(({ itemKey, reason }) => [itemKey, reason]),
        a.said().filter((text) => text.startsWith("Kept")).length,
        a.actions.state().placing?.saved,
      ]).toEqual([true, true, [["acme/issues#11", "unsaved"]], 1, ["acme/shop"]]);
    });

    it("SES-15: a second session on an issue, in another repository, is told about the first and where it works", async () => {
      const a = await openOn({ "acme/issues": ["acme/shop", "acme/web"] });
      startOn(a, 11);
      await vi.waitFor(() => expect(a.actions.state().placing).not.toBeNull());
      await a.tap(() => a.actions.place("acme/shop"));
      await a.listSessions();
      startOn(a, 11);
      await vi.waitFor(() => expect(a.actions.state().placing).not.toBeNull());
      await a.tap(() => a.actions.place("acme/web"));
      expect(started(a).prompt).toContain(`Other sessions work on this issue too: "${a.paseo.agents[0].title}" in acme/shop.`);
      expect(a.paseo.agents[0].prompt).not.toContain("Other sessions");
    });
  });

  it("SES-07, SRC-07: an issue's one saved code repository on a host that's switched off isn't gone to: it asks, and keeps it saved", async () => {
    const unclaimed = [issueModel("acme/issues#11", { title: "Export fails" })];
    const lab = mockHost("gitlab", "gitlab.com", Date.now, { has: {} });
    const adapters = [mockAdapter("gitlab", Date.now, { hosts: [lab] })];
    const config = { nextUp: { repos: ["acme/issues"] }, codeRepos: { "acme/issues": ["gitlab.com/acme/api"] } };
    const a = await open({ unclaimed }, { projects: ["gitlab.com/acme/api", "acme/shop"], adapters, config });
    await a.calls.setHost({ host: "gitlab.com", on: false });
    await a.refresh();
    await a.tap(() => a.actions.issueActions.onStart(nextUp(a.view())[0], false));
    expect([a.errors(), a.paseo.agents.length, a.actions.state().placing?.saved]).toEqual([[], 0, ["gitlab.com/acme/api"]]);
  });

  it("SES-15, ATT-20: repositories with one path on two hosts are told apart by host where a session is named", async () => {
    const unclaimed = [issueModel("acme/issues#11", { title: "Export fails" })];
    const twins = ["acme/api", "gitlab.com/acme/api"];
    const lab = mockHost("gitlab", "gitlab.com", Date.now, { has: {} });
    const adapters = [mockAdapter("gitlab", Date.now, { hosts: [lab] })];
    const a = await open({ unclaimed }, { projects: twins, adapters, config: { nextUp: { repos: ["acme/issues"] }, codeRepos: { "acme/issues": twins } } });
    for (const repo of twins) {
      a.actions.issueActions.onStart(nextUp(a.view())[0], false);
      await vi.waitFor(() => expect(a.actions.state().placing).not.toBeNull());
      await a.tap(() => a.actions.place(repo));
      await a.listSessions();
    }
    expect(started(a).prompt).toContain(`"${a.paseo.agents[0].title}" in acme/api · github.com.`);
  });

  it("SES-13: the repositories an issue source's code may live in are suggested from the pull requests made for its issues, saying which", async () => {
    const issue = { key: "acme/issues#7", repo: "acme/issues", number: 7, title: "Export", url: "u7" };
    const a = await open({ mine: [changeModel("acme/web#3", me, { title: "Fix export", head: "b3", linkedIssues: [issue] })] }, { config: { codeRepos: { "acme/issues": "acme/shop" } } });
    const { suggestions } = await a.calls.codeRepoSuggestions({ source: "acme/issues" });
    expect(suggestions.map(({ repo, change, issue }) => [repo, change.number, issue])).toEqual([["acme/web", 3, "#7"]]);
    expect((await a.calls.codeRepoSuggestions({ source: "acme/web" })).suggestions).toEqual([]);
  });

  it("SES-09: a review's session is named for the PR it reviews; my own work by its item alone, within 120 characters", async () => {
    const a = await open({ mine: [pr(5, { title: "x".repeat(200), checks: "failing" })], reviews: [review(9)] });
    await act(a, 9, "review");
    await act(a, 5, "fix");
    expect(a.paseo.agents.map(({ title }) => title)).toEqual(["Review PR 9: PR 9", `PR 5: ${"x".repeat(114)}`]);
  });
});

describe("finding an item's sessions", () => {
  const agent = (id: string, workspaceId: string) => paseoAgent(id, { workspaceId, updatedAt: "2026-11-02T00:00:00Z" });
  const linkedTo = (number: number) => ({ githubRuntime: { pullRequest: { url: `https://github.com/acme/shop/pull/${number}`, number } } });

  it("SES-03: an issue's card offers a session started on a PR under it, those none of its actions would start leading as what started them", async () => {
    const a = await open({ mine: [pr(1, { linkedIssues: [issue50], checks: "failing" })] });
    a.paseo.agents.push(startedAgent("s1", key(1), "fix"), startedAgent("s0", key(50), "start"));
    await a.listSessions();
    expect(sheet(a, card(a.view(), 50)!).slice(0, 2)).toEqual(["Continue session (s0)", "Fix CI (s1)"]);
  });

  it("SES-08: a session I started elsewhere is on the PR Paseo linked its workspace to, and a new chat in a session's worktree is on that session's item", async () => {
    const a = await open({ mine: [pr(1), pr(2)], reviews: [review(9)] });
    a.paseo.workspaces.push(paseoWorkspace("w1", "x", linkedTo(9)), paseoWorkspace("w2", "y"));
    a.paseo.agents.push(agent("outside", "w1"), startedAgent("s", key(1), "fix", { workspaceId: "w2" }), agent("chat", "w2"));
    await a.listSessions();
    const ids = (number: number) => itemSessions(a.sessions(), card(a.view(), number)!).map(({ id }) => id);
    expect([ids(9), ids(1).toSorted(), ids(2)]).toEqual([["outside"], ["chat", "s"], []]);
    expect(sheet(a, card(a.view(), 9)!)[0]).toBe("Continue session (outside)");
  });

  it("SES-08: a worktree on the branch of my merged PR is that PR's, in Wrap up, the latest merge winning; a local checkout isn't", async () => {
    const at = (n: number) => new Date(Date.now() - (10 - n) * 60_000).toISOString();
    const [ended, merged] = [(n: number) => endedModel(key(n), me, { head: "fix-1", mergedAt: at(n) }), (n: number) => mergedChangeModel(key(n), at(n), { head: "fix-1", mergedBy: me })];
    const a = await app({ has: { live: { ended: [ended(5), ended(9)] }, history: { merged: [merged(9), merged(5)] } } });
    a.paseo.workspaces.push(paseoWorkspace("w1", "fix-1"), paseoWorkspace("w2", "fix-1", { workspaceKind: "local_checkout" }));
    a.paseo.agents.push(agent("a", "w1"), agent("b", "w2"));
    await a.listSessions();
    expect(a.wrap().map((row) => [row.number, row.wrap.sessions.map(({ id }) => id)])).toEqual([[9, ["a"]]]);
  });
});

describe("In progress", () => {
  const begun = (a: App, number: number, fields = {}) => a.paseo.agents.push(startedAgent(`s${number}`, key(number), "start", fields));
  const inProgress = (a: App) => a.screen().started.map((one) => [one.key, one.needsMe]);

  it("SES-11: an issue I started leaves Next up for In progress, counted in Doing only while its session waits on me", async () => {
    const a = await open({ assigned: [issueModel(key(5)), issueModel(key(6))] });
    const count = a.screen().counts.doing;
    begun(a, 5, { status: "running" });
    await a.listSessions();
    expect([inProgress(a), a.screen().counts.doing, a.screen().counts.next]).toEqual([[[key(5), false]], count, 1]);
    a.paseo.agents[0].requiresAttention = true;
    await a.listSessions();
    expect([inProgress(a), a.screen().counts.doing]).toEqual([[[key(5), true]], count + 1]);
  });

  // My follow-up on my issue #5, assigned to me, asking alice; or with her answer after it.
  const alice = personAt("alice");
  const followUp = (...answer: string[]) =>
    conversationModel(key(5), me, [
      messageModel(me, "@alice which shops?", new Date(Date.now() - 3_600_000).toISOString(), { tags: [alice] }),
      ...answer.map((body) => messageModel(alice, body, new Date().toISOString())),
    ]);
  const waitsOn = (a: App) => a.view().waiting.map((group) => [group.who?.login ?? null, group.items.map((item) => item.number)]);
  const marked = (a: App) => nextUp(a.view()).map((issue) => [issue.number, issue.waitingOn?.map((who) => who.login) ?? null]);

  it("NXT-06, WAI-01: an assigned issue I asked a follow-up on is in Waiting and in Next up, after the ones I can start, saying whom it waits on", async () => {
    const a = await open({ assigned: [issueModel(key(5), { createdAt: "2026-10-01T00:00:00Z" }), issueModel(key(6))], involved: [followUp()] });
    expect([marked(a), waitsOn(a)]).toEqual([
      [
        [6, null],
        [5, ["alice"]],
      ],
      [["alice", [5]]],
    ]);
  });

  it("NXT-06: once it's answered it stays in Next up, no longer waiting, with the answer in Doing", async () => {
    const a = await open({ assigned: [issueModel(key(5))], involved: [followUp("Only the Danish one")] });
    expect([marked(a), card(a.view(), 5)?.section]).toEqual([[[5, null]], "answered"]);
  });

  it("NXT-06: dismissing its card in Waiting leaves it in Next up, no longer saying it waits", async () => {
    const a = await open({ assigned: [issueModel(key(5))], involved: [followUp()] });
    await a.tap(() => on(a).dismiss(card(a.view(), 5)!));
    expect([marked(a), waitsOn(a)]).toEqual([[[5, null]], []]);
  });

  it("SES-11, SES-12, ATT-25: started, it's In progress and still in Waiting; its footer says In progress, and it's in what I'm up to", async () => {
    const a = await open({ assigned: [issueModel(key(5), { title: "Issue 5", url: "u5" })], involved: [followUp()] });
    begun(a, 5);
    await a.listSessions();
    expect([inProgress(a), a.screen().started[0].issue?.waitingOn?.map((who) => who.login), waitsOn(a), a.screen().counts.next]).toEqual([[[key(5), false]], ["alice"], [["alice", [5]]], 0]);
    expect([a.footer("s5")?.status, a.footer("s5")?.muted, a.screen().upTo.text]).toEqual(["In progress", false, "- [Issue 5](u5)"]);
  });

  it("SES-11: once a card of its own shows the issue, like a PR that closes it, it's there instead; archiving its last session ends it", async () => {
    const a = await open({ assigned: [issueModel(key(50)), issueModel(key(6))] });
    begun(a, 50);
    begun(a, 6);
    a.github.has.live.mine = [pr(1, { linkedIssues: [issue50] })];
    await a.refresh();
    await a.listSessions();
    expect(inProgress(a)).toEqual([[key(6), false]]);
    a.paseo.agents.at(-1)!.archivedAt = "2026-11-02T00:00:00Z";
    await a.listSessions();
    expect(inProgress(a)).toEqual([]);
  });
});

it("SES-01, SRC-04: Fix CI stops when a new round replaces a same-repository Tangled pull before checkout", async () => {
  const change = ticket(51, "pull", tangledMe);
  change.status = "failed";
  const { run } = tangled([change]);
  const a = await open({}, { projects: [tangledRepo], adapters: [tangledSite(run)] });
  change.round = "replacement";
  await act(a, 51, "fix");
  expect(a.errors()[0]).toMatch(/different round/);
  expect(a.paseo.agents).toEqual([]);
});
