import { describe, expect, it, vi } from "vitest";
import { AttentionConfig } from "../shared/config";
import { BitbucketReader } from "./bitbucket";
import type { BbPr } from "./bitbucket-types";
import type { BktApi } from "./bkt";
import { fixtureBitbucket, fixtureBitbucketHistory } from "./fixture";

const now = new Date("2026-11-25T12:00:00Z");
const config = AttentionConfig.parse({ bitbucket: { enabled: true, workspaces: ["acme"] } }).bitbucket;
const data = fixtureBitbucket(now);

// Bitbucket as bkt would answer, by path; every call is recorded.
function bitbucket(overrides: Record<string, () => unknown> = {}) {
  const calls: string[] = [];
  const api = vi.fn(async (asked: string, params: Record<string, string> = {}) => {
    calls.push(asked);
    // Bitbucket's paths ignore case.
    const path = asked.toLowerCase();
    const hook = Object.entries(overrides).find(([at]) => path === at || (at.endsWith("/") && path.startsWith(at)));
    if (hook) return hook[1]();
    if (path === "/user") return data.me;
    if (path.startsWith("/workspaces/acme/pullrequests/")) return { values: data.mine };
    if (path === "/repositories/acme") return { values: [{ full_name: "acme/billing" }, { full_name: "acme/portal" }] };
    if (path === "/repositories/acme/billing/pullrequests") return { values: [] };
    if (path === "/repositories/acme/portal/pullrequests") return { values: data.reviewing };
    if (path.endsWith("/comments")) return { values: [] };
    if (path.endsWith("/commits")) return { values: [{ date: "2026-11-24T10:00:00+00:00" }] };
    if (path.endsWith("/statuses")) return { values: [] };
    throw new Error(`unexpected ${path} ${JSON.stringify(params)}`);
  }) as unknown as BktApi & { mock: { calls: unknown[][] } };
  return { api, calls };
}

describe("Bitbucket reader", () => {
  it("BB-01: reads a PR's comments again only when it changed", async () => {
    const reader = new BitbucketReader();
    const { api, calls } = bitbucket();
    await reader.read(config, now, 30, [], api);
    const first = calls.filter((path) => path.endsWith("/comments")).length;
    expect(first).toBe(data.mine.length + data.reviewing.length);
    await reader.read(config, now, 30, [], api);
    expect(calls.filter((path) => path.endsWith("/comments"))).toHaveLength(first);
    // Someone comments on #412: only it is read again.
    const changed = data.mine.map((pr): BbPr => (pr.id === 412 ? { ...pr, comment_count: 3, updated_on: "2026-11-25T11:00:00.000Z" } : pr));
    const { api: next, calls: nextCalls } = bitbucket({ "/workspaces/acme/pullrequests/": () => ({ values: changed }) });
    await reader.read(config, now, 30, [], next);
    expect(nextCalls.filter((path) => path.endsWith("/comments"))).toEqual(["/repositories/acme/billing/pullrequests/412/comments"]);
  });

  it("PRS-02, REV-02: a force-push counts as a push though the head commit's date is older, as after an amend", async () => {
    const reader = new BitbucketReader();
    const pr = { ...data.mine[0], source: { ...data.mine[0].source, commit: { hash: "aaa" } } };
    const { api } = bitbucket({ "/workspaces/acme/pullrequests/": () => ({ values: [pr] }) });
    const first = await reader.read(config, now, 30, [], api);
    expect(first.commits[`bitbucket.org/${pr.destination.repository.full_name}#${pr.id}`]).toBe("2026-11-24T10:00:00.000Z");
    const later = new Date(now.getTime() + 5 * 60_000);
    const pushed = { ...pr, source: { ...pr.source, commit: { hash: "bbb" } } };
    const { api: next } = bitbucket({ "/workspaces/acme/pullrequests/": () => ({ values: [pushed] }) });
    const second = await reader.read(config, later, 30, [], next);
    expect(second.commits[`bitbucket.org/${pr.destination.repository.full_name}#${pr.id}`]).toBe(later.toISOString());
  });

  it("BB-01: a PR with an open inline thread has its comments read again after 10 minutes, to see it resolved", async () => {
    const reader = new BitbucketReader();
    const pr = data.mine[0];
    const thread = { id: 1, created_on: "2026-11-24T09:00:00Z", content: { raw: "rename" }, inline: { path: "a.ts", to: 1 }, user: { display_name: "Dana" } };
    const { api, calls } = bitbucket({ "/workspaces/acme/pullrequests/": () => ({ values: [pr] }), [`/repositories/${pr.destination.repository.full_name}/pullrequests/${pr.id}/comments`]: () => ({ values: [thread] }) });
    const comments = () => calls.filter((path) => path.endsWith(`/${pr.id}/comments`)).length;
    await reader.read(config, now, 30, [], api);
    await reader.read(config, new Date(now.getTime() + 9 * 60_000), 30, [], api);
    expect(comments()).toBe(1);
    await reader.read(config, new Date(now.getTime() + 11 * 60_000), 30, [], api);
    expect(comments()).toBe(2);
  });

  it("BB-01: asks who bkt is signed in as again when the context changes, or when it didn't say", async () => {
    const reader = new BitbucketReader();
    let me: unknown = {};
    const { api, calls } = bitbucket({ "/user": () => me });
    await expect(reader.read(config, now, 30, [], api)).rejects.toThrow("didn't say who");
    me = data.me;
    await reader.read(config, now, 30, [], api);
    await reader.read(config, now, 30, [], api);
    expect(calls.filter((path) => path === "/user")).toHaveLength(2);
    await reader.read({ ...config, context: "work" }, now, 30, [], api);
    expect(calls.filter((path) => path === "/user")).toHaveLength(3);
  });

  it("BB-01: a repo that can't be asked for review requests costs only its own", async () => {
    const reader = new BitbucketReader();
    const { api } = bitbucket({
      "/repositories/acme/billing/pullrequests": () => {
        throw new Error("403 forbidden");
      },
    });
    const read = await reader.read(config, now, 30, [], api);
    expect(read.reviewing.map((pr) => pr.id)).toEqual([430]);
  });

  it("BB-01: fails when no repo can be asked, so the screen says so instead of showing nothing", async () => {
    const { api } = bitbucket({
      "/repositories/acme/": () => {
        throw new Error("401 unauthorized");
      },
    });
    await expect(new BitbucketReader().read(config, now, 30, [], api)).rejects.toThrow("401 unauthorized");
  });

  it("BB-01: asks which repos were recently active at most hourly", async () => {
    const reader = new BitbucketReader();
    const { api, calls } = bitbucket();
    await reader.read(config, now, 30, [], api);
    await reader.read(config, new Date(now.getTime() + 59 * 60_000), 30, [], api);
    expect(calls.filter((path) => path === "/repositories/acme")).toHaveLength(1);
    await reader.read(config, new Date(now.getTime() + 61 * 60_000), 30, [], api);
    expect(calls.filter((path) => path === "/repositories/acme")).toHaveLength(2);
  });

  it("BB-01: asks a project's repo for review requests without waiting for my PRs, and reads what it finds", async () => {
    let listMine!: () => void;
    const { api, calls } = bitbucket({
      "/workspaces/acme/pullrequests/": () => new Promise((resolve) => (listMine = () => resolve({ values: data.mine }))),
    });
    const read = new BitbucketReader().read(config, now, 30, ["remote:bitbucket.org/ACME/Portal"], api);
    await vi.waitFor(() => expect(calls).toContain(`/repositories/acme/portal/pullrequests/${data.reviewing[0].id}/comments`));
    listMine();
    const found = await read;
    expect(found.reviewing.map((pr) => pr.id)).toEqual(data.reviewing.map((pr) => pr.id));
    // Asked once, though it's both a project's and a recently active repo, spelled differently.
    expect(calls.filter((path) => /^\/repositories\/acme\/portal\/pullrequests$/i.test(path))).toHaveLength(1);
  });

  it("BB-01: runs at most 8 bkt calls at once", async () => {
    const repos = Array.from({ length: 20 }, (_, i) => `acme/repo${i}`);
    let running = 0;
    let most = 0;
    const { api } = bitbucket();
    const counting = (async (...args: Parameters<BktApi>) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
      return /\/repo\d+\//.test(args[0]) ? { values: [] } : api(...args);
    }) as BktApi;
    await new BitbucketReader().read({ ...config, repos }, now, 30, [], counting);
    expect(most).toBe(8);
  });

  it("SAFE-02: only ever asks Bitbucket for data", async () => {
    const { api } = bitbucket();
    await new BitbucketReader().read(config, now, 30, [], api);
    for (const call of (api as unknown as { mock: { calls: unknown[][] } }).mock.calls) expect(call.length).toBeLessThanOrEqual(3); // path, params, paging: no method or body
  });
});

describe("Bitbucket History reader", () => {
  const since = "2026-11-02T00:00:00.000Z";
  const history = fixtureBitbucketHistory(now);
  // Bitbucket as bkt would answer History's searches, each call recorded with its parameters.
  function merged(overrides: Record<string, () => unknown> = {}) {
    const calls: { path: string; params: Record<string, string> }[] = [];
    const api = (async (path: string, params: Record<string, string> = {}) => {
      calls.push({ path, params });
      const hook = overrides[path.toLowerCase()];
      if (hook) return hook();
      if (path === "/user") return history.me;
      if (path.startsWith("/workspaces/acme/pullrequests/")) return { values: history.merged };
      if (path === "/repositories/acme") return { values: [{ full_name: "acme/portal" }] };
      if (path === "/repositories/acme/billing/pullrequests") return { values: [] };
      if (path === "/repositories/acme/portal/pullrequests") return { values: history.reviewed };
      throw new Error(`unexpected ${path}`);
    }) as BktApi;
    return { api, calls };
  }

  it("BB-02: asks for my PRs merged since History's first Monday, and others' I'm a reviewer on in each repo", async () => {
    const { api, calls } = merged();
    const found = await new BitbucketReader().history(config, since, now, 30, [], api);
    expect(found.merged.map((pr) => pr.id)).toEqual([409, 406]);
    expect(found.reviewed.map((pr) => pr.id)).toEqual([311]);
    const mine = calls.find((call) => call.path.startsWith("/workspaces/acme/pullrequests/"))!;
    expect(mine.params.q).toBe(`state="MERGED" AND updated_on>${since}`);
    // The repos of my merged PRs and the recently active are asked, once each.
    const repos = calls.filter((call) => call.path.endsWith("/pullrequests") && call.path.startsWith("/repositories/"));
    expect(repos.map((call) => call.path).sort()).toEqual(["/repositories/acme/billing/pullrequests", "/repositories/acme/portal/pullrequests"]);
    expect(repos[0].params.q).toContain('reviewers.uuid="{me}"');
  });

  it("BB-02, HIS-01: a PR merged before the weeks, though updated in them, isn't listed", async () => {
    const old = { ...history.merged[0], closed_on: "2026-10-30T10:00:00+00:00", updated_on: "2026-11-20T10:00:00+00:00" };
    const { api } = merged({ "/workspaces/acme/pullrequests/{me}": () => ({ values: [old] }) });
    expect((await new BitbucketReader().history(config, since, now, 30, [], api)).merged).toEqual([]);
  });

  it("BB-02, HIS-02: a PR I was asked to review but never looked at isn't one I reviewed", async () => {
    const unseen = { ...history.reviewed[0], participants: [{ ...history.reviewed[0].participants[0], state: null, approved: false, participated_on: null }] };
    const { api } = merged({ "/repositories/acme/portal/pullrequests": () => ({ values: [unseen] }) });
    expect((await new BitbucketReader().history(config, since, now, 30, [], api)).reviewed).toEqual([]);
  });
});
