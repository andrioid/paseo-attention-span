import { vi } from "vitest";
import { change, issue, item } from "../shared/test-builders";
import { type AttentionView, EVERY_ACTION, type SourceAction } from "../shared/attention";
import { AttentionConfig } from "../shared/config";
import { GITHUB_HOST, type ProviderId } from "../shared/identity";
import { type ChangeLedger, EMPTY_LEDGER } from "./changes";
import { fixtureChanges } from "./mock/preview";
import { gitHub as madeUpGitHub, REPO } from "./mock/preview-github";
import type { HistoryData, Person } from "./model";
import type { Port } from "./port";
import { AttentionService } from "./service";
import { type Adapter, alwaysListed, methodsOf, type Source } from "./source";
import { mockAdapter, type MockHas, mockHost, type MockHost } from "./mock/source";
import { State, type Store } from "./store";

// What settings can add [SRC-02], as the made-up GitHub has it.
const FIXTURE_REPOS = [REPO, "acme/issues", "acme/web", "me/tool"];

export const START = Date.parse("2026-11-14T12:00:00Z");
export const MINUTE = 60_000;

// Lets a test hold a request open, and say when it answers.
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

// Lets every promise that can settle, settle.
export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

// The fixture's facts as they'd be on another host: the same repository paths, numbers, people and ids, under that host.
export function onHost<T>(host: string, facts: T): T {
  const repos = new RegExp(`"(${FIXTURE_REPOS.join("|")})(#\\d+)?"`, "g");
  return JSON.parse(JSON.stringify(facts).replaceAll(GITHUB_HOST, host).replace(repos, `"${host}/$1$2"`)) as T;
}

// What the fixture has as at `when`, as a host would have it: the same repository paths, numbers, people and ids, under that
// host; with `done`, once every check on my PRs has reported, none still running [FRESH-01].
export function fixtureHas(host: string, when: Date, { done = false } = {}): Pick<MockHas, "live" | "history"> {
  const made = { live: madeUpGitHub.live(when, AttentionConfig.parse({})), history: madeUpGitHub.history(when) };
  const { live, history } = host === GITHUB_HOST ? made : onHost(host, made);
  return { live: done ? { ...live, mine: live.mine?.map((change) => ({ ...change, checks: "passing" as const })) } : live, history };
}

// A host made up for tests with the whole fixture on it, as at the start: self-managed GitLab, unless said, for all its name
// says, showing a change after SETTLES; as GitHub, as GitHub does.
export function fixtureHost(host: string, now: () => number, { provider = "gitlab", done }: { provider?: ProviderId; done?: boolean } = {}): MockHost {
  return mockHost(provider, host, now, { ...(provider === "github" ? {} : { settleMs: SETTLES }), has: fixtureHas(host, new Date(START), { done }) });
}

// One with only what `live` says, as Jira unless said: only issues, then.
export const issuesHost = (host: string, live: MockHas["live"], now: () => number, provider: ProviderId = "jira"): MockHost => mockHost(provider, host, now, { settleMs: SETTLES, has: { live } });

// Mock hosts' adapters, one per system.
const adaptersOf = (mocks: MockHost[], now: () => number): Adapter[] =>
  [...new Set(mocks.map(({ provider }) => provider))].map((provider) => mockAdapter(provider, now, { hosts: mocks.filter((mock) => mock.provider === provider) }));

// The same adapter, with sources that can do everything.
const everything: Partial<Source> = {
  ...Object.fromEntries(EVERY_ACTION.flatMap(methodsOf).map((method) => [method, async () => {}])),
  reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [] }),
};
export const allowing = (adapter: Adapter): Adapter => ({ ...adapter, source: (host) => ({ ...everything, ...adapter.source(host) }) });
// What to spread over a source for it to make only these changes.
export const only = (...changes: SourceAction[]): Partial<Source> =>
  Object.fromEntries(
    EVERY_ACTION.filter((action) => !changes.includes(action))
      .flatMap(methodsOf)
      .map((method) => [method, undefined]),
  );

// The same hosts, with what they have, never answering a refresh.
const quietly = (mocks: MockHost[]) => (clock: () => number) =>
  mocks.map(({ provider, host, has }) => {
    const mock = mockHost(provider, host, clock, { has });
    for (const feed of ["live", "history"] as const) mock.hold(feed);
    return mock;
  });

// A mock dressed as GitHub with only what `first` lists, refreshed only as a test says with what it found, beside any `mocks`
// and `adapters`.
export async function onMock(first: MockHas["live"], { config = {}, ...options }: Omit<HarnessOptions, "gitHub"> & { config?: Record<string, unknown> } = {}) {
  const h = harness(Object.assign(config, { refreshMinutes: 600 }), { ...options, gitHub: { live: first } });
  const serve = (found: MockHas["live"]) => void (h.github.has.live = found);
  await h.start();
  return {
    ...h,
    mock: h.github,
    serve,
    async refresh(found: MockHas["live"]) {
      serve(found);
      h.jump(1000);
      return h.service.get("live");
    },
    // The server started again from what was saved, while no fetch answers.
    async again() {
      const next = harness({}, { ...options, gitHub: h.github.has, state: JSON.parse(JSON.stringify(h.saved.at(-1))), mocks: quietly(h.mocks) });
      for (const feed of ["live", "history"] as const) next.github.hold(feed);
      void next.service.start();
      await settle();
      return now(next.service);
    },
  };
}
export type OnMock = Awaited<ReturnType<typeof onMock>>;

// What others did, as an earlier refresh saved it [HIS-07].
export const noted: ChangeLedger = { ...EMPTY_LEDGER, events: fixtureChanges(new Date(START)) };

// The service on a mock dressed as GitHub with the whole fixture, or what `gitHub` says it has, or none with `gitHub: false`;
// the `others`, always listed, the `adapters`, and the `mocks`, made on the port's clock and listed while signed in; from a
// saved `state`, with a clock that moves only when told and saves kept in order. GitHub's refreshes are watched, for tests
// to count, no more than, what's asked.
export type HarnessOptions = {
  others?: Source[];
  adapters?: Adapter[] | ((now: () => number) => Adapter[]);
  mocks?: (now: () => number) => MockHost[];
  state?: unknown;
  gitHub?: false | Partial<MockHas>;
};
export function harness(config: Record<string, unknown> = {}, { others = [], adapters = [], mocks: making, state = {}, gitHub }: HarnessOptions = {}) {
  let now = START;
  let timers: { at: number; run: () => void }[] = [];
  const saved: State[] = [];
  const clock = () => now;
  const mocks = making?.(clock) ?? [];
  const github = gitHub === false ? undefined : mockHost("github", GITHUB_HOST, clock, { has: gitHub ?? fixtureHas(GITHUB_HOST, new Date(START)) });
  if (github) Object.assign(github.source, { live: vi.fn(github.source.live), history: vi.fn(github.source.history) });
  const store = {
    moveOldFiles: async () => {},
    loadConfig: async () => AttentionConfig.parse(config),
    loadState: async () => State.parse(structuredClone(state)),
    saveState: vi.fn(async (state: State) => void saved.push(structuredClone(state))),
  } as Partial<Store> as Store;
  const port: Port = {
    adapters: [...(github ? adaptersOf([github], clock) : []), ...others.map(alwaysListed), ...(typeof adapters === "function" ? adapters(clock) : adapters), ...adaptersOf(mocks, clock)],
    paseo: {
      projectRepos: async () => [],
      archive: async () => ({ ok: true, kept: [], archivedAgents: [], archivedWorkspaces: [] }),
      sessions: vi.fn<Port["paseo"]["sessions"]>(async () => ({ agents: [], workspaces: [] })),
    },
    store,
    backgroundRefreshes: true,
    now: () => now,
    setTimer: (run, ms) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => void (timers = timers.filter((other) => other !== timer));
    },
  };
  const service = new AttentionService(port);
  return {
    service,
    // The mock GitHub; none with `gitHub: false`.
    github: github!,
    mocks,
    // Every kind of source the port has.
    adapters: port.adapters,
    // Paseo as the service reaches it, for a test to say what archiving answers.
    paseo: port.paseo,
    // The server started again on the same port, as after a restart.
    restarted: () => new AttentionService(port),
    store,
    saved,
    // Moves the clock on, running the timers due on the way.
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
    // The port's clock.
    clock,
    // Moves the clock on without running any timer, as if the app asked between them.
    jump(ms: number) {
      now += ms;
    },
    async start() {
      await service.start();
      await settle();
    },
  };
}

// A state.json as saved before there were sources, with one of everything it keeps. Written out rather than made by State,
// so a change to what's saved can't change it too.
const MERGED = item("acme/shop#109", "done", { closedAt: "2026-11-14T12:00:00.000Z" });
export const stateBefore = {
  dismissed: { "acme/shop#121": { at: "2026-11-14T07:12:00.000Z", section: "reply", mine: "2026-11-01T00:00:00Z" } },
  pending: { [MERGED.key]: { at: "2026-11-14T12:00:00.000Z", effect: { kind: "done", item: MERGED } } },
  scopes: ["Mobile app"],
  sources: ["repo:acme/shop"],
  projectFilter: ["noproject"],
  unclaimedByRepo: true,
  historyFilter: ["reviewed"],
  timeZone: "Europe/Copenhagen",
  skippedUpdate: "1.2.3",
  changes: {
    events: [change("merged", "acme/shop#183"), change("handed", "acme/shop#179")],
    gotIt: ["handed:acme/shop#179"],
    assigned: { I_1: "acme/shop#160" },
    handed: { PR_1: "carol" },
    tracked: { PR_169: { key: "acme/shop#169", number: 169, title: "Cache exchange rates", url: "u", repo: "acme/shop", closedAt: "2026-11-13T10:00:00.000Z" } },
  },
  groups: { "acme/shop#103": { keys: ["acme/shop#90", "acme/shop#103"], at: "2026-11-14T12:00:00.000Z" } },
  keptOpen: { "acme/shop#152": "2026-11-14T09:00:00.000Z" },
  closedAsks: { "acme/shop#153": item("acme/shop#153", "done", { kind: "issue", closedAt: "2026-11-13T09:00:00.000Z" }) },
  kept: [
    {
      workspaceId: "WS_1",
      name: "tax-tables",
      reason: "terminal",
      detail: "dev server",
      itemKey: "acme/shop#178",
      title: "Tax tables",
      repo: "acme/shop",
      number: 178,
      kind: "pr",
      at: "2026-11-13T10:00:00.000Z",
    },
  ],
  newIssue: { repo: "acme/shop", profileId: "profile" },
  projectRepos: ["acme/shop"],
  live: {
    fetchedAt: "2026-11-14T12:00:00.000Z",
    attention: { login: "me", items: [item("acme/shop#121", "reply"), item("acme/shop#122", "ci")], assigned: [issue("acme/shop#201")], unclaimed: [issue("acme/shop#202")], projects: [] },
  },
  history: {
    fetchedAt: "2026-11-14T12:00:00.000Z",
    items: [item("acme/shop#183", "done", { closedAt: "2026-11-14T10:00:00.000Z" })],
    asks: [{ key: "acme/shop#154", repo: "acme/shop", number: 154, title: "Statements", url: "u", prs: [], mergedAt: "2026-11-14T09:00:00.000Z" }],
  },
};

// ---- GitHub and another source ----

export const HOST = "git.example.com";
export const SETTLES = 5_000;
export const ours = (key: string) => `${HOST}/${key}`;
export const at = (ms: number) => new Date(START + ms).toISOString();
export const never = () => new Promise<never>(() => {});

// What the other host has from now on: the fixture there, changed by `change`, signed in as its viewer.
type Found = MockHas["live"] & { viewer: Person };
export function finds(other: MockHost, change: (found: Found) => Partial<Found> = () => ({})): void {
  const found = { ...fixtureHas(HOST, new Date(START)).live, viewer: { host: HOST, login: "me", kind: "person" as const } };
  const { viewer, ...lists } = { ...found, ...change(found) };
  Object.assign(other.has, { login: viewer.login, live: lists });
}

// A change of mine on the other host, merged a minute before the start, as its History has it.
export const mergedModel = (number: number): HistoryData["merged"][number] => ({
  key: ours(`${REPO}#${number}`),
  repo: ours(REPO),
  number,
  title: "t",
  url: "u",
  mergedAt: at(-MINUTE),
  mergedBy: null,
  labels: [],
  linked: [],
  closing: [],
});
export const noHistory: HistoryData = { merged: [], reviewed: [], closed: [], referenced: {} };

// GitHub and a mock host with the whole fixture, `other`, on an hourly schedule with no checks running, so only what a test
// does refreshes them. Others did things on the other host before. The other is listed while it's signed in, which it is
// from the start; its refreshes are watched, for tests to count, no more than, what's asked.
export type BothOptions = { config?: Record<string, unknown>; state?: unknown; start?: boolean };
export async function both({ config = {}, state = { hosts: { [HOST]: { changes: onHost(HOST, noted) } } }, start = true }: BothOptions = {}) {
  const h = harness(Object.assign(config, { refreshMinutes: 60 }), { mocks: (now) => [fixtureHost(HOST, now)], state });
  const [other] = h.mocks;
  const source = Object.assign(other.source, { live: vi.fn(other.source.live), history: vi.fn(other.source.history) });
  // The fixture with every check reported, and with `news`, a PR of mine like #124, ready, and one merged.
  const serve = (news?: number) => {
    const { live, history } = fixtureHas(GITHUB_HOST, new Date(START), { done: true });
    const renumbered = <T extends { key: string; number: number; url: string }>(of: T, number: number): T => ({ ...of, key: `${REPO}#${number}`, number, url: of.url.replace(/\d+$/, String(number)) });
    const facts = news
      ? {
          live: {
            ...live,
            mine: [
              ...live.mine!,
              {
                ...renumbered(
                  live.mine!.find(({ number }) => number === 124)!,
                  news,
                ),
                id: `PR_${news}`,
              },
            ],
          },
          history: { ...history, merged: [renumbered(history.merged![0], news + 1000), ...history.merged!] },
        }
      : { live, history };
    Object.assign(h.github.has, facts);
    Object.assign(other.has, onHost(HOST, facts));
  };
  // Something new at each: a PR of mine in Doing, and one merged in History. The other's refreshes held, it answers again.
  let published = 900;
  const held: { release(): void }[] = [];
  const publish = () => (serve(++published), held.splice(0).forEach((one) => one.release()));
  // Whose latest news shows.
  async function news(feed: "live" | "history" = "live") {
    const view = await now(h.service);
    const [keys, key] = feed === "live" ? [doing(view), `${REPO}#${published}`] : [finished(view), `${REPO}#${published + 1000}`];
    return [...(keys.includes(key) ? ["github"] : []), ...(keys.includes(ours(key)) ? ["other"] : [])];
  }
  // That one's next live fetch fails.
  const fail = (side: "github" | "other") => (side === "github" ? h.github : other).fail("down");
  serve();
  if (start) await h.start();
  return { ...h, other, source, held, publish, news, fail };
}
export type Both = Awaited<ReturnType<typeof both>>;

// The server started again from what was saved, while no fetch answers, until something's published.
export async function restarted(h: Pick<Both, "saved">) {
  const again = await both({ state: JSON.parse(JSON.stringify(h.saved.at(-1))), start: false });
  for (const feed of ["live", "history"] as const) again.held.push(again.github.hold(feed), again.other.hold(feed));
  await again.start();
  return again;
}

export const now = (service: AttentionService) => service.get(undefined, true);
export const doing = (view: AttentionView) => view.doing.flatMap((section) => section.items.map((item) => item.key));
export const finished = (view: AttentionView) => view.history.filter((item) => item.section === "done").map((item) => item.key);
export const notes = (view: AttentionView) => view.history.filter((item) => item.section === "changed");
export const notedOn = (view: AttentionView) => notes(view).map((item) => `${item.repo}#${item.number}`);
