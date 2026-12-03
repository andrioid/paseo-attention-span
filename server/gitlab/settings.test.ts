import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import type { ConfigStatus, CoverageCheck, IssueField } from "../../shared/setup";
import { gitLab, user } from "./fake";
import type * as Ports from "../port";
import type { Store } from "../store";

// What Settings chooses on GitLab, from the app's requests to what's answered, kept and shown next. GitLab and glab are made up.

const HOST = "git.example.com";
// Groups and projects are found whatever their case, and one that moved at its old path; I belong to some groups.
function made() {
  const site = gitLab({ host: HOST, now: Date.now });
  site.group("Acme", { member: false });
  for (const path of ["Acme/Platform", "ops"]) site.group(path);
  site.project("Acme/Platform/billing").formerly = ["old/billing"];
  // Issues nobody has, which say how severe they are.
  for (const iid of [1, 2]) site.issue(iid, { project: "Acme/shop", labels: [`severity::${iid}`], createdAt: new Date().toISOString() });
  return site;
}
let site = made();
let stop = () => {};
let dir = "";
const before = {
  $note: "mine",
  orgs: ["ours"],
  hostsOff: ["github.com"],
  nextUp: { mine: true, effort: { field: "Effort", order: ["S"] } },
  gitlab: { $kept: 1, projects: ["ops/infra"], nextUp: { $too: 2, priority: { field: "severity", order: ["2", "1"] } } },
};
const file = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

async function plugin(config: string = JSON.stringify(before)) {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), "attention-span-"));
  writeFileSync(join(dir, "config.json"), config);
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", "");
  vi.doMock("../port", async (original) => {
    const port = await original<typeof Ports>();
    const { gitLabHost } = await import("./source");
    return { ...port, realPort: (store: Store) => ({ ...port.realPort(store), adapters: [gitLabHost((args, options) => site.run(args, options))] }) };
  });
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const { default: contribute } = await import("../../index.server");
  stop = contribute({ handle: (rpc: { name: string }, handler: never) => void handlers.set(rpc.name, handler), on: () => {} } as never);
  const ask = async <T>(name: string, input: object = {}) => (await handlers.get(name)!({ host: HOST, ...input }, { paseo: {} })) as T;
  await vi.waitFor(async () => expect((await ask<{ hosts: { host: string }[] }>("setup.status")).hosts.map(({ host }) => host)).toContain(HOST));
  return {
    ask,
    check: (kind: string, name: string) => ask<CoverageCheck>("config.check-coverage", { kind, name }),
    chosen: async () => (await ask<ConfigStatus>("config.coverage")).gitlab!,
    view: () => ask<AttentionView>("attention.get", { cached: true }),
  };
}

beforeEach(() => {
  site = made();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stop();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(site.writes()).toEqual([]);
});

describe("adding on GitLab", () => {
  it.each([
    ["org", " ACME/platform/ ", "Acme/Platform"],
    ["org", `https://${HOST}/groups/acme/platform/-/issues`, "Acme/Platform"],
    ["org", "acme", "Acme"],
    ["repo", "Acme/platform/BILLING", "Acme/Platform/billing"],
    ["repo", `${HOST}/acme/platform/billing/-/merge_requests/1`, "Acme/Platform/billing"],
    ["repo", "old/billing", "Acme/Platform/billing"],
  ])("SRC-02: the %s %j is added under the exact name it has", async (kind, name, exact) => {
    expect(await (await plugin()).check(kind, name)).toEqual({ name: exact, error: null });
  });

  it.each([
    ["org", "acme/platform/billing", /wasn't found as a group on git\.example\.com/],
    ["repo", "acme/platform", /wasn't found as a project/],
    ["repo", "billing", /project's path/],
    ["org", "", /group's path/],
    ["org", "https://gitlab.com/acme", /wasn't found as a group|group's path/],
    ["repo", "acme/../users/1?x=", /project's path/],
    ["org", "acme --method DELETE", /group's path/],
  ])("SRC-02: the %s %j isn't, and it says why", async (kind, name, error) => {
    const { check } = await plugin();
    expect((await check(kind, name)).error).toMatch(error);
  });

  it("SRC-02: an error isn't taken for a typo", async () => {
    const { check } = await plugin();
    site.me = null;
    await expect(check("org", "acme")).rejects.toThrow(/401/);
  });

  it("NXT-04: groups I belong to are offered, by their whole path", async () => {
    expect(await (await plugin()).ask("config.my-orgs")).toEqual({ orgs: ["Acme/Platform", "ops"] });
  });
});

describe("saving what GitLab covers", () => {
  it("SRC-02, FRESH-04: it's kept beside everything else in the file, GitHub's as it was, and the lists follow", async () => {
    site.issue(7, { project: "Acme/shop", assignees: [user("me")] });
    site.issue(8, { project: "ops/infra", assignees: [user("me")] });
    const { ask, chosen, view } = await plugin();
    await ask("config.set-coverage", { orgs: ["Acme"], repos: [] });
    expect(await chosen()).toMatchObject({ orgs: ["Acme"], repos: [], fields: { priority: "severity" } });
    expect(file()).toEqual({ ...before, gitlab: { ...before.gitlab, groups: ["Acme"], projects: [] } });
    expect((await view()).assigned.map(({ number }) => number)).toEqual([7]);
  });

  it("NXT-04: Next up's sources and label scopes are saved apart, an order kept, and GitHub's as they were", async () => {
    const { ask, chosen, view } = await plugin();
    await ask("config.set-next-up", { mine: false, orgs: [], repos: ["Acme/shop"] });
    expect((await view()).unclaimed.map(({ number, priority }) => [number, priority])).toEqual([
      [2, "2"],
      [1, "1"],
    ]);
    await ask("config.set-next-up-fields", { priority: "Severity" });
    expect((await view()).unclaimed.map(({ number }) => number)).toEqual([2, 1]);
    await ask("config.set-next-up-fields", { priority: null, scope: "area" });
    expect((await view()).unclaimed.map(({ priority }) => priority)).toEqual([undefined, undefined]);
    expect(await chosen()).toMatchObject({ nextUp: { mine: false, orgs: [], repos: ["Acme/shop"] }, fields: { priority: null, scope: "area" } });
    expect(file()).toEqual({ ...before, gitlab: { ...before.gitlab, nextUp: { $too: 2, mine: false, groups: [], projects: ["Acme/shop"], priority: null, scope: { field: "area" } } } });
  });

  it("FRESH-04: saves asked for together all last", async () => {
    const { ask, chosen } = await plugin();
    await Promise.all([
      ask("config.set-coverage", { orgs: ["Acme"], repos: [] }),
      ask("config.set-next-up", { mine: true, orgs: ["ops"], repos: [] }),
      ask("config.set-next-up-fields", { effort: "size" }),
    ]);
    expect(await chosen()).toEqual({ orgs: ["Acme"], repos: [], nextUp: { mine: true, orgs: ["ops"], repos: [] }, fields: { priority: "severity", effort: "size" } });
  });

  it.each(["{ broken", JSON.stringify({ gitlab: { groups: "acme" } })])("SRC-02: a file that can't be read, %s, isn't overwritten", async (broken) => {
    const { ask } = await plugin();
    writeFileSync(join(dir, "config.json"), broken);
    for (const [name, input] of [
      ["config.set-coverage", { orgs: ["Acme"], repos: [] }],
      ["config.set-next-up", { mine: true, orgs: [], repos: [] }],
      ["config.set-next-up-fields", { scope: null }],
    ] as const)
      await expect(ask(name, input)).rejects.toThrow(/config\.json/);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(broken);
    expect((await ask<ConfigStatus>("config.coverage")).error).toMatch(/config\.json/);
  });

  it("SRC-02: signed out, what's chosen stays and can be removed", async () => {
    const { ask, chosen } = await plugin();
    site.me = null;
    expect((await chosen()).repos).toEqual(["ops/infra"]);
    await ask("config.set-coverage", { orgs: [], repos: [] });
    expect((await chosen()).repos).toEqual([]);
  });
});

describe("the label scopes there are", () => {
  it("NXT-04: those where Next up looks are offered, merged whatever their case, numbers in order", async () => {
    site.project("ops/infra").labels = ["priority::10", "priority::2", "bug", "a::b::c"];
    site.project("other").labels = ["nope::1"];
    const { ask } = await plugin();
    const { fields } = await ask<{ fields: IssueField[] }>("config.issue-fields");
    expect(fields.map(({ name, options }) => [name, options])).toEqual([
      ["a::b", ["c"]],
      ["priority", ["2", "10"]],
    ]);
  });

  it("GH-01: in no more than 3 requests, however many places there are", async () => {
    const { ask } = await plugin(JSON.stringify({ gitlab: { groups: Array.from({ length: 60 }, (_, n) => `g${n}`) } }));
    await vi.waitFor(async () => expect((await ask<AttentionView>("attention.get", { cached: true })).feeds.history.refreshing).toBe(false));
    site.requests.length = 0;
    await ask("config.issue-fields");
    expect(site.requests.length).toBeLessThanOrEqual(3);
  });
});
