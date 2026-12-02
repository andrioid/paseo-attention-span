import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Target } from "../shared/attention";
import { blocks, hostLines } from "../shared/hosts";
import type { HostSwitched, SetupStatus } from "../shared/setup";
import { historyClear, isClear, nextUpClear, waitingClear } from "../shared/still";
import { type MockAdapter, mockAdapter, mockHost } from "./mock/source";
import type * as Ports from "./port";
import type { Adapter, Source } from "./source";
import type { Store } from "./store";
import { fixtureHas, never, only, settle } from "./test-harness";

// What the server does with the app's requests, as index.server.ts handles them.

const ran = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => {
  const run = (...args: unknown[]) => {
    ran(...args);
    throw new Error("a CLI ran");
  };
  return { spawn: run, execFile: run, exec: run };
});
const gh = vi.hoisted(() => ({ runGh: vi.fn(), graphql: vi.fn(), graphqlResult: vi.fn() }));
class NoGh extends Error {}

type Handler = (input: unknown, context: unknown) => unknown;

const FORGE = "git.example.com";
// A GitLab of mine there, with the whole fixture as it is now, signed in to.
const forgeHost = () => mockHost("gitlab", FORGE, Date.now, { settleMs: 5_000, has: fixtureHas(FORGE, new Date()) });
// GitLab's adapter, listing these.
const gitLab = (...hosts: ReturnType<typeof forgeHost>[]): MockAdapter => mockAdapter("gitlab", Date.now, { hosts });

// The plugin on an empty settings folder, in a preview or not; without one, gh is the mock above. Other hosts are the ones
// `other` lists.
async function plugin(fixture: boolean, config = {}, other: Adapter = gitLab()) {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "attention-span-"));
  dirs.push(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", fixture ? "1" : "");
  if (fixture) vi.doUnmock("./github/gh");
  else vi.doMock("./github/gh", () => ({ ...gh, NoGh }));
  vi.doMock("./port", async (original) => {
    const port = await original<typeof Ports>();
    // GitHub's own, through the gh made up here, and another for the rest.
    const realPort = (store: Store) => {
      const real = port.realPort(store);
      return { ...real, adapters: [...real.adapters.filter(({ provider }) => provider === "github"), other] };
    };
    return { ...port, realPort };
  });
  const handlers = new Map<string, Handler>();
  const { default: contribute } = await import("../index.server");
  stop = contribute({ handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler), on: () => {} } as never);
  return async (name: string, input: object) => handlers.get(name)!(input, { paseo: {} });
}

let stop = () => {};
const dirs: string[] = [];
beforeEach(() => {
  for (const mock of [ran, ...Object.values(gh)]) mock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {}); // the refreshes behind fail: this GitHub has nothing
  gh.runGh.mockResolvedValue({ code: 0, stdout: "[]", stderr: "" });
  gh.graphql.mockResolvedValue({});
  gh.graphqlResult.mockRejectedValue(new Error("offline"));
});
// Once all are done, as a save still under way may write there.
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })));
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const pr: Target = { kind: "pr", repo: "acme/shop", number: 7, title: "T", url: "u", id: "PR_7", headRefName: "feature", headRefOid: "seen", stack: [{ number: 7, head: "feature", base: "main" }] };
const key = "acme/shop#7";
const failing = [
  {
    pr: 7,
    checks: [{ name: "lint", rerunnable: true }],
    runs: [
      { id: 1, attempt: 1 },
      { id: 2, attempt: 3 },
    ],
  },
  { pr: 8, checks: [], runs: [{ id: 5, attempt: 1 }] },
];
// Every request that reaches a source, about `target`.
const requests = (target: Target): [string, object][] => [
  ["pr.update-branch", { key, target }],
  ["pr.merge", { key, target }],
  ["pr.close", { key, target }],
  ["issue.claim", { key, target }],
  ["issue.unclaim", { key, target }],
  ["issue.close", { key, target, reason: "completed" }],
  ["issue.reopen", { key, target }],
  ["pr.ready", { key, target, ready: true }],
  ["pr.auto-merge", { key, target, on: true }],
  ["pr.request-reviewers", { key, target, reviewers: ["bob"], on: true }],
  ["comment.react", { key, target, subjectIds: ["IC_1"], on: true }],
  ["pr.reviewer-choices", { target }],
  ["checks.rerun", { key, target, failing }],
  ["item.details", { subject: { kind: "pr", repo: target.repo, number: 7 }, target, checks: true }],
  ["repo.default-branch", { repo: target.repo }],
  ["session.context", { kind: "rebase", target }],
];

describe("setup and settings", () => {
  it("SET-01: a gh that doesn't answer isn't said to be missing; only one that isn't there is", async () => {
    const ask = await plugin(false);
    gh.runGh.mockRejectedValue(new Error("GitHub didn't answer within 10 s"));
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ status: { found: true, login: null, error: "GitHub didn't answer within 10 s" } }] });
    gh.runGh.mockRejectedValue(new NoGh());
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ status: { found: false } }] });
  });

  it("SET-01, SRC-02, NXT-04: GitHub's adapter answers through gh, also while it's signed out", async () => {
    const ask = await plugin(false);
    gh.runGh.mockResolvedValue({ code: 1, stdout: "", stderr: "signed out" });
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ host: "github.com", off: false, status: { found: true, login: null, error: "signed out" } }] });
    expect(await ask("config.check-coverage", { kind: "org", name: "acme" })).toEqual({ name: null, error: "signed out" });
    gh.graphql.mockResolvedValue({ viewer: { organizations: { nodes: [{ login: "acme" }] } } });
    expect(await ask("config.my-orgs", {})).toEqual({ orgs: ["acme"] });
  });

  it("SET-01, SRC-01: with GitHub switched off gh isn't run", async () => {
    const ask = await plugin(false, { hostsOff: ["github.com"] });
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ host: "github.com", off: true, status: null }] });
    await expect(ask("config.my-orgs", {})).rejects.toThrow("github.com is switched off in config.json.");
    expect([...gh.runGh.mock.calls, ...gh.graphql.mock.calls]).toEqual([]);
  });

  it("SRC-01: a host switched off isn't asked while the plugin starts, either", async () => {
    for (const [name, input] of requests(pr)) {
      const ask = await plugin(false, { hostsOff: ["github.com"] });
      await expect(ask(name, input), name).rejects.toThrow("github.com is switched off in config.json.");
      stop();
    }
    expect([...gh.runGh.mock.calls, ...gh.graphql.mock.calls, ...gh.graphqlResult.mock.calls]).toEqual([]);
  });

  it("SRC-02, NXT-04: what's saved of GitHub keeps all that's GitLab's, and what it doesn't know", async () => {
    const before = { $note: 1, gitlab: { $kept: 1, groups: ["acme"], nextUp: { projects: ["ops/infra"], priority: { field: "severity", order: ["2"] } } } };
    const ask = await plugin(false, before);
    for (const [name, input] of [
      ["config.set-coverage", { orgs: ["ours"], repos: [] }],
      ["config.set-next-up", { mine: true, orgs: [], repos: [] }],
      ["config.set-next-up-fields", { effort: "Size" }],
      ["config.set-follow-threads", { on: true }],
    ] as const)
      await ask(name, input);
    const saved = JSON.parse(readFileSync(join(process.env.PASEO_ATTENTION_SPAN_DIR!, "config.json"), "utf8"));
    expect(saved).toMatchObject({ $note: 1, orgs: ["ours"], nextUp: { mine: true, effort: { field: "Size" } }, followThreads: true });
    expect(saved.gitlab).toEqual(before.gitlab);
  });

  it("SET-01: hosts that couldn't be told are said with the setup", async () => {
    const other = gitLab();
    other.unsure = "fails";
    const ask = await plugin(false, {}, other);
    expect(hostLines((await ask("setup.status", {})) as SetupStatus).map(({ title }) => title)).toContain("GitLab couldn't be checked: GitLab couldn't tell where it's signed in.");
  });

  it.each<[string, () => Adapter, RegExp]>([
    [
      "its sign-in",
      () => {
        const other = gitLab(forgeHost());
        return { ...other, source: (host) => ({ ...other.source(host), cliStatus: never }) };
      },
      /^git\.example\.com couldn't be checked/,
    ],
    ["which hosts there are", () => Object.assign(gitLab(), { unsure: "hangs" as const }), /^GitLab couldn't be checked/],
  ])("SET-01: while %s can't be told, GitHub's row isn't held up for longer than 10 s, and nothing says to sign in", async (_what, other, says) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      gh.runGh.mockResolvedValue({ code: 0, stdout: "me\n", stderr: "" });
      const ask = await plugin(false, {}, other());
      await ask("attention.get", { cached: true }); // started
      const asked = ask("setup.status", {}) as Promise<SetupStatus>;
      for (let second = 0; second < 10; second++) {
        await settle();
        await vi.advanceTimersByTimeAsync(1000);
      }
      const titles = hostLines(await asked).map(({ title }) => title);
      expect(titles).toContain("Signed in to GitHub as me");
      expect(titles.some((title) => says.test(title))).toBe(true);
      expect(titles.join()).not.toContain("Sign in to");
    } finally {
      vi.useRealTimers();
    }
  });

  it("SRC-01: a host signed in to since the start shows once Settings opens", async () => {
    const forge = forgeHost();
    forge.has.login = null;
    const ask = await plugin(false, {}, gitLab(forge));
    const shown = async () => JSON.stringify(await ask("attention.get", { cached: true })).includes("git.example.com");
    await ask("attention.get", { cached: true });
    forge.has.login = "me";
    expect(await shown()).toBe(false);
    await ask("setup.status", {});
    await vi.waitFor(async () => expect(await shown()).toBe(true));
  });
});

describe("switching a host", () => {
  const saved = () => JSON.parse(readFileSync(join(process.env.PASEO_ATTENTION_SPAN_DIR!, "config.json"), "utf8"));
  const shown = (view: unknown) => JSON.stringify(view).includes(`${FORGE}/`);

  it("SRC-07, FRESH-04: off, it's gone with the answer and not fetched, the rest of config.json is kept, and on again it's back", async () => {
    const forge = forgeHost();
    const live = vi.spyOn(forge.source, "live");
    const ask = await plugin(false, { hostsOff: [" Other.example"], orgs: ["acme"], extra: { mine: 1 } }, gitLab(forge));
    await vi.waitFor(async () => expect(shown(await ask("attention.get", { cached: true }))).toBe(true));
    const off = (await ask("config.set-host", { host: FORGE, on: false })) as HostSwitched;
    expect(shown(off.view)).toBe(false);
    expect(off.host).toMatchObject({ host: FORGE, off: true });
    expect(saved()).toEqual({ hostsOff: [" Other.example", FORGE], orgs: ["acme"], extra: { mine: 1 } });
    live.mockClear();
    expect(shown(await ask("attention.get", { refresh: "live" }))).toBe(false);
    expect(live).not.toHaveBeenCalled();
    const on = (await ask("config.set-host", { host: FORGE, on: true })) as HostSwitched;
    expect(shown(on.view)).toBe(true);
    expect(on.host).toMatchObject({ off: false, status: { login: "me" } });
    expect(saved().hostsOff).toEqual([" Other.example"]);
  });

  it("SRC-07, ATT-18: with every host off nothing is calm and the checklist is due; its button brings one back, and neither is lost to quick taps", async () => {
    const ask = await plugin(false, {}, gitLab(forgeHost()));
    await Promise.all(["github.com", FORGE].map((host) => ask("config.set-host", { host, on: false })));
    expect(saved().hostsOff.sort()).toEqual([FORGE, "github.com"]);
    const view = (await ask("attention.get", {})) as AttentionView;
    expect(view.everyHostOff).toBe(true);
    expect([isClear(view), waitingClear(view), historyClear(view, 0), nextUpClear(view)]).toEqual([false, false, false, "setup"]);
    const status = (await ask("setup.status", {})) as SetupStatus;
    expect(blocks(status)).toBe(true);
    const help = hostLines(status).find(({ title }) => title.startsWith(FORGE))?.help as { switchOn: string };
    await ask("config.set-host", { host: help.switchOn, on: true });
    const back = (await ask("attention.get", { cached: true })) as AttentionView;
    expect(back.everyHostOff).toBeUndefined();
    expect(shown(back)).toBe(true);
    expect(blocks((await ask("setup.status", {})) as SetupStatus)).toBe(false);
  });

  it("SRC-07: when saving fails it says why and the host stays as it was, and one that isn't here is refused", async () => {
    const ask = await plugin(false, { refreshMinutes: "soon" }, gitLab(forgeHost()));
    await expect(ask("config.set-host", { host: FORGE, on: false })).rejects.toThrow("config.json is invalid");
    expect(saved()).toEqual({ refreshMinutes: "soon" });
    expect(((await ask("setup.status", {})) as SetupStatus).hosts).toMatchObject([{ off: false }, { host: FORGE, off: false }]);
    await expect(ask("config.set-host", { host: "elsewhere.example", on: false })).rejects.toThrow("elsewhere.example");
  });

  it("GH-01, SRC-07: sign-ins are asked when Settings or the checklist opens, not with refreshes or while it's off", async () => {
    const ask = await plugin(false);
    const asked = () => gh.runGh.mock.calls.filter(([args]) => args[1] === "user").length;
    for (const refresh of ["live", "history", undefined]) await ask("attention.get", { refresh });
    await ask("config.coverage", {});
    await ask("config.set-host", { host: "github.com", on: false });
    await ask("setup.status", {});
    expect(asked()).toBe(0);
    await ask("config.set-host", { host: "github.com", on: true });
    expect(asked()).toBeGreaterThan(0);
  });
});

describe("a target's source", () => {
  it("PRS-04, PRS-10, UPS-03: a target on GitHub is GitHub's, which only merges or updates the head I saw", async () => {
    const ask = await plugin(false);
    for (const name of ["pr.update-branch", "pr.merge", "pr.auto-merge"]) {
      gh.graphql.mockClear();
      await ask(name, { key, target: pr, on: true });
      // The refreshes behind it ask too.
      const changes = gh.graphql.mock.calls.map(([, variables]) => variables).filter((variables) => variables?.id);
      expect(changes, name).toEqual([expect.objectContaining({ id: "PR_7", oid: "seen" })]);
    }
  });

  it("PRS-04, PRS-10, UPS-03: without the head I saw, none of them is sent; turning auto-merge off needs none", async () => {
    const ask = await plugin(false);
    const unseen = { ...pr, headRefOid: undefined };
    const changes = () => gh.graphql.mock.calls.filter(([, variables]) => variables?.id);
    for (const name of ["pr.update-branch", "pr.merge", "pr.auto-merge"])
      await expect(ask(name, { key, target: unseen, on: true }), name).rejects.toThrow("Attention Span doesn't know the latest commit of acme/shop#7. Refresh and try again.");
    expect(changes()).toEqual([]);
    expect(await ask("attention.get", { cached: true })).toMatchObject({ pending: 0 });
    await ask("pr.auto-merge", { key, target: unseen, on: false });
    expect(changes()).toHaveLength(1);
  });

  it("SAFE-01: a host with no source is refused by name, and nothing is asked of GitHub about it", async () => {
    const ask = await plugin(false);
    const elsewhere = { ...pr, repo: "gitlab.com/acme/shop" };
    for (const [name, input] of requests(elsewhere)) await expect(ask(name, input), name).rejects.toThrow("Attention Span doesn't work with gitlab.com yet.");
    // The sheet of an item here, whose PR is there.
    await expect(ask("item.details", { subject: { kind: "issue", repo: "acme/shop", number: 1 }, target: elsewhere, checks: true })).rejects.toThrow("gitlab.com");
    expect([...gh.runGh.mock.calls, ...gh.graphql.mock.calls].filter((call) => /gitlab|PR_7|IC_1/.test(JSON.stringify(call)))).toEqual([]);
    // Nor does its card say anything was done.
    expect(await ask("attention.get", { cached: true })).toMatchObject({ pending: 0 });
  });

  it("SAFE-01: a change its host can't make is refused by name before the host is asked, and the rest still works there", async () => {
    // Bitbucket's, where an update is done once it answers: GitLab's is left to a fetch, which a refused one asks for too.
    const other = mockAdapter("bitbucket", Date.now, { hosts: [mockHost("bitbucket", FORGE, Date.now, { has: fixtureHas(FORGE, new Date()) })] });
    const sent: string[] = [];
    // What's asked of it; hearing whose cards show asks it nothing.
    const spied = Object.entries(other.source(FORGE)).map(([name, does]) => [
      name,
      typeof does === "function" && name !== "cardsOf" ? (...args: never[]) => (sent.push(name), (does as (...args: never[]) => unknown)(...args)) : does,
    ]);
    const source = { ...(Object.fromEntries(spied) as Source), ...only() };
    const ask = await plugin(false, {}, { ...other, source: () => source });
    await ask("attention.get", { refresh: "live" });
    const there = requests({ ...pr, repo: `${FORGE}/acme/shop` });
    const changes = there.slice(0, 13);
    sent.length = 0;
    for (const [name, input] of changes) await expect(ask(name, input), name).rejects.toThrow(/^Attention Span can't .* on git\.example\.com yet\.$/);
    expect(sent).toEqual([]);
    expect(await ask("attention.get", { cached: true })).toMatchObject({ pending: 0 });
    for (const [name, input] of there.slice(13)) await ask(name, input);
  });

  it("SAFE-01, PRS-09: a rerun goes nowhere but to its target's repository, whatever else it names", async () => {
    const ask = await plugin(false);
    await expect(ask("checks.rerun", { key, repo: "acme/shop", target: { ...pr, repo: "gitlab.com/acme/shop" }, failing })).rejects.toThrow("gitlab.com");
    await expect(ask("checks.rerun", { key, repo: "acme/shop", failing })).rejects.toThrow(); // an older app's, which didn't send the target
    expect(gh.runGh.mock.calls.filter((call) => JSON.stringify(call).includes("rerun"))).toEqual([]);
  });

  it("PRS-09: a rerun is of each run that failed, of the whole stack, and of its failed jobs only", async () => {
    const ask = await plugin(false);
    await ask("checks.rerun", { key, target: pr, failing });
    const sent = gh.runGh.mock.calls.map(([args]) => args.join(" ")).filter((args) => args.includes("rerun"));
    expect(sent).toEqual([1, 2, 5].map((id) => `run rerun ${id} --failed --repo acme/shop`));
  });

  it("NXT-11: an issue is closed for the reason I chose", async () => {
    const ask = await plugin(false);
    for (const reason of ["completed", "not_planned"]) await ask("issue.close", { key, target: { ...pr, kind: "issue" }, reason });
    const sent = gh.runGh.mock.calls.map(([args]) => args.join(" ")).filter((args) => args.includes("close"));
    expect(sent).toEqual(["completed", "not planned"].map((reason) => `issue close 7 --repo acme/shop --reason ${reason}`));
  });

  it("SAFE-01: a preview answers every request on what it shows and runs no CLI, and refuses other hosts too", async () => {
    const ask = await plugin(true);
    expect(await ask("attention.get", { refresh: "live" })).toMatchObject({ fixture: true });
    // Each change on a card that offers it, in an order its host can follow: a PR of mine merged last, another closed, and an
    // issue nobody has claimed, given back, closed and reopened.
    const shown = (number: number, kind: Target["kind"] = "pr"): Target => ({ ...pr, kind, number, id: `PR_${number}`, stack: [{ number, head: `branch-${number}`, base: "main" }] });
    const on = (number: number, kind?: Target["kind"]) => requests(shown(number, kind)).map(([name, input]): [string, object] => [name, { ...input, key: `acme/shop#${number}` }]);
    const asked = (list: [string, object][], ...names: string[]) => list.filter(([name]) => names.includes(name));
    const changes = [...on(103).filter(([name]) => !["pr.merge", "pr.close"].includes(name) && !name.startsWith("issue.")), ...asked(on(103), "pr.merge"), ...asked(on(108), "pr.close")];
    for (const [name, input] of [...changes, ...asked(on(160, "issue"), "issue.claim", "issue.unclaim", "issue.close", "issue.reopen")]) await ask(name, input);
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ host: "github.com", status: { found: true, login: "me" } }] });
    expect(await ask("config.check-coverage", { kind: "repo", name: "github.com/ACME/Shop" })).toEqual({ name: "acme/shop", error: null });
    expect(await ask("config.my-orgs", {})).toEqual({ orgs: ["acme", "globex"] });
    for (const [name, input] of requests({ ...pr, repo: "gitlab.com/acme/shop" })) await expect(ask(name, input), name).rejects.toThrow("gitlab.com");
    expect(ran).not.toHaveBeenCalled();
  });
});
