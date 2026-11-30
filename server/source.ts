import type { IssueCloseReason, Item, ItemDetails, ProjectsAccess, Reviewer, ReviewerChoices, Target, UnclaimedSource } from "../shared/attention";
import type { AttentionConfig, SessionKind } from "../shared/config";
import type { IssueField } from "../shared/setup";
import type { ChangeLedger } from "./changes";
import type { Subject } from "./details";
import type { HistoryData, LiveData, ReferencedIssue } from "./model";
import type { IssueRef } from "./references";

// The adapter for one host Attention Span works with: what it reads there, answered in its own models (model.ts), and what it
// does there. GitHub's is github-source.ts; the port lists them, and the service finds one by host. Each has its own feeds,
// pending changes, notes and schedule (source-feeds.ts), so one that fails or answers late affects no other.

// What a live refresh asks with.
export interface LiveAsk {
  config: AttentionConfig;
  now: Date;
  // My Paseo projects' repositories on this host, where Next up looks when none are chosen [NXT-08].
  projectRepos: string[];
  // The account the last answer was from; null when there's been none.
  login: string | null;
}

export interface LiveFound {
  data: LiveData;
  // Where unclaimed issues came from [NXT-08].
  unclaimedFrom?: UnclaimedSource;
  // My changes that ended lately, for Wrap up [ATT-22, FRESH-03].
  ownClosed: Item[];
}

// The changes I tap [SAFE-01], each done once it resolves, and what's fetched on demand [GH-01]. Merge, Update branch and
// turning auto-merge on only go ahead on the head I saw (`target.headRefOid`), which the server makes sure is there [PRS-04].
export interface Actions {
  updateBranch(target: Target): Promise<void>;
  merge(target: Target): Promise<void>;
  close(target: Target, comment?: string): Promise<void>;
  claim(target: Target): Promise<void>;
  unclaim(target: Target): Promise<void>;
  closeIssue(target: Target, reason: IssueCloseReason, comment?: string): Promise<void>;
  reopenIssue(target: Target): Promise<void>;
  setReady(target: Target, ready: boolean): Promise<void>;
  setAutoMerge(target: Target, on: boolean): Promise<void>;
  react(subjectIds: string[], on: boolean): Promise<void>;
  requestReviewers(target: Target, reviewers: string[], on: boolean): Promise<void>;
  rerunFailed(repo: string, runIds: number[]): Promise<void>;

  reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices>;
  itemDetails(subject: Subject, target: Target | undefined, checks: boolean): Promise<ItemDetails>;
  defaultBranch(repo: string): Promise<string | null>;
  sessionContext(kind: SessionKind, target: Target): Promise<string>;
}

// `Found` is what its live refresh found, with whatever else its `changes` reads.
export interface Source<Found extends LiveFound = LiveFound> extends Actions {
  // As shared/identity.ts spells it, so an item's repository says whose it is.
  readonly host: string;
  // How long a change takes to show: a fetch begun this long after one shows it [FRESH-02].
  readonly settleMs: number;
  live(ask: LiveAsk): Promise<Found>;
  // The ledger after what others did to my work since the last refresh [HIS-07]. An item missing from a list proves nothing:
  // it's looked up before anything is said. `gotIt` is read once the lookups are back.
  changes(ledger: ChangeLedger, found: Found, now: Date, config: AttentionConfig, gotIt: () => string[]): Promise<ChangeLedger>;
  // From the oldest week's Monday in the device's `timeZone` [HIS-01].
  history(config: AttentionConfig, now: Date, timeZone: string): Promise<HistoryData>;
  // The issues Wrap up asks to close, by key; what couldn't be looked up is left out [ATT-24].
  issues(refs: IssueRef[]): Promise<Record<string, ReferencedIssue>>;
  // Settings' Next up fields, GitHub's only: whether the login may read projects [NXT-12], and the single-select fields of
  // these orgs, merged by name [NXT-04].
  projectsAccess?(force: boolean): Promise<ProjectsAccess>;
  issueFields?(owners: string[]): Promise<IssueField[]>;
}
