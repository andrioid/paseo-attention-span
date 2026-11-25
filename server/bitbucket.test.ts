import { describe, expect, it, vi } from "vitest";
import { AttentionConfig } from "../shared/config";
import { BitbucketReader } from "./bitbucket";
import type { BbPr } from "./bitbucket-types";
import type { BktApi } from "./bkt";
import { fixtureBitbucket } from "./fixture";

const now = new Date("2026-11-25T12:00:00Z");
const config = AttentionConfig.parse({ bitbucket: { enabled: true, workspaces: ["acme"] } }).bitbucket;
const data = fixtureBitbucket(now);

// Bitbucket as bkt would answer, by path; every call is recorded.
function bitbucket(overrides: Record<string, () => unknown> = {}) {
  const calls: string[] = [];
  const api = vi.fn(async (path: string, params: Record<string, string> = {}) => {
    calls.push(path);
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

  it("SAFE-02: only ever asks Bitbucket for data", async () => {
    const { api } = bitbucket();
    await new BitbucketReader().read(config, now, 30, [], api);
    for (const call of (api as unknown as { mock: { calls: unknown[][] } }).mock.calls) expect(call.length).toBeLessThanOrEqual(3); // path, params, paging: no method or body
  });
});
