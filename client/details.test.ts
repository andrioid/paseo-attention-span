import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { Item, ItemDetails } from "../shared/attention";
import { repoPlace } from "../shared/identity";
import { issue, item } from "../shared/test-builders";
import { type FetchDetails, fetchTarget, issueDetailsQueries, itemDetailsQueries, type ItemQueries, joinDetails, prefetchDetails } from "./details";

const REPO = "acme/shop";
const ISSUE = "jira.example.com/OPS-87";
const pr = (number: number) => ({ kind: "pr" as const, repo: REPO, number, title: "t", url: `u${number}`, stack: [{ number, head: "h", base: "main" }] });
const under = (key: string, number: number, fields: Partial<Item> = {}) => item(key, "ci", { kind: "issue", target: pr(number), actions: ["fix", "rerun"], ...fields });

// The server as it answers: each host only knows its own, and one request is of one host.
function asking() {
  const asked: string[] = [];
  let down: string | undefined;
  const fetch: FetchDetails = async ({ subject, target, checks }) => {
    const { host } = repoPlace(subject.repo);
    asked.push(host);
    if (target && repoPlace(target.repo).host !== host) throw new Error("not on the same host");
    if (host === down) throw new Error("down");
    return {
      size: target?.kind === "pr" ? { additions: target.number, deletions: 0, files: 1 } : undefined,
      linked: [{ number: subject.number, title: subject.kind, url: "u", state: "OPEN" }],
      failing: checks ? [{ pr: target!.number, checks: [], runs: [] }] : [],
    };
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const sheet = async (queries: ItemQueries): Promise<ItemDetails | undefined> => {
    prefetchDetails(client, queries);
    await new Promise((resolve) => setTimeout(resolve));
    return joinDetails(client.getQueryData(queries.subject.queryKey), client.getQueryData(queries.target.queryKey));
  };
  return { asked, fetch, client, sheet, fail: (host: string) => void (down = host) };
}

describe("a sheet's details", () => {
  it("ATT-06, GH-01: of an issue and its pull request on one host take one request, also when it's opened again", async () => {
    const { asked, fetch, sheet } = asking();
    for (const fields of [under(`${REPO}#90`, 103), under(`${REPO}#90`, 103), item(`${REPO}#103`, "ready", { target: pr(103) })]) {
      expect((await sheet(itemDetailsQueries(fields, fetch)))?.size?.additions).toBe(103);
    }
    expect(asked.length).toBeLessThanOrEqual(2);
  });

  it("ATT-06: of an issue and its change on two hosts are each asked of their own, and shown as one", async () => {
    const { asked, fetch, sheet } = asking();
    expect(await sheet(itemDetailsQueries(under(ISSUE, 103), fetch))).toEqual({
      size: { additions: 103, deletions: 0, files: 1 },
      linked: [expect.objectContaining({ number: 87 })],
      failing: [expect.objectContaining({ pr: 103 })],
    });
    expect(new Set(asked)).toEqual(new Set(["github.com", "jira.example.com"]));
  });

  it("ATT-06, GH-01: cards that share an issue share its fetch, Next up's too", async () => {
    const { asked, fetch, sheet } = asking();
    for (const number of [103, 104]) expect((await sheet(itemDetailsQueries(under(ISSUE, number), fetch)))?.size?.additions).toBe(number);
    expect((await sheet(issueDetailsQueries(issue(ISSUE), fetch)))?.linked).toHaveLength(1);
    expect(asked.filter((host) => host !== "github.com").length).toBeLessThanOrEqual(1);
  });

  it("ATT-06: an issue in Doing and in Next up on one host don't share what each fetched", async () => {
    const { fetch, sheet } = asking();
    expect((await sheet(itemDetailsQueries(under(`${REPO}#90`, 103), fetch)))?.size).toBeDefined();
    expect((await sheet(issueDetailsQueries(issue(`${REPO}#90`), fetch)))?.size).toBeUndefined();
  });

  it.each(["jira.example.com", "github.com"])("ATT-06: %s failing leaves what the other answered", async (host) => {
    const { fetch, sheet, fail } = asking();
    fail(host);
    const details = await sheet(itemDetailsQueries(under(ISSUE, 103), fetch));
    expect([!!details?.size, details?.linked.length]).toEqual(host === "github.com" ? [false, 1] : [true, 0]);
  });

  it("PRS-09: Rerun pressed before they're in asks the target's host alone", async () => {
    const { asked, fetch, client } = asking();
    expect((await fetchTarget(client, itemDetailsQueries(under(ISSUE, 103), fetch))).failing).toHaveLength(1);
    expect(asked).toEqual(["github.com"]);
  });
});
