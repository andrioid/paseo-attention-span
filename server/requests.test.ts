import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Target } from "../shared/attention";
import { blocks, hostLines } from "../shared/hosts";
import type { HostSwitched, SetupStatus } from "../shared/setup";
import { historyClear, isClear, nextUpClear, waitingClear } from "../shared/still";
import { type MockAdapter, mockAdapter, mockHost } from "./mock/source";
import type { Adapter, Source } from "./source";
import { check, gitHub, SHOP } from "./github/fake";
import { gitHubOnGh } from "./github/source";
import { fixtureHas, never, only, plugin, settle } from "./test-harness";

// What the server does with the app's requests, as index.server.ts handles them.

let site = gitHub();
const ran = vi.hoisted(() => vi.fn());
// gh is the made-up GitHub's; any other CLI running is a failure.
vi.mock("node:child_process", () => {
  const run = (...args: unknown[]) => {
    ran(...args);
    throw new Error("a CLI ran");
  };
  return { spawn: (command: string, args: string[]) => (command === "gh" ? site.spawn(args) : run(command, args)), execFile: run, exec: run };
});

const FORGE = "git.example.com";
// A GitLab of mine there, with the whole fixture as it is now, signed in to.
const forgeHost = () => mockHost("gitlab", FORGE, Date.now, { settleMs: 5_000, has: fixtureHas(FORGE, new Date()) });
// GitLab's adapter, listing these.
const gitLab = (...hosts: ReturnType<typeof forgeHost>[]): MockAdapter => mockAdapter("gitlab", Date.now, { hosts });

// The plugin on an empty settings folder, in a preview or not; without one, gh is the made-up GitHub's. Other hosts are the
// ones `other` lists.
const started = async (fixture: boolean, config = {}, other: Adapter = gitLab()) => (await plugin({ fixture, config, adapters: [gitHubOnGh(Date.now), other] })).ask;

beforeEach(() => {
  site = gitHub();
  ran.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());
// What was asked of gh, with each GraphQL request's variables.
const asked = () => site.requests.map(({ args, operation }) => JSON.stringify([args, operation]));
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
    const ask = await started(false);
    await ask("attention.get", { cached: true }); // started
    site.hangs = () => true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const asking = ask("setup.status", {});
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await asking).toMatchObject({ hosts: [{ status: { found: true, login: null, error: "GitHub didn't answer within 10 s" } }] });
    } finally {
      vi.useRealTimers();
    }
    Object.assign(site, { hangs: null, missing: true });
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ status: { found: false } }] });
  });

  it("SET-01, SRC-02, NXT-04: GitHub's adapter answers through gh, also while it's signed out", async () => {
    const ask = await started(false);
    site.me = null;
    const signedOut = "To get started with GitHub CLI, please run:  gh auth login";
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ host: "github.com", off: false, status: { found: true, login: null, error: signedOut } }] });
    expect(await ask("config.check-coverage", { kind: "org", name: "acme" })).toEqual({ name: null, error: signedOut });
    site.me = "me";
    expect(await ask("config.check-coverage", { kind: "repo", name: "github.com/ACME/Shop" })).toEqual({ name: "acme/shop", error: null });
    expect(await ask("config.my-orgs", {})).toEqual({ orgs: ["acme"] });
  });

  it("SET-01, SRC-01: with GitHub switched off gh isn't run", async () => {
    const ask = await started(false, { hostsOff: ["github.com"] });
    expect(await ask("setup.status", {})).toMatchObject({ hosts: [{ host: "github.com", off: true, status: null }] });
    await expect(ask("config.my-orgs", {})).rejects.toThrow("github.com is switched off in config.json.");
    expect(site.requests).toEqual([]);
  });

  it("SRC-01: a host switched off isn't asked while the plugin starts, either", async () => {
    for (const [name, input] of requests(pr)) {
      const ask = await started(false, { hostsOff: ["github.com"] });
      await expect(ask(name, input), name).rejects.toThrow("github.com is switched off in config.json.");
    }
    expect(site.requests).toEqual([]);
  });

  it("SRC-02, NXT-04: what's saved of GitHub keeps all that's GitLab's, and what it doesn't know", async () => {
    const before = { $note: 1, gitlab: { $kept: 1, groups: ["acme"], nextUp: { projects: ["ops/infra"], priority: { field: "severity", order: ["2"] } } } };
    const ask = await started(false, before);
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
    const ask = await started(false, {}, other);
    expect(hostLines(await ask<SetupStatus>("setup.status", {})).map(({ title }) => title)).toContain("GitLab couldn't be checked: GitLab couldn't tell where it's signed in.");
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
      const ask = await started(false, {}, other());
      await ask("attention.get", { cached: true }); // started
      const asked = ask<SetupStatus>("setup.status", {});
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
    const ask = await started(false, {}, gitLab(forge));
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
    const ask = await started(false, { hostsOff: [" Other.example"], orgs: ["acme"], extra: { mine: 1 } }, gitLab(forge));
    await vi.waitFor(async () => expect(shown(await ask("attention.get", { cached: true }))).toBe(true));
    const off = await ask<HostSwitched>("config.set-host", { host: FORGE, on: false });
    expect(shown(off.view)).toBe(false);
    expect(off.host).toMatchObject({ host: FORGE, off: true });
    expect(saved()).toEqual({ hostsOff: [" Other.example", FORGE], orgs: ["acme"], extra: { mine: 1 } });
    live.mockClear();
    expect(shown(await ask("attention.get", { refresh: "live" }))).toBe(false);
    expect(live).not.toHaveBeenCalled();
    const on = await ask<HostSwitched>("config.set-host", { host: FORGE, on: true });
    expect(shown(on.view)).toBe(true);
    expect(on.host).toMatchObject({ off: false, status: { login: "me" } });
    expect(saved().hostsOff).toEqual([" Other.example"]);
  });

  it("SRC-07, ATT-18: with every host off nothing is calm and the checklist is due; its button brings one back, and neither is lost to quick taps", async () => {
    const ask = await started(false, {}, gitLab(forgeHost()));
    await Promise.all(["github.com", FORGE].map((host) => ask("config.set-host", { host, on: false })));
    expect(saved().hostsOff.sort()).toEqual([FORGE, "github.com"]);
    const view = await ask<AttentionView>("attention.get", {});
    expect(view.everyHostOff).toBe(true);
    expect([isClear(view), waitingClear(view), historyClear(view, 0), nextUpClear(view)]).toEqual([false, false, false, "setup"]);
    const status = await ask<SetupStatus>("setup.status", {});
    expect(blocks(status)).toBe(true);
    const help = hostLines(status).find(({ title }) => title.startsWith(FORGE))?.help as { switchOn: string };
    await ask("config.set-host", { host: help.switchOn, on: true });
    const back = await ask<AttentionView>("attention.get", { cached: true });
    expect(back.everyHostOff).toBeUndefined();
    expect(shown(back)).toBe(true);
    expect(blocks(await ask<SetupStatus>("setup.status", {}))).toBe(false);
  });

  it("SRC-07: when saving fails it says why and the host stays as it was, and one that isn't here is refused", async () => {
    const ask = await started(false, { refreshMinutes: "soon" }, gitLab(forgeHost()));
    await expect(ask("config.set-host", { host: FORGE, on: false })).rejects.toThrow("config.json is invalid");
    expect(saved()).toEqual({ refreshMinutes: "soon" });
    expect((await ask<SetupStatus>("setup.status", {})).hosts).toMatchObject([{ off: false }, { host: FORGE, off: false }]);
    await expect(ask("config.set-host", { host: "elsewhere.example", on: false })).rejects.toThrow("elsewhere.example");
  });

  it("GH-01, SRC-07: sign-ins are asked when Settings or the checklist opens, not with refreshes or while it's off", async () => {
    const ask = await started(false);
    const asked = () => site.requests.filter(({ args }) => args.join(" ").startsWith("api user")).length;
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
    site.repo(SHOP, { autoMergeAllowed: true });
    const mine = site.pr(7, { behind: 2, decision: "APPROVED" });
    const ask = await started(false);
    const seen = () => ({ ...pr, headRefOid: site.head(mine).oid });
    const before = seen();
    mine.commits.push(site.commit()); // pushed to since
    for (const name of ["pr.update-branch", "pr.auto-merge", "pr.merge"]) await expect(ask(name, { key, target: before, on: true }), name).rejects.toThrow();
    expect([mine.state, mine.behind, mine.autoMerge]).toEqual(["OPEN", 2, null]);
    await ask("pr.update-branch", { key, target: seen() });
    await ask("pr.auto-merge", { key, target: seen(), on: true });
    expect([mine.behind, mine.autoMerge]).toEqual([0, expect.anything()]);
    await ask("pr.merge", { key, target: seen() });
    expect(mine.state).toBe("MERGED");
  });

  it("PRS-04, PRS-10, UPS-03: without the head I saw, none of them is done; turning auto-merge off needs none", async () => {
    site.repo(SHOP, { autoMergeAllowed: true });
    const mine = site.pr(7, { behind: 2, decision: "APPROVED", autoMerge: { enabledAt: site.ago(0), method: "SQUASH" } });
    const ask = await started(false);
    const unseen = { ...pr, headRefOid: undefined };
    for (const name of ["pr.update-branch", "pr.merge", "pr.auto-merge"])
      await expect(ask(name, { key, target: unseen, on: true }), name).rejects.toThrow("Attention Span doesn't know the latest commit of acme/shop#7. Refresh and try again.");
    expect([mine.state, mine.behind]).toEqual(["OPEN", 2]);
    expect(await ask("attention.get", { cached: true })).toMatchObject({ pending: 0 });
    await ask("pr.auto-merge", { key, target: unseen, on: false });
    expect(mine.autoMerge).toBeNull();
  });

  it("SAFE-01: a host with no source is refused by name, and nothing is asked of GitHub about it", async () => {
    const ask = await started(false);
    const elsewhere = { ...pr, repo: "gitlab.com/acme/shop" };
    for (const [name, input] of requests(elsewhere)) await expect(ask(name, input), name).rejects.toThrow("Attention Span doesn't work with gitlab.com yet.");
    // The sheet of an item here, whose PR is there.
    await expect(ask("item.details", { subject: { kind: "issue", repo: "acme/shop", number: 1 }, target: elsewhere, checks: true })).rejects.toThrow("gitlab.com");
    expect(asked().filter((request) => /gitlab|PR_7|IC_1/.test(request))).toEqual([]);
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
    const ask = await started(false, {}, { ...other, source: () => source });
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
    const ask = await started(false);
    await expect(ask("checks.rerun", { key, repo: "acme/shop", target: { ...pr, repo: "gitlab.com/acme/shop" }, failing })).rejects.toThrow("gitlab.com");
    await expect(ask("checks.rerun", { key, repo: "acme/shop", failing })).rejects.toThrow(); // an older app's, which didn't send the target
    expect(asked().filter((request) => request.includes("rerun"))).toEqual([]);
  });

  it("PRS-09: a rerun is of each run that failed, of the whole stack, and of its failed jobs only", async () => {
    const runs = [site.run(), site.run(), site.run()];
    const [lint, build, test, e2e] = [
      check("lint", "FAILURE", { run: runs[0].id }),
      check("build", "SUCCESS", { run: runs[0].id }),
      check("test", "FAILURE", { run: runs[1].id }),
      check("e2e", "FAILURE", { run: runs[2].id }),
    ];
    site.pr(7, { commits: [site.commit(undefined, [lint, build, test])] });
    site.pr(8, { commits: [site.commit(undefined, [e2e])] });
    const ask = await started(false);
    const stack = [
      { pr: 7, checks: [{ name: "lint", rerunnable: true }], runs: runs.slice(0, 2).map(({ id }) => ({ id, attempt: 1 })) },
      { pr: 8, checks: [], runs: [{ id: runs[2].id, attempt: 1 }] },
    ];
    await ask("checks.rerun", { key, target: pr, failing: stack });
    expect(runs.map(({ attempt }) => attempt)).toEqual([2, 2, 2]);
    expect([lint, build, test, e2e].map(({ conclusion }) => conclusion)).toEqual([null, "SUCCESS", null, null]);
  });

  it("NXT-11: an issue is closed for the reason I chose", async () => {
    const issue = site.issue(7);
    const ask = await started(false);
    const target = { ...pr, kind: "issue" };
    const reasons: (string | null)[] = [];
    for (const reason of ["completed", "not_planned"]) {
      await ask("issue.close", { key, target, reason });
      reasons.push(issue.stateReason);
      await ask("issue.reopen", { key, target });
    }
    expect(reasons).toEqual(["COMPLETED", "NOT_PLANNED"]);
  });

  it("SAFE-01: a preview answers every request on what it shows and runs no CLI, and refuses other hosts too", async () => {
    const ask = await started(true);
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
    expect([ran.mock.calls, site.requests]).toEqual([[], []]);
  });
});
