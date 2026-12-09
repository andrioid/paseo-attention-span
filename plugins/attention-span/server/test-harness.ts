import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import type { AttentionView } from "../shared/attention";
import { AttentionConfig } from "../shared/config";
import { GITHUB_HOST, type ProviderId } from "../shared/identity";
import type { Port } from "./port";
import { AttentionService } from "./service";
import { type Adapter, alwaysListed, type Source } from "./source";
import { mockAdapter, type MockHas, mockHost, type MockHost } from "./mock/source";
import { createStore, State, type Store } from "./store";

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

// One with only what `live` says, as Jira unless said: only issues, then.
export const issuesHost = (host: string, live: MockHas["live"], now: () => number, provider: ProviderId = "jira"): MockHost => mockHost(provider, host, now, { settleMs: 5_000, has: { live } });

// Mock hosts' adapters, one per system.
const adaptersOf = (mocks: MockHost[], now: () => number): Adapter[] =>
  [...new Set(mocks.map(({ provider }) => provider))].map((provider) => mockAdapter(provider, now, { hosts: mocks.filter((mock) => mock.provider === provider) }));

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

// The service on a mock dressed as GitHub with what `gitHub` says it has, or none with `gitHub: false`; the `others`, always
// listed, the `adapters`, and the `mocks`, made on the port's clock and listed while signed in; from a saved `state`, with a
// clock that moves only when told and saves kept in order. GitHub's live refreshes are watched, for tests to count, no more
// than, what's asked.
export type HarnessOptions = {
  others?: Source[];
  adapters?: Adapter[] | ((now: () => number) => Adapter[]);
  mocks?: (now: () => number) => MockHost[];
  state?: unknown;
  gitHub?: false | Partial<MockHas>;
  // Files to keep config and state in, in place of `config` and `state`.
  files?: Store;
};
export function harness(config: Record<string, unknown> = {}, { others = [], adapters = [], mocks: making, state = {}, gitHub, files }: HarnessOptions = {}) {
  let now = START;
  let timers: { at: number; run: () => void }[] = [];
  const saved: State[] = [];
  const clock = () => now;
  const mocks = making?.(clock) ?? [];
  const github = gitHub === false ? undefined : mockHost("github", GITHUB_HOST, clock, { has: gitHub ?? {} });
  if (github) github.source.live = vi.fn(github.source.live);
  const store = files
    ? { ...files, saveState: vi.fn(async (state: State) => (saved.push(structuredClone(state)), files.saveState(state))) }
    : ({
        moveOldFiles: async () => {},
        loadConfig: async () => AttentionConfig.parse(config),
        loadState: async () => State.parse(structuredClone(state)),
        saveState: vi.fn(async (state: State) => void saved.push(structuredClone(state))),
      } as Partial<Store> as Store);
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
    // Paseo as the service reaches it, for a test to say what archiving answers.
    paseo: port.paseo,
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

// Files of their own for a test to keep config and state in, with `state` as state.json, if any.
export async function inFiles(state?: unknown): Promise<Store> {
  const dir = await mkdtemp(join(tmpdir(), "attention-span-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  if (state !== undefined) await writeFile(join(dir, "state.json"), JSON.stringify(state));
  return createStore(dir);
}

export const at = (ms: number) => new Date(START + ms).toISOString();

export const now = (service: AttentionService) => service.get(undefined, true);
export const doing = (view: AttentionView) => view.doing.flatMap((section) => section.items.map((item) => item.key));
export const finished = (view: AttentionView) => view.history.filter((item) => item.section === "done").map((item) => item.key);
export const notes = (view: AttentionView) => view.history.filter((item) => item.section === "changed");

// ---- The plugin as Paseo runs it ----

// The plugin from index.server.ts, as Paseo starts it, with a settings folder of its own, `config` as its config.json and
// `state`, if any, as its state.json. Its hosts are `adapters`' only, so no CLI of a system
// runs. Paseo's home and CLI are in `dir`, as a test makes them: until it does, there's none, so Paseo's own is never
// asked. Started again in an earlier one's `dir`, it's as after a restart. Requests come with `paseo` as the app's
// connection.
type Handler = (input: unknown, context: { paseo: unknown; push?: (event: unknown) => Promise<void>; signal?: AbortSignal }) => unknown;
type PluginOptions = { config?: unknown; state?: unknown; adapters?: Adapter[]; dir?: string };
export async function plugin({ config = {}, state, adapters = [], dir: again }: PluginOptions = {}) {
  vi.resetModules();
  const dir = again ?? (await mkdtemp(join(tmpdir(), "attention-span-")));
  if (!again) await writeFile(join(dir, "config.json"), JSON.stringify(config));
  if (state !== undefined) await writeFile(join(dir, "state.json"), JSON.stringify(state));
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", "");
  vi.stubEnv("PASEO_HOME", join(dir, "paseo-home"));
  vi.stubEnv("PASEO_CLI", join(dir, "paseo"));
  vi.doMock("./port", async (original) => {
    const port = await original<typeof import("./port")>();
    return { ...port, realPort: (store: Store) => ({ ...port.realPort(store), adapters }) };
  });
  const handlers = new Map<string, Handler>();
  const { default: contribute } = await import("../index.server");
  const stop = contribute({
    handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler),
    addHook: () => () => {},
  } as never);
  onTestFinished(async () => {
    stop();
    vi.unstubAllEnvs();
    vi.doUnmock("./port");
    await settle();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    dir,
    ask: async <T = unknown>(name: string, input: object = {}, paseo: unknown = {}) => (await handlers.get(name)!(input, { paseo })) as T,
    // A subscription, as Paseo serves one: each event to `onEvent`, until the returned function releases it, or the test ends.
    watch<T = unknown>(name: string, input: object, paseo: unknown, onEvent: (event: T) => void): () => void {
      const released = new AbortController();
      onTestFinished(() => released.abort());
      void handlers.get(name)!(input, { paseo, push: async (event) => onEvent(event as T), signal: released.signal });
      return () => released.abort();
    },
  };
}

// Paseo's CLI, made up in a plugin's `dir`, with the plugin installed from npm under `id`: it answers a check with what
// `answers` says now, and an update with what `installs` says (that it updated, unless told); each time it's run it notes
// what it was asked.
export async function paseoCli(dir: string, id = "attention-span") {
  const home = join(dir, "paseo-home");
  await mkdir(join(home, id), { recursive: true });
  await writeFile(join(home, id, "paseo-plugin.json"), JSON.stringify({ id: "attention-span" }));
  await writeFile(join(home, "config.json"), JSON.stringify({ plugins: { [id]: { source: "npm", path: join(home, id) } } }));
  const cli = join(dir, "paseo");
  const file = (name: string) => join(dir, `cli-${name}`);
  await writeFile(
    cli,
    `#!/bin/sh
case " $* " in
  *" --check "*) echo "$*" >> "${file("asked")}"; cat "${file("check")}"; exit "$(cat "${file("check-exit")}")";;
  *) echo "$*" >> "${file("asked")}"; cat "${file("install")}"; exit "$(cat "${file("install-exit")}")";;
esac
`,
  );
  await chmod(cli, 0o755);
  const said = (output: unknown) => (typeof output === "string" ? output : JSON.stringify(output));
  const answers = async (output: unknown, exit = 0) => (await writeFile(file("check"), said(output)), writeFile(file("check-exit"), String(exit)));
  const installs = async (output: unknown, exit = 0) => (await writeFile(file("install"), said(output)), writeFile(file("install-exit"), String(exit)));
  const asked = async () => (await readFile(file("asked"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  await installs([{ id: "attention-span", outcome: "updated" }]);
  return { answers, installs, asked };
}
