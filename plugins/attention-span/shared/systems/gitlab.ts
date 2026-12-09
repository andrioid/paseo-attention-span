import type { SystemInfo } from "./index";

export const gitlab: SystemInfo = {
  provider: "GitLab",
  change: "merge request",
  Change: "Merge request",
  changes: "merge requests",
  pr: "MR",
  aPr: "an MR",
  prs: "MRs",
  sigil: { pr: "!", issue: "#" },
  ci: { name: "GitLab CI", none: "none in a pipeline you can retry", not: "in no pipeline you can retry", note: "Jobs allowed to fail restart too" },
  covers: { org: "group", anOrg: "a group", orgs: "groups", repo: "project", aRepo: "a project", repos: "projects", both: "groups and projects", mine: "My projects" },
  shows: "involved",
  issues: true,
  code: true,
  nested: true,
  ranks: "scopes",
  boards: false,
  closeReasons: [],
  teams: false,
  checkout: "change",
  example: { org: "acme/platform", repo: "acme/shop" },
};
