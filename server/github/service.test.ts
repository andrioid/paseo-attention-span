import { describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { builders, fixture, REPO } from "./builders";
import { mockHost } from "../mock/source";
import { alwaysListed } from "../source";
import { at, fixtureHost, harness, type HarnessOptions, MINUTE, never, notedOn, notes, now, START } from "../test-harness";
import { type GitHub, type Gh, gitHub, type ProbeResult } from "./fetch";
import { gitHubActions, gitHubSource } from "./source";
import { graphql, graphqlResult, runGh } from "./gh";

// GitHub through the service, with what gh fetches made up of builders.ts's payloads, or from `history`.

// The service on that GitHub, beside `options`' sources.
function onGitHub(config: Record<string, unknown> = {}, history?: GitHub["history"], options: Omit<HarnessOptions, "gitHub" | "adapters"> = {}) {
  const probe = (): ProbeResult => ({ data: { viewer: { projectsV2: { nodes: [] } } }, errors: [], failures: [] });
  const github = {
    login: vi.fn<GitHub["login"]>(async () => "me"),
    probeProjects: vi.fn<GitHub["probeProjects"]>(async () => probe()),
    live: vi.fn<GitHub["live"]>(async (_config, when) => fixture(when)),
    hands: vi.fn<GitHub["hands"]>(async () => new Map()),
    reopenings: vi.fn<GitHub["reopenings"]>(async () => new Map()),
    history: vi.fn<GitHub["history"]>(history ?? (async (_config, when) => fixture(when).data)),
    issueFields: vi.fn<GitHub["issueFields"]>(async () => []),
    issues: vi.fn<GitHub["issues"]>(async () => ({})),
  } satisfies GitHub;
  const h = harness(config, { ...options, gitHub: false, adapters: (clock) => [alwaysListed(gitHubSource(github, gitHubActions({ runGh, graphql, graphqlResult }), clock))] });
  return { ...h, github };
}

describe("projects", () => {
  it("NXT-12, GH-01: whether projects can be read is asked at most hourly, or when Settings asks, and shared", async () => {
    const { service, github, start, jump } = onGitHub();
    await start();
    expect(github.probeProjects).toHaveBeenCalledTimes(1);
    expect(github.live.mock.calls[0][3].on).toBe(true);
    expect(await service.projectsAccess()).toMatchObject({ state: "on" });
    jump(59 * MINUTE);
    await service.get("live");
    expect(github.probeProjects).toHaveBeenCalledTimes(1);
    jump(MINUTE);
    await service.get("live");
    expect(github.probeProjects).toHaveBeenCalledTimes(2);
    await Promise.all([service.projectsAccess(true), service.projectsAccess(true)]);
    expect(github.probeProjects).toHaveBeenCalledTimes(3);
  });

  it("NXT-12: a probe that fails counts toward the hour, so an outage doesn't add one to every refresh", async () => {
    const { service, github, start, jump } = onGitHub();
    github.probeProjects.mockResolvedValueOnce(new Error("timeout"));
    await start();
    expect(github.live.mock.calls[0][3].on).toBe(false);
    jump(30 * MINUTE);
    await service.get("live");
    expect(github.probeProjects).toHaveBeenCalledTimes(1);
    expect((await service.projectsAccess()).state).toBe("failed");
  });

  it("NXT-12: a search that had to go without projects turns them off until the next probe, and Settings says why", async () => {
    const { service, github, start } = onGitHub();
    github.live.mockImplementationOnce(async (_config, at, _unclaimed, projects) => {
      projects.problems.push("missing read:project");
      projects.failed("missing read:project");
      return fixture(at);
    });
    await start();
    expect(await service.projectsAccess()).toMatchObject({ state: "missing", warning: "missing read:project" });
    await service.get("live");
    expect(github.live.mock.calls[1][3].on).toBe(false);
  });
});

describe("what GitHub answers", () => {
  it("NXT-04: My repos are the new account's from the first refresh", async () => {
    const { service, github, start } = onGitHub({ nextUp: { mine: true } }, never);
    let login = "me";
    // GitHub, finding an issue in whoever's repos are asked about.
    github.live.mockImplementation(async (_config, when, [search]) => {
      const { data, details } = fixture(when);
      const repo = `${search.query.match(/user:(\S+)/)![1]}/tool`;
      return { data: { ...data, viewer: { ...data.viewer, login }, unclaimed: { nodes: [builders(when).pickable(1, {}, 1, "Bug", "t", repo)] } }, details };
    });
    await start();
    const repos = (view: AttentionView) => view.unclaimed.map((issue) => issue.repo);
    expect(repos(await now(service))).toEqual(["me/tool"]);
    login = "someone";
    expect(repos(await service.get("live"))).toEqual(["someone/tool"]);
  });

  it("HIS-07: GitHub's lookups say the same: one left out failed, a null one is gone", async () => {
    const { service, github, start } = onGitHub();
    const ended = {
      id: "PR_77",
      number: 77,
      title: "T",
      url: "u",
      merged: true,
      mergedAt: at(0),
      closedAt: at(0),
      repository: { nameWithOwner: REPO },
      mergedBy: { login: "carol" },
      assignees: { nodes: [{ login: "carol" }] },
      timelineItems: { nodes: [] },
    };
    github.live.mockImplementation(async (_config, when) => {
      const { data, details } = fixture(when);
      return { data: { ...data, ended: { nodes: [ended] } }, details };
    });
    await start();
    expect(notes(await now(service))).toEqual([]);
    github.hands.mockImplementation(async (ids) => new Map(ids.map((id) => [id, null])));
    expect(notedOn(await service.get("live"))).toEqual([`${REPO}#77`]);
  });

  it("PRS-02: its commit date is the push, so a head that changed alone doesn't answer requested changes", async () => {
    const { service, github, start, jump } = onGitHub();
    const { pr, commit } = builders(new Date(START));
    const latestReviews = { nodes: [{ author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: at(0) }] };
    let headRefOid = "a";
    github.live.mockImplementation(async (_config, when) => {
      const { data, details } = fixture(when);
      return { data: { ...data, mine: { nodes: [pr(77, { headRefOid, reviewDecision: "CHANGES_REQUESTED", latestReviews, commits: commit("SUCCESS", 1) })] } }, details };
    });
    await start();
    headRefOid = "b";
    jump(MINUTE);
    const view = await service.get("live");
    expect(view.doing.find(({ id }) => id === "changes")?.items.map((item) => item.number)).toEqual([77]);
  });
});

describe("load on GitHub", () => {
  // An hour with an action, a running check and ⟳, on GitHub answering every search and lookup from the fixture: how often the
  // live feed was refreshed, and how many requests that and all the rest took.
  async function anHour(beside: Parameters<typeof onGitHub>[2] = {}) {
    let requests = 0;
    const answer = (query: string, variables: Record<string, unknown> = {}) => {
      requests += 1;
      const { data } = fixture(new Date(START));
      const [asked] = Object.values(data.referenced!); // what Wrap up asks to close, if it's looked up
      return {
        ...(/\bi0:/.test(query) ? { i0: { issueOrPullRequest: asked } } : {}),
        viewer: { login: "me", id: "U_me", projectsV2: { nodes: [] } },
        ...Object.fromEntries(Object.keys(variables).map((name) => [name, data[name as keyof typeof data]])),
      };
    };
    const real = gitHub({
      graphql: async (query: string, variables?: Record<string, unknown>) => answer(query, variables),
      graphqlResult: async (query: string, variables?: Record<string, unknown>) => ({ data: answer(query, variables), errors: [], failures: [] }),
    } as unknown as Gh);
    const { service, github, start, advance } = onGitHub({}, real.history, beside);
    for (const name of ["live", "hands", "reopenings", "issues", "probeProjects"] as const) github[name].mockImplementation(real[name] as never);
    await start();
    await service.act(`${REPO}#1`, async () => {}, { kind: "gone" });
    await service.get("live");
    await advance(60 * MINUTE);
    return { refreshes: github.live.mock.calls.length, requests };
  }

  it("GH-01: refreshes at most every 5 minutes besides the start, ⟳ and the action's follow-up, each of at most 9 searches and 9 lookups, with at most 10 for History and projects", async () => {
    const { refreshes, requests } = await anHour();
    expect(refreshes).toBeLessThanOrEqual(60 / 5 + 3);
    expect(requests).toBeLessThanOrEqual(refreshes * (9 + 9) + 10);
  });

  const OTHER = "git.example.com";
  it.each([
    ["always listed", { others: [fixtureHost(OTHER, () => START).source] }],
    ["found by its adapter", { mocks: (clock: () => number) => [fixtureHost(OTHER, clock)] }],
    ["of an adapter signed in nowhere", { mocks: (clock: () => number) => [mockHost("gitlab", OTHER, clock, { has: { login: null } })] }],
  ])("GH-01: another source, %s, costs GitHub nothing more", async (_how, beside) => {
    expect((await anHour(beside)).requests).toBeLessThanOrEqual((await anHour()).requests);
  });
});
