import { describe, expect, it } from "vitest";
import { AttentionConfig, nextUpSources } from "../../shared/config";
import { builders } from "./builders";
import { detailsQuery, HISTORY_SEARCHES, requiredChecks, searchQuery, searchVariables, unclaimedSearches } from "./queries";

// What Attention Span asks GitHub.

const NOW = new Date("2026-10-28T12:00:00Z"); // a Wednesday
const config = AttentionConfig.parse({ orgs: ["acme"] });

describe("searches", () => {
  it("SRC-01, GH-01: scopes every search to the configured orgs and repos", () => {
    const variables = searchVariables(AttentionConfig.parse({ orgs: ["acme"], repos: ["acme/web"] }), NOW);
    for (const query of Object.values(variables)) expect(query).toContain("org:acme repo:acme/web");
    expect(variables.reviews).toContain("user-review-requested:@me");
  });

  it("ATT-11: looks for my questions on my own issues however old, and on others' only lately", () => {
    const variables = searchVariables(config, NOW);
    expect(variables.asked).not.toContain("updated:");
    expect(variables.asked).toContain("commenter:@me");
    expect(variables.opened).toContain("-commenter:@me");
    expect(variables.opened).not.toContain("updated:");
    expect(variables.involved).toContain("involves:@me updated:>=");
  });

  it("HIS-04: asks for labels and issue types, bounded, with History's searches", () => {
    const query = searchQuery(HISTORY_SEARCHES);
    expect(query).toContain("issueType { name }");
    expect(query.match(/labels\(first: 20\) \{ nodes \{ name \} \}/g)).toHaveLength(3);
  });

  it("HIS-01: searches from midnight on the oldest week's Monday in the device's time zone, to the second", () => {
    const start = (now: string, timeZone?: string) => searchVariables(AttentionConfig.parse({ historyWeeks: 1 }), new Date(now), timeZone).merged.match(/merged:>=(\S+)/)![1];
    // Monday 01:00 in Tokyo is still Sunday in UTC.
    expect(start("2026-11-15T16:00:00Z", "Asia/Tokyo")).toBe("2026-11-15T15:00:00+00:00");
    expect(start("2026-11-15T16:00:00Z")).toBe("2026-11-09T00:00:00+00:00");
    // Sunday 23:00 in Los Angeles is already Monday in UTC.
    expect(start("2026-11-16T07:00:00Z", "America/Los_Angeles")).toBe("2026-11-09T08:00:00+00:00");
    expect(start("2026-11-16T07:00:00Z")).toBe("2026-11-16T00:00:00+00:00");
    // Weeks back across the end of daylight saving (1 November) start at that week's own midnight.
    const weeks = searchVariables(AttentionConfig.parse({ historyWeeks: 3 }), new Date("2026-11-11T12:00:00Z"), "America/Los_Angeles");
    expect(weeks.closed).toContain("closed:>=2026-10-26T07:00:00+00:00");
  });
});

describe("required checks", () => {
  it("PRS-14: counts only required checks; a check run passes as success, neutral or skipped", () => {
    const contexts = [
      { status: "COMPLETED", conclusion: "SUCCESS", isRequired: true },
      { status: "COMPLETED", conclusion: "SKIPPED", isRequired: true },
      { status: "COMPLETED", conclusion: "CANCELLED", isRequired: true },
      { status: "IN_PROGRESS", conclusion: null, isRequired: true },
      { state: "ERROR", isRequired: true },
      { state: "EXPECTED", isRequired: true },
      { status: "COMPLETED", conclusion: "FAILURE", isRequired: false },
      { state: "PENDING", isRequired: false },
    ];
    expect(requiredChecks(contexts)).toEqual({ required: 6, failing: 2, pending: 2 });
  });

  it("PRS-14: asks which checks are required apart from the compare", () => {
    const { query, compares } = detailsQuery([builders(NOW).pr(7)], []);
    expect(query).toContain("isRequired(pullRequestNumber: 7)");
    expect(compares).toEqual({ c0: "acme/shop#7", r0: "acme/shop#7" });
  });
});

describe("Next up's searches", () => {
  it("NXT-12, GH-01: reads projects only in Next up's searches, and only when asked to", () => {
    expect(searchQuery(["unclaimed"])).not.toContain("projectItems");
    expect(searchQuery(["unclaimed"], false, { projects: true })).toContain("projectItems");
    expect(searchQuery(["mine"], true, { projects: true })).not.toContain("projectItems");
    // Each board's statuses come once per board, not with every issue on it.
    expect(searchQuery(["unclaimed"], false, { projects: true })).not.toContain("options");
  });

  it("NXT-04: looks only in the configured repositories", () => {
    const { searches } = unclaimedSearches(AttentionConfig.parse({ orgs: ["acme"], nextUp: { repos: ["acme/shop"] } }), [], null);
    expect(searches.map((search) => search.source)).toEqual(["repo:acme/shop"]);
    expect(searches[0].query).not.toContain("org:acme");
  });

  it("NXT-04: looks in my own repos, whole orgs and single repos, one search each", () => {
    const config = AttentionConfig.parse({ nextUp: { mine: true, orgs: ["acme"], repos: ["other/tool"] } });
    const { from, searches } = unclaimedSearches(config, [], "me");
    expect(from).toBe("config");
    expect(searches.map((search) => [search.source, search.query.match(/(user|org|repo):\S+/g)])).toEqual([
      ["mine", ["user:me"]],
      ["org:acme", ["org:acme"]],
      ["repo:other/tool", ["repo:other/tool"]],
    ]);
    expect(nextUpSources(config).map((source) => source.label)).toEqual(["My repos", "acme", "other/tool"]);
    expect(() => unclaimedSearches(config, [], null)).toThrow();
  });

  it("NXT-08: without chosen repos, looks in my Paseo projects' repos, and never in all of GitHub", () => {
    const projects = ["acme/shop", "me/tool"];
    const scope = (config: unknown, repos: string[]) => unclaimedSearches(AttentionConfig.parse(config), repos, null);
    expect(scope({ nextUp: { repos: ["acme/web"] } }, projects).from).toBe("config");
    const where = (result: ReturnType<typeof scope>) => [result.from, result.searches.map((search) => search.query.match(/(org|repo):\S+/g))];
    expect(where(scope({ orgs: ["acme"] }, projects))).toEqual(["config", [["org:acme"]]]);
    expect(where(scope({}, projects))).toEqual(["projects", [["repo:acme/shop", "repo:me/tool"]]]);
    expect(scope({}, [])).toEqual({ from: "none", searches: [] });
    // No sources of its own: back to the orgs and repos, then the projects.
    expect(scope({ nextUp: { mine: false, orgs: [], repos: [] } }, projects).from).toBe("projects");
    const variables = searchVariables(AttentionConfig.parse({}), NOW);
    expect(variables.mine).toBe("is:pr is:open author:@me archived:false"); // the searches about me stay GitHub-wide
  });
});
