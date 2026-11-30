import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Target } from "../shared/attention";
import type * as Ports from "./port";
import type { Source } from "./source";
import type { Store } from "./store";
import { fixtureSource } from "./test-harness";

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

type Handler = (input: unknown, context: unknown) => unknown;

// The plugin on an empty settings folder, in a preview or not; without one, gh is the mock above. Other hosts are the ones
// `signedIn` answers with.
async function plugin(fixture: boolean, config = {}, signedIn: () => Promise<Source[]> = async () => []) {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "attention-span-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", fixture ? "1" : "");
  if (fixture) vi.doUnmock("./gh");
  else vi.doMock("./gh", () => ({ ...gh, FIXTURE: false }));
  vi.doMock("./port", async (original) => {
    const port = await original<typeof Ports>();
    return { ...port, realPort: (store: Store) => ({ ...port.realPort(store), adapters: [signedIn] }) };
  });
  const handlers = new Map<string, Handler>();
  const { default: contribute } = await import("../index.server");
  stop = contribute({ handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler), on: () => {} } as never) as () => void;
  return async (name: string, input: object) => handlers.get(name)!(input, { paseo: {} });
}

let stop = () => {};
beforeEach(() => {
  for (const mock of [ran, ...Object.values(gh)]) mock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {}); // the refreshes behind fail: this GitHub has nothing
  gh.runGh.mockResolvedValue({ code: 0, stdout: "[]", stderr: "" });
  gh.graphql.mockResolvedValue({});
  gh.graphqlResult.mockRejectedValue(new Error("offline"));
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const pr: Target = { kind: "pr", repo: "acme/shop", number: 7, title: "T", url: "u", id: "PR_7", headRefName: "feature", headRefOid: "seen", stack: [{ number: 7, head: "feature", base: "main" }] };
const key = "acme/shop#7";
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
  ["checks.rerun", { key, target, runIds: [1] }],
  ["pr.reviewer-choices", { target }],
  ["item.details", { subject: { kind: "pr", repo: target.repo, number: 7 }, target, checks: true }],
  ["repo.default-branch", { repo: target.repo }],
  ["session.context", { kind: "rebase", target }],
];

describe("setup and settings", () => {
  it("SET-01, SRC-02, NXT-04: GitHub's adapter answers through gh, also while it's signed out", async () => {
    const ask = await plugin(false);
    gh.runGh.mockResolvedValue({ code: 1, stdout: "", stderr: "signed out" });
    expect(await ask("setup.status", {})).toMatchObject({ gh: { found: true, login: null, error: "signed out" } });
    expect(await ask("config.check-coverage", { kind: "org", name: "acme" })).toEqual({ name: null, error: "signed out" });
    gh.graphql.mockResolvedValue({ viewer: { organizations: { nodes: [{ login: "acme" }] } } });
    expect(await ask("config.my-orgs", {})).toEqual({ orgs: ["acme"] });
  });

  it("SET-01, SRC-01: with GitHub switched off gh isn't run", async () => {
    const ask = await plugin(false, { hostsOff: ["github.com"] });
    expect(await ask("setup.status", {})).toMatchObject({ gh: null });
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

  it("SRC-01: a host signed in to since the start shows once Settings opens", async () => {
    const signedIn: Source[] = [];
    const ask = await plugin(false, {}, async () => [...signedIn]);
    const shown = async () => JSON.stringify(await ask("attention.get", { cached: true })).includes("git.example.com");
    await ask("attention.get", { cached: true });
    signedIn.push(fixtureSource("git.example.com", 5_000));
    expect(await shown()).toBe(false);
    await ask("config.coverage", {});
    await vi.waitFor(async () => expect(await shown()).toBe(true));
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

  it("SAFE-01, PRS-09: a rerun goes nowhere but to its target's repository, whatever else it names", async () => {
    const ask = await plugin(false);
    await expect(ask("checks.rerun", { key, repo: "acme/shop", target: { ...pr, repo: "gitlab.com/acme/shop" }, runIds: [1] })).rejects.toThrow("gitlab.com");
    await expect(ask("checks.rerun", { key, repo: "acme/shop", runIds: [1] })).rejects.toThrow(); // an older app's, which didn't send the target
    expect(gh.runGh.mock.calls.filter((call) => JSON.stringify(call).includes("rerun"))).toEqual([]);
  });

  it("SAFE-01: a preview answers every request and runs no CLI, and refuses other hosts too", async () => {
    const ask = await plugin(true);
    expect(await ask("attention.get", { cached: true })).toMatchObject({ fixture: true });
    for (const [name, input] of requests(pr)) await ask(name, input);
    expect(await ask("setup.status", {})).toMatchObject({ gh: { found: true, login: "me" } });
    expect(await ask("config.check-coverage", { kind: "repo", name: "github.com/ACME/Shop" })).toEqual({ name: "acme/shop", error: null });
    expect(await ask("config.my-orgs", {})).toEqual({ orgs: ["acme", "globex"] });
    for (const [name, input] of requests({ ...pr, repo: "gitlab.com/acme/shop" })) await expect(ask(name, input), name).rejects.toThrow("gitlab.com");
    expect(ran).not.toHaveBeenCalled();
  });
});
