import { describe, expect, it } from "vitest";
import { type AttentionView, type Item, sessionTitle } from "../shared/attention";
import { AttentionConfig, SessionKind } from "../shared/config";
import { fixtureEntries } from "../shared/fixture-sessions";
import { closedBranches } from "../shared/linked-sessions";
import { sessionsFrom } from "../shared/item-sessions";
import { renderPrompt } from "../shared/prompts";
import { paseoAgent, paseoWorkspace, startedAgent } from "../shared/test-builders";
import { type Gh, type GitHub, gitHub } from "./fetch";
import { fixture, fixtureChanges, fixtureGotIt, fixtureSource, fixtureView, REPO } from "./fixture";
import { gitHubSource } from "./github-source";
import { AttentionService } from "./service";
import stateBefore from "./golden/state-before.json";
import type { Source } from "./source";
import { State, type Store } from "./store";

// GitHub as it was before the models became provider-neutral (#81): the same payloads must give the same screens, prompts,
// saved state and request load. The golden files were written by the code before that; a change to one is a change users see.

const START = Date.parse("2026-11-14T12:00:00Z");
const golden = (name: string) => `./golden/${name}.json`;
const json = (value: unknown) => `${JSON.stringify(value, null, 1)}\n`;
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

function run({ config = {}, state = {}, github, others = [] }: { config?: Record<string, unknown>; state?: unknown; github?: GitHub; others?: Source[] }) {
  let now = START;
  let timers: { at: number; run: () => void }[] = [];
  let saved: State | undefined;
  const store = {
    moveOldFiles: async () => {},
    loadConfig: async () => AttentionConfig.parse(config),
    loadState: async () => State.parse(state),
    saveState: async (next: State) => void (saved = structuredClone(next)),
  } as Partial<Store> as Store;
  const answers: GitHub = github ?? {
    login: async () => "me",
    probeProjects: async () => ({ data: { viewer: { projectsV2: { nodes: [] } } }, errors: [], failures: [] }),
    live: async (_config, at) => fixture(at),
    changes: async (ledger, _data, at) => ({ ...ledger, events: fixtureChanges(at), gotIt: fixtureGotIt(at) }),
    history: async (_config, at) => fixture(at).data,
    issueFields: async () => [],
    issues: async (_refs) => fixture(new Date(START)).data.referenced ?? {},
  };
  const service = new AttentionService({
    sources: [gitHubSource(answers, () => now), ...others],
    paseo: {
      projectRepos: async () => [],
      archive: async () => ({ ok: true, kept: [], archivedAgents: [], archivedWorkspaces: [] }),
      sessions: async () => ({ agents: [], workspaces: [] }),
    },
    store,
    backgroundRefreshes: true,
    now: () => now,
    setTimer: (runTimer, ms) => {
      const timer = { at: now + ms, run: runTimer };
      timers.push(timer);
      return () => void (timers = timers.filter((other) => other !== timer));
    },
  });
  return {
    service,
    saved: () => saved,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.run();
        await settle();
      }
      now = until;
    },
  };
}

const everyItem = (view: AttentionView): Item[] => [...view.doing.flatMap((section) => section.items), ...view.waiting.flatMap((group) => group.items)];

describe("GitHub through the neutral models", () => {
  it.each([
    ["view", {}],
    ["view-options", { followThreads: true, onlyQuestionsWait: true, waitingTooLongDays: 1, nextUp: { mine: true, orgs: ["acme"], repos: [REPO] } }],
  ])("shows the same %s", async (name, config) => {
    const { service } = run({ config });
    await service.start();
    await settle();
    await expect(json(await service.get(undefined, true))).toMatchFileSnapshot(golden(name));
  });

  it("gives the same prompts and session titles", async () => {
    const { service } = run({});
    await service.start();
    await settle();
    const view = await service.get(undefined, true);
    const prompts = everyItem(view).flatMap((item) =>
      SessionKind.options.map((kind) => ({ key: item.key, kind, title: sessionTitle(kind, item.target), prompt: renderPrompt(kind, item.target, "CONTEXT", view.config) })),
    );
    await expect(json(prompts)).toMatchFileSnapshot(golden("prompts"));
  });

  it("puts the same sessions on the same items", async () => {
    const { service } = run({});
    await service.start();
    await settle();
    const view = fixtureView("/nowhere")(await service.get(undefined, true));
    const made = fixtureEntries(START);
    // Every way a session finds its item: its label, the PR Paseo links its workspace to, a shared worktree, a closed branch.
    // The fixture's finished PRs have no branches, so one is given here.
    const merged = view.history.find((item) => item.section === "done" && item.kind === "pr")!;
    merged.target.headRefName = "merged-branch";
    const agents = [
      ...made.agents,
      paseoAgent("by-link", { workspaceId: "ws-link" }),
      paseoAgent("by-closed-branch", { workspaceId: "ws-closed" }),
      startedAgent("by-label", `${REPO}#104`, "fix", { workspaceId: "ws-shared" }),
      paseoAgent("by-shared-worktree", { workspaceId: "ws-shared" }),
      startedAgent("other-case", "Acme/Shop#105"),
    ];
    const workspaces = [
      ...made.workspaces,
      paseoWorkspace("ws-link", "some-branch", { githubRuntime: { pullRequest: { url: `https://github.com/${REPO}/pull/103`, number: 103 } } }),
      paseoWorkspace("ws-closed", "merged-branch"),
      paseoWorkspace("ws-shared", "shared"),
    ];
    const sessions = sessionsFrom(agents, workspaces, closedBranches(view)).map(({ id, itemKey, kind }) => ({ id, itemKey, kind }));
    await expect(json(sessions)).toMatchFileSnapshot(golden("sessions"));
  });

  // A frozen input: state.json as the version before #81 saved it (main at 93b5335), with a dismissal, a pending merge,
  // an issue kept open, notes, filters and both cached feeds. Nothing writes it.
  const oldState = (): unknown => structuredClone(stateBefore);

  it("shows an old state before any fetch works", async () => {
    const never: GitHub = {
      login: () => new Promise(() => {}),
      probeProjects: () => new Promise(() => {}),
      live: () => new Promise(() => {}),
      changes: () => new Promise(() => {}),
      history: () => new Promise(() => {}),
      issueFields: () => new Promise(() => {}),
      issues: () => new Promise(() => {}),
    };
    const { service } = run({ state: oldState(), github: never });
    await service.start();
    await settle();
    await expect(json(await service.get(undefined, true))).toMatchFileSnapshot(golden("view-old-state"));
  });

  it.each([
    ["", []],
    [", nor with another source refreshing beside it", [fixtureSource("git.example.com", 5_000)]],
  ])("GH-01: asks GitHub no more often in an hour, with an action and a running check%s", async (_with, others) => {
    // Each request by what it asks for, answered from the fixture, so refreshes work and every lookup that follows is made.
    const calls: Record<string, number> = {};
    const answer = (query: string, variables: Record<string, unknown> = {}) => {
      const names = Object.keys(variables);
      const name = names.join("+") || (/projectsV2/.test(query) ? "projects" : /mergeStateStatus/.test(query) ? "mergeState" : "lookup");
      calls[name] = (calls[name] ?? 0) + 1;
      const { data } = fixture(new Date(START));
      return { viewer: { login: "me", id: "U_me", projectsV2: { nodes: [] } }, ...Object.fromEntries(names.map((key) => [key, (data as unknown as Record<string, unknown>)[key]])) };
    };
    const gh = {
      graphql: async (query: string, variables?: Record<string, unknown>) => answer(query, variables),
      graphqlResult: async (query: string, variables?: Record<string, unknown>) => ({ data: answer(query, variables), errors: [], failures: [] }),
    } as unknown as Gh;
    const { service, advance } = run({ github: gitHub(gh), others });
    await service.start();
    await settle();
    await service.act(`${REPO}#1`, async () => {}, { kind: "gone" });
    await advance(60 * 60_000);
    const { feeds } = await service.get(undefined, true);
    expect([feeds.live.error, feeds.history.error]).toEqual([null, null]);
    await expect(json(Object.fromEntries(Object.entries(calls).sort()))).toMatchFileSnapshot(golden("requests"));
  });
});
