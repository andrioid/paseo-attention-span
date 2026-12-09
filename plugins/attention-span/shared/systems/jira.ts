import type { SystemInfo } from "./index";

// Only issues: of changes it says what any host would.
export const jira: SystemInfo = {
  provider: "Jira",
  change: "change",
  Change: "Change",
  changes: "changes",
  pr: "change",
  aPr: "a change",
  prs: "changes",
  sigil: { pr: "#", issue: "-" },
  ci: { name: "CI", none: "none that can be retried", not: "not one to retry" },
  covers: { org: "project", anOrg: "a project", orgs: "projects", repo: "project", aRepo: "a project", repos: "projects", both: "projects", mine: "Assigned to me" },
  shows: "assigned",
  issues: true,
  code: false,
  nested: false,
  boards: false,
  closeReasons: [],
  teams: false,
  checkout: "change",
  example: { org: "OPS", repo: "OPS" },
};
