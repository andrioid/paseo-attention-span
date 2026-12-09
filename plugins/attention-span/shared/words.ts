import type { Hosts, IssueCloseReason, SubRow } from "./attention";
import { issueName, itemKey, parseKey } from "./identity";
import { wordsAt } from "./systems";

// What's said of one item in its system's words.

// What an issue can be closed as, the usual first; none where it's just closed [NXT-11].
export const closeReasons = (repo: string, hosts?: Hosts): readonly IssueCloseReason[] => wordsAt(repo, hosts).closeReasons;

// Whether teams can be asked to review, beside people [PRS-12].
export const asksTeams = (repo: string, hosts?: Hosts): boolean => wordsAt(repo, hosts).teams;

// " as not planned"; nothing where no reason was given.
export const asReason = (reason?: IssueCloseReason): string => (reason ? ` as ${reason === "not_planned" ? "not planned" : "completed"}` : "");

export interface Named {
  kind: "pr" | "issue";
  repo: string;
  number: number;
}

// "#12", "!12" for a merge request, or "OPS-87" where an issue has a name of its own.
export const numberOf = ({ kind, repo, number }: Named, hosts?: Hosts): string => (kind === "issue" && issueName(itemKey(repo, number, "-"))) || `${wordsAt(repo, hosts).sigil[kind]}${number}`;

// A row under an item, which may be at another host than it.
export const rowOf = ({ key, issue, number }: Pick<SubRow, "key" | "issue" | "number">): Named => ({ kind: issue ? "issue" : "pr", repo: parseKey(key)?.repo ?? key, number });
