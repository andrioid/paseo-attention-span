import type { SystemInfo } from "./index";

export const tangled: SystemInfo = {
  provider: "Tangled",
  change: "pull request",
  Change: "Pull request",
  changes: "pull requests",
  pr: "PR",
  aPr: "a PR",
  prs: "PRs",
  sigil: { pr: "#", issue: "#" },
  ci: { name: "Tangled pipelines", none: "none that can be rerun", not: "not one to rerun" },
  covers: { org: "organization", anOrg: "an organization", orgs: "organizations", repo: "repository", aRepo: "a repository", repos: "repositories", both: "repositories", mine: "My repositories" },
  shows: "repositories",
  issues: true,
  code: true,
  nested: false,
  boards: false,
  closeReasons: [],
  teams: false,
  checkout: "branch",
  mergeWarning: "Tangled merges the latest round. A round submitted after the final check could replace the one shown.",
  example: { org: "tangled.org", repo: "tangled.org/core" },
};
