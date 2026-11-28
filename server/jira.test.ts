import { describe, expect, it } from "vitest";
import { withJira } from "./service";
import { adfText, classifyJira, jiraIssues, jiraQuery, priorityColor, splitKey } from "./jira";
import { FIXTURE_JIRA_PRIORITIES, fixtureJira } from "./fixture";

const NOW = new Date("2026-11-28T12:00:00Z");

describe("Jira", () => {
  it("SRC-04: asks for my issues and nobody's in the chosen projects, not done, highest priority first", () => {
    expect(jiraQuery(["ops", "PAY"], "me")).toBe("project in (OPS, PAY) AND assignee = currentUser() AND statusCategory != Done ORDER BY priority DESC, created ASC");
    expect(jiraQuery(["OPS"], "nobody")).toContain("assignee is EMPTY");
  });

  it("SRC-04: a project key that isn't one never reaches the query", () => {
    expect(jiraQuery(["OPS", "X) OR project = (Y"], "me")).toContain("project in (OPS)");
  });

  it("SRC-04: splits a key into its project and number", () => {
    expect(splitKey("ops2-2874")).toEqual({ project: "OPS2", number: 2874 });
    expect(splitKey("acme/shop#12")).toBeNull();
  });

  it("SRC-04, NXT-02: ranks by the site's own priority order, then by age", () => {
    const { unclaimed } = classifyJira(fixtureJira(NOW));
    expect(unclaimed.map((issue) => [issue.key, issue.priorityRank])).toEqual([
      ["OPS-87", 0],
      ["PAY-342", 2],
    ]);
  });

  it("SRC-04, NXT-10, NXT-15: an issue shows its project with its status, its priority and what kind of work it is", () => {
    const [issue] = classifyJira(fixtureJira(NOW)).unclaimed;
    expect(issue).toMatchObject({
      forge: "jira",
      key: "OPS-87",
      repo: "OPS",
      number: 87,
      url: "https://acme.atlassian.net/browse/OPS-87",
      priority: "Highest",
      priorityColor: "RED",
      work: { name: "bug", kind: "bug" },
      sources: ["jira:OPS"],
      projects: [{ id: "jira:OPS", title: "Operations", status: "To Do", color: "GRAY" }],
      openPrs: [],
    });
  });


  it("SRC-04, NXT-03: each project's statuses are offered in Jira's category order", () => {
    const { projects } = classifyJira(fixtureJira(NOW));
    expect(projects.find((project) => project.id === "jira:PAY")?.statuses.map((status) => status.name)).toEqual(["To Do", "In Progress"]);
  });

  it("SRC-04, NXT-06: an issue assigned to me isn't also unclaimed", () => {
    const data = fixtureJira(NOW);
    const { assigned, unclaimed } = classifyJira({ ...data, unclaimed: [...data.unclaimed, data.assigned[0]] });
    expect(assigned.map((issue) => issue.key)).toEqual(["PAY-311"]);
    expect(unclaimed.map((issue) => issue.key)).not.toContain("PAY-311");
  });

  it("SRC-04, NXT-10: a priority's own color is the nearest a card knows; gray is no color", () => {
    expect(FIXTURE_JIRA_PRIORITIES.map((priority) => priorityColor(priority.statusColor))).toEqual(["RED", "RED", "ORANGE", "GRAY"]);
    expect(priorityColor("#2684FF")).toBe("BLUE");
    expect(priorityColor(undefined)).toBeUndefined();
  });

  it("SRC-04, NXT-02: GitHub's and Jira's issues merge by priority rank, then age, each keeping its own order", () => {
    const issue = (key: string, rank: number | undefined, createdAt: string, forge?: "jira") => ({ key, repo: "r", number: 1, title: key, url: "", createdAt, sources: [], openPrs: [], ...(rank === undefined ? {} : { priorityRank: rank }), ...(forge ? { forge } : {}) });
    const github = { assigned: [], unclaimed: [issue("g0", 0, "2026-01-02"), issue("g1", 1, "2026-01-01"), issue("gx", undefined, "2026-01-01")] };
    const jira = { assigned: [], unclaimed: [issue("j0", 0, "2026-01-01", "jira"), issue("j2", 2, "2026-01-01", "jira")], projects: [] };
    expect(withJira(github, jira).unclaimed.map((i) => i.key)).toEqual(["j0", "g0", "g1", "j2", "gx"]);
  });

  it("SES-04, SRC-04: a description in Atlassian's document format reads as plain text", () => {
    const doc = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Steps" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "see " }, { type: "text", text: "log", marks: [{ type: "link", attrs: { href: "https://x.io/log" } }] }] }] }] },
        { type: "paragraph", content: [{ type: "mention", attrs: { text: "@dana" } }, { type: "text", text: " please check" }] },
      ],
    };
    expect(adfText(doc).trim()).toBe("### Steps\n\n- see log (https://x.io/log)\n\n@dana please check");
  });
});
