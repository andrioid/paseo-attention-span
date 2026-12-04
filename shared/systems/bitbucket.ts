import type { SystemInfo } from "./index";

// No issues of its own any more.
export const bitbucket: SystemInfo = {
  provider: "Bitbucket",
  change: "pull request",
  Change: "Pull request",
  changes: "pull requests",
  pr: "PR",
  aPr: "a PR",
  prs: "PRs",
  sigil: { pr: "#", issue: "#" },
  ci: { name: "Bitbucket Pipelines", none: "none that can be rerun", not: "not one to rerun" },
  covers: {
    org: "workspace",
    anOrg: "a workspace",
    orgs: "workspaces",
    repo: "repository",
    aRepo: "a repository",
    repos: "repositories",
    both: "workspaces and repositories",
    mine: "My repositories",
  },
  shows: "involved",
  issues: false,
  code: true,
  nested: false,
  boards: false,
  closeReasons: [],
  teams: false,
  // Paseo fetches GitHub's and GitLab's change requests, not Bitbucket's; its branch, in its own repository, is the same.
  checkout: "branch",
  example: { org: "acme", repo: "acme/shop" },
};
