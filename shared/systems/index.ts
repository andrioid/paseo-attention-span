import type { Hosts, IssueCloseReason } from "../attention";
import { parseKey, type ProviderId, providerOf, repoPlace } from "../identity";
import { bitbucket } from "./bitbucket";
import { github } from "./github";
import { gitlab } from "./gitlab";
import { tangled } from "./tangled";
import { jira } from "./jira";

// What differs between the systems Attention Span reads, each said once in its own file, for the client and shared/ to read
// instead of asking which system something is. What a source can do isn't here: that's its `supports`.

// What each system calls things, for everything said of one item: its card, sheet, toasts, sessions and prompts. Text that
// isn't about one item names no system.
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
  // What's covered: an org or what it calls one, a repository, several of each, both for short, and mine.
  covers: { org: string; anOrg: string; orgs: string; repo: string; aRepo: string; repos: string; both: string; mine: string };
}

export interface SystemInfo extends Words {
  // What its one host is called, for a system that has only one. Its names need no host beside them, and where it's the
  // only host on, text needn't say where.
  site?: string;
  // What the lists show from it: everything that involves me, narrowed to the orgs and repositories chosen; or only issues
  // assigned to me from every project, or work narrowed to repositories alone.
  shows: "involved" | "assigned" | "repositories";
  // Whether it has issues for Next up to suggest, from places chosen in settings.
  issues: boolean;
  // Whether it holds code, so a Paseo project's git remote can be there.
  code: boolean;
  // Whether an org holds others, as a group its subgroups: a repository's path then has two parts or more, else exactly two.
  nested: boolean;
  // What Next up ranks issues by, picked in settings: org issue fields, or the scopes of labels.
  ranks?: "fields" | "scopes";
  // Whether issues are on project boards, which need access settings checks [NXT-12].
  boards: boolean;
  // What an issue can be closed as, the usual first; none where it's just closed [NXT-11].
  closeReasons: readonly IssueCloseReason[];
  // Whether teams can be asked to review, beside people [PRS-12].
  teams: boolean;
  // How a session checks out one of its changes: as a change request Paseo fetches, or by its branch.
  checkout: "change" | "branch";
  mergeWarning?: string;
  // What settings' fields show before anything's typed: an org, a repository, and one for Next up where that differs.
  example: { org: string; repo: string; source?: string };
}

export const SYSTEMS: Record<ProviderId, SystemInfo> = { github, gitlab, jira, bitbucket, tangled };

// A host that isn't listed, like an old session's, may run anything.
const unlisted = (host: string): SystemInfo => ({
  provider: host,
  change: "change",
  Change: "Change",
  changes: "changes",
  pr: "change",
  aPr: "a change",
  prs: "changes",
  sigil: { pr: "#", issue: "#" },
  ci: { name: "CI", none: "none that can be retried", not: "not one to retry" },
  covers: github.covers,
  shows: "involved",
  issues: false,
  code: true,
  nested: false,
  boards: false,
  closeReasons: [],
  teams: false,
  checkout: "change",
  example: { org: "acme", repo: "acme/shop" },
});

// Where a repository is, by the hosts listed.
export function wordsAt(repo: string, hosts?: Hosts): SystemInfo {
  const provider = providerAt(repo, hosts);
  return provider ? SYSTEMS[provider] : unlisted(repoPlace(repo).host);
}

export function providerAt(repo: string, hosts?: Hosts): ProviderId | null {
  try {
    return providerOf(repo, hosts);
  } catch {
    return null; // not listed
  }
}

// By a key alone, where the hosts listed aren't known: only merge requests' have a "!".
export const wordsOfKey = (key: string): Words => SYSTEMS[parseKey(key)?.sigil === "!" ? "gitlab" : "github"];

// What a host is called: its system's name where that has only the one.
export const hostName = (host: string, provider: ProviderId): string => SYSTEMS[provider].site ?? host;
