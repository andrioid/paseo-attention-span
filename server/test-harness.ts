import { vi } from "vitest";
import { AttentionConfig } from "../shared/config";
import type { GitHub, ProbeResult } from "./fetch";
import { fixture } from "./fixture";
import { gitHubSource } from "./github-source";
import type { Port } from "./port";
import { AttentionService } from "./service";
import type { Source } from "./source";
import { State, type Store } from "./store";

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

// The service on a made-up GitHub (server/fixture.ts) and the `others`, from a saved `state`, with a clock that
// moves only when told and saves kept in order.
export function harness(config: Record<string, unknown> = {}, history?: GitHub["history"], { others = [], state = {} }: { others?: Source[]; state?: unknown } = {}) {
  let now = START;
  let timers: { at: number; run: () => void }[] = [];
  const saved: State[] = [];
  const probe = (): ProbeResult => ({ data: { viewer: { projectsV2: { nodes: [] } } }, errors: [], failures: [] });
  const github = {
    login: vi.fn<GitHub["login"]>(async () => "me"),
    probeProjects: vi.fn<GitHub["probeProjects"]>(async () => probe()),
    live: vi.fn<GitHub["live"]>(async (_config, at) => fixture(at)),
    changes: vi.fn<GitHub["changes"]>(async (ledger) => ledger),
    history: vi.fn<GitHub["history"]>(history ?? (async (_config, at) => fixture(at).data)),
    issueFields: vi.fn<GitHub["issueFields"]>(async () => []),
    issues: vi.fn<GitHub["issues"]>(async () => ({})),
  } satisfies GitHub;
  const store = {
    moveOldFiles: async () => {},
    loadConfig: async () => AttentionConfig.parse(config),
    loadState: async () => State.parse(structuredClone(state)),
    saveState: vi.fn(async (state: State) => void saved.push(structuredClone(state))),
  } as Partial<Store> as Store;
  const port: Port = {
    sources: [gitHubSource(github, () => now), ...others],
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
    github,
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
