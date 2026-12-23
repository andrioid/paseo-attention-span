import type { GithubColor, IssueProject, Merging, SourceAction } from "../shared/attention";
import type { MergeMethod } from "../shared/config";
import { sameName } from "../shared/names";

// What the classifier decides from: Attention Span's own words for what a provider knows. An adapter (github/adapter.ts)
// makes these of a provider's answers; whether someone waits on me is up to the classifier and its rules. An optional fact
// that's missing is unknown, never no or none;
// an adapter whose provider's silence means something says so by filling it in.

// Someone with an account at a provider. A login says who only together with its host.
export interface Person {
  // The host the account is on, "github.com".
  host: string;
  // A team by its path, "org/team".
  login: string;
  // What they're called, where the login is only an id.
  name?: string;
  // Unknown where the provider wasn't asked.
  kind?: "person" | "bot" | "team";
  avatarUrl?: string;
}

// The same account, whatever the login's case.
export const samePerson = (a: Person | null | undefined, b: Person | null | undefined): boolean => !!a && !!b && a.host === b.host && sameName(a.login, b.login);

// Where something is and what it's called: its repository and key as shared/identity.ts spells them.
export interface ItemRef {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
}

// A comment, or what opened a conversation. Text, tags and reactions are unknown where they weren't asked for.
export interface Message {
  id?: string;
  // Null for a deleted account.
  author: Person | null;
  // Markdown.
  body?: string;
  createdAt: string;
  url?: string;
  // Whether I reacted to it.
  reacted?: boolean;
  // Whether it asks something, in its author's own words.
  asks?: boolean;
  // The people and teams it tags, in its author's own words.
  tags?: Person[];
  // Where it tags me: `at` in its text without marks; null when it doesn't.
  mention?: { text: string; at: number } | null;
}

// A review thread. Where only its last message was asked for, that's the one in `messages`.
export interface Thread {
  resolved: boolean;
  openedBy: Person | null;
  messages: Message[];
}

export interface Review {
  by: Person | null;
  state?: "approved" | "changes_requested" | "commented" | "dismissed" | "pending";
  at: string | null;
  // The commit it was made on.
  commit?: string;
}

// A change: a pull request, or what other providers call theirs.
export interface Change extends ItemRef {
  // The provider's own id.
  id: string;
  // The source lists my open work without assessing it for merge.
  inProgressOnly?: boolean;
  assignedForReview?: boolean;
  draft: boolean;
  createdAt: string;
  updatedAt: string;
  author: Person | null;
  assignees: Person[];
  head: string;
  headCommit: string;
  round?: string;
  base: string;
  // Its head is a branch of another repository, so nothing here builds on it.
  fromFork: boolean;
  defaultBranch?: string;
  // What the repository allows me to choose from; none where it isn't chosen per merge, or is none of these.
  mergeMethods: MergeMethod[];
  // With the project's method, then: whether its commits are squashed, and whether that's the project's to say.
  merging?: Merging;
  autoMergeAllowed: boolean;
  autoMerge: boolean;
  // Its last commit's own date, which an amend or a rebase can keep.
  lastCommitAt?: string;
  // When its head was last pushed. Unknown: when Attention Span first saw this head stands in (source-feeds.ts).
  pushedAt?: string;
  // Every check on its last commit, required or not.
  checks?: "passing" | "pending" | "failing" | "none";
  // Nothing ran, or was seen to: "none" isn't said to have passed. Unknown on GitHub.
  nothingRan?: boolean;
  // The checks the repository requires, as far as they've reported. Unknown: every check counts [PRS-14].
  requiredChecks?: { required: number; failing: number; pending: number };
  // Its pipeline has stopped for a job to be started by hand, and the provider won't merge it before; its page. None on GitHub.
  manualJob?: { url: string };
  // A pipeline its project requires for merging never ran, and where one is run. Left out where it may only be hidden from me.
  pipelineMissing?: { url: string };
  conflicts?: boolean;
  // The repository's rules block merging it now, whichever they are [PRS-13].
  mergeBlocked?: boolean;
  // The provider is still working out whether it may merge, and will know soon. Not the same as unknown.
  checking: boolean;
  // Its provider is rebasing it; only while it's checking.
  rebasing?: boolean;
  // Commits its head is behind its base; true where it's behind and the provider doesn't count.
  behindBy?: number | true;
  // Some of what Merge depends on wasn't read, or is hidden from me: that's unknown, but its card doesn't say so.
  unread?: boolean;
  // The provider lets it merge while behind. Otherwise it's updated first [PRS-04].
  mergesBehind?: boolean;
  // What its provider says I may not do to it.
  cannot?: SourceAction[];
  // Why the last merge or update the provider tried itself failed, in its words.
  mergeError?: string;
  // What its reviews come to: undecided while one is required, or none is.
  decision?: "approved" | "changes_requested" | "undecided";
  // Its provider says a review is required before it merges, or that none is; unknown where it can't be told [PRS-12].
  reviewRequired?: boolean;
  // Pending review requests; null for a reviewer I can't see.
  requested: ((Person & { requestedAt?: string }) | null)[];
  // My review is asked for again, and since when where that's known [REV-02].
  askedAgain?: { since?: string };
  // Each reviewer's latest.
  reviews: Review[];
  threads: Thread[];
  // The last comments of its conversation.
  comments: Message[];
  // The issues the provider says it closes, and the keys its description says it does.
  linkedIssues: ItemRef[];
  closing: string[];
  // What its description calls issues kept apart from the code, as "OPS-87", on its own or in a link [ATT-03].
  describes?: string[];
}

// The conversation on an issue or a change, with its last comments.
export interface Conversation extends ItemRef {
  kind: "pr" | "issue";
  opening: Message;
  comments: Message[];
  // Whether those comments go back to the opening.
  complete?: boolean;
  // Review threads from their first message on, and reviews submitted.
  threads: Thread[];
  reviews: Review[];
}

// An open issue to pick up.
export interface Issue extends ItemRef {
  // The provider's own id, which a transfer keeps; without one it isn't noticed leaving my hands [HIS-07].
  id?: string;
  createdAt: string;
  type?: string;
  labels: string[];
  // Single-select fields: the option chosen, and as its owner set the field up, the options' order and their colors. No
  // colors where the owner colored none [NXT-02, NXT-10]. Where nobody ordered them, the value's own place, best 0.
  fields: { name: string; value?: string; options?: string[]; colors?: Record<string, GithubColor>; rank?: number }[];
  defaultBranch?: string;
  // The Next up sources that found it [NXT-09].
  sources: string[];
  // Open changes that close it.
  openChanges: { number: number; url: string; author: Person | null }[];
  // The open boards it's on; unknown when they weren't read, or the list was cut short before any open one [NXT-12].
  boards?: IssueProject[];
}

// A change of mine that ended lately, merged or closed unmerged.
export interface EndedChange extends ItemRef {
  id: string;
  head?: string;
  merged: boolean;
  mergedAt: string | null;
  closedAt: string;
  // Who merged it, or closed it unmerged: null for a deleted account, and missing where the provider doesn't say, which is
  // no reason to say someone else did [HIS-07].
  by?: Person | null;
  assignees: Person[];
}

// An issue assigned to me closed lately, with who closed it, as for a change.
export interface EndedIssue extends ItemRef {
  id: string;
  closedAt: string;
  by?: Person | null;
  reason?: "completed" | "not_planned";
}

// Who has a change or issue of mine, looked up by its provider's id, and who gave it to or took it from whom lately.
export interface Hands extends ItemRef {
  id: string;
  kind: "pr" | "issue";
  state: "open" | "closed" | "merged";
  assignees: Person[];
  events: { kind: "assigned" | "unassigned"; at: string; by: Person | null; who: Person | null }[];
}

// A change that was closed, looked up by its provider's id, with its latest reopening.
export interface Reopening {
  id: string;
  title: string;
  state: "open" | "closed" | "merged";
  reopened: { by: Person | null; at: string } | null;
}

// One refresh of everything open, and of what ended lately.
export interface LiveData {
  viewer: Person;
  // Changes I opened, and those asking for my review.
  mine: Change[];
  reviews: Change[];
  // Where I may be mentioned, and where I've a part; the same conversation may come more than once.
  mentions: Conversation[];
  involved: Conversation[];
  assigned: Issue[];
  unclaimed: Issue[];
  ended: EndedChange[];
  endedIssues: EndedIssue[];
  // The open issues changes' descriptions name, by key.
  issues: Record<string, ItemRef>;
  // Board id -> its statuses in the board's order [NXT-03].
  boardStatuses: Record<string, { name: string; color: GithubColor }[]>;
}

export interface MergedChange extends ItemRef {
  head?: string;
  mergedAt: string;
  mergedBy: Person | null;
  labels: string[];
  // Keys of the issues the provider says it closes, and those its description says it does.
  linked: string[];
  closing: string[];
}

// Someone else's change I reviewed.
export interface ReviewedChange extends ItemRef {
  author: Person | null;
  mergedAt: string;
  mergedBy: Person | null;
  labels: string[];
}

export interface ClosedIssue extends ItemRef {
  closedAt: string;
  notPlanned: boolean;
  closedBy: Person | null;
  type?: string;
  labels: string[];
}

// An issue a merged change of mine refers to.
export interface ReferencedIssue extends ItemRef {
  open: boolean;
  // Anyone's change the provider links to it is still open, and which, where it was asked.
  openChange: boolean;
  openChanges?: Issue["openChanges"];
}

export interface HistoryData {
  // Unknown viewer: then nobody is said to have merged or closed it instead of me.
  viewer?: Person;
  merged: MergedChange[];
  reviewed: ReviewedChange[];
  closed: ClosedIssue[];
  // By key; only what was looked up.
  referenced: Record<string, ReferencedIssue>;
}
