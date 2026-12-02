import type { Hosts, IssueCloseReason, SubRow } from "./attention";
import { issueName, itemKey, type ProviderId, parseKey, providerOf, repoPlace } from "./identity";

// What each provider calls things, for everything said of one item: its card, sheet, toasts, sessions and prompts. Text that
// isn't about one item names no provider.

export interface Words {
  provider: string;
  // A pull request, at the start of a sentence, and several.
  change: string;
  Change: string;
  changes: string;
  // …and for short, alone, after "For", and several.
  pr: string;
  aPr: string;
  prs: string;
  // What its number follows.
  sigil: { pr: string; issue: string };
  // What runs its checks; of failed ones, that none are there or one isn't, and so can't be rerun; and what else a rerun restarts.
  ci: { name: string; none: string; not: string; note?: string };
  // What's covered: an org or what it calls one, a repository, several of each, and mine.
  covers: { org: string; anOrg: string; orgs: string; repo: string; aRepo: string; repos: string; mine: string };
}

const REPOSITORIES: Words["covers"] = { org: "organization", anOrg: "an organization", orgs: "organizations", repo: "repository", aRepo: "a repository", repos: "repositories", mine: "My repos" };

export const WORDS: Record<ProviderId, Words> = {
  github: {
    provider: "GitHub",
    change: "pull request",
    Change: "Pull request",
    changes: "pull requests",
    pr: "PR",
    aPr: "a PR",
    prs: "PRs",
    sigil: { pr: "#", issue: "#" },
    ci: { name: "GitHub Actions", none: "none in GitHub Actions", not: "not GitHub Actions" },
    covers: REPOSITORIES,
  },
  gitlab: {
    provider: "GitLab",
    change: "merge request",
    Change: "Merge request",
    changes: "merge requests",
    pr: "MR",
    aPr: "an MR",
    prs: "MRs",
    sigil: { pr: "!", issue: "#" },
    ci: { name: "GitLab CI", none: "none in a pipeline you can retry", not: "in no pipeline you can retry", note: "Jobs allowed to fail restart too" },
    covers: { org: "group", anOrg: "a group", orgs: "groups", repo: "project", aRepo: "a project", repos: "projects", mine: "My projects" },
  },
  // Only issues: of changes it says what any host would.
  jira: {
    provider: "Jira",
    change: "change",
    Change: "Change",
    changes: "changes",
    pr: "change",
    aPr: "a change",
    prs: "changes",
    sigil: { pr: "#", issue: "-" },
    ci: { name: "CI", none: "none that can be retried", not: "not one to retry" },
    covers: { org: "project", anOrg: "a project", orgs: "projects", repo: "project", aRepo: "a project", repos: "projects", mine: "Assigned to me" },
  },
  bitbucket: {
    provider: "Bitbucket",
    change: "pull request",
    Change: "Pull request",
    changes: "pull requests",
    pr: "PR",
    aPr: "a PR",
    prs: "PRs",
    sigil: { pr: "#", issue: "#" },
    ci: { name: "Bitbucket Pipelines", none: "none that can be rerun", not: "not one to rerun" },
    covers: { org: "workspace", anOrg: "a workspace", orgs: "workspaces", repo: "repository", aRepo: "a repository", repos: "repositories", mine: "My repositories" },
  },
};

// A host that isn't listed, like an old session's, may run anything.
const unlisted = (host: string): Words => ({
  provider: host,
  change: "change",
  Change: "Change",
  changes: "changes",
  pr: "change",
  aPr: "a change",
  prs: "changes",
  sigil: { pr: "#", issue: "#" },
  ci: { name: "CI", none: "none that can be retried", not: "not one to retry" },
  covers: REPOSITORIES,
});

// What an issue can be closed as, the usual first; none where it's just closed [NXT-11].
export const closeReasons = (repo: string, hosts?: Hosts): IssueCloseReason[] => (providerAt(repo, hosts) === "github" ? ["completed", "not_planned"] : []);

// Whether teams can be asked to review, beside people [PRS-12].
export const asksTeams = (repo: string, hosts?: Hosts): boolean => providerAt(repo, hosts) === "github";

// " as not planned"; nothing where no reason was given.
export const asReason = (reason?: IssueCloseReason): string => (reason ? ` as ${reason === "not_planned" ? "not planned" : "completed"}` : "");

// Where a repository is, by the hosts listed.
export function wordsAt(repo: string, hosts?: Hosts): Words {
  const provider = providerAt(repo, hosts);
  return provider ? WORDS[provider] : unlisted(repoPlace(repo).host);
}

export function providerAt(repo: string, hosts?: Hosts): ProviderId | null {
  try {
    return providerOf(repo, hosts);
  } catch {
    return null; // not listed
  }
}

// By a key alone, where the hosts listed aren't known: only merge requests' have a "!".
export const wordsOfKey = (key: string): Words => WORDS[parseKey(key)?.sigil === "!" ? "gitlab" : "github"];

export interface Named {
  kind: "pr" | "issue";
  repo: string;
  number: number;
}

// "#12", "!12" for a merge request, or "OPS-87" where an issue has a name of its own.
export const numberOf = ({ kind, repo, number }: Named, hosts?: Hosts): string => (kind === "issue" && issueName(itemKey(repo, number, "-"))) || `${wordsAt(repo, hosts).sigil[kind]}${number}`;

// A row under an item, which may be at another host than it.
export const rowOf = ({ key, issue, number }: Pick<SubRow, "key" | "issue" | "number">): Named => ({ kind: issue ? "issue" : "pr", repo: parseKey(key)?.repo ?? key, number });
