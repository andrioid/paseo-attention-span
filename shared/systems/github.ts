import type { SystemInfo } from "./index";

export const github: SystemInfo = {
  provider: "GitHub",
  change: "pull request",
  Change: "Pull request",
  changes: "pull requests",
  pr: "PR",
  aPr: "a PR",
  prs: "PRs",
  sigil: { pr: "#", issue: "#" },
  ci: { name: "GitHub Actions", none: "none in GitHub Actions", not: "not GitHub Actions" },
  covers: { org: "organization", anOrg: "an organization", orgs: "organizations", repo: "repository", aRepo: "a repository", repos: "repositories", both: "orgs and repos", mine: "My repos" },
  site: "GitHub",
  shows: "involved",
  issues: true,
  nested: false,
  ranks: "fields",
  boards: true,
  closeReasons: ["completed", "not_planned"],
  teams: true,
  checkout: "change",
  example: { org: "acme", repo: "acme/shop", source: "owner/name" },
};
