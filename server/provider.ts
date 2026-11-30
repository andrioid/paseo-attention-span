import type { IssueCloseReason, ItemDetails, Reviewer, ReviewerChoices, Target } from "../shared/attention";
import type { SessionKind } from "../shared/config";
import type { ProviderId } from "../shared/identity";
import {
  claimIssue,
  closeIssue,
  closePullRequest,
  mergePullRequest,
  react,
  reopenIssue,
  requestReviewers,
  rerunFailed,
  reviewerChoices,
  setAutoMerge,
  setReady,
  unclaimIssue,
  updateBranch,
} from "./actions";
import { defaultBranch, sessionContext } from "./context";
import { itemDetails, type Subject } from "./details";

// A change was made, or only accepted, to finish or fail later. GitHub's are always done.
export type Outcome = "done" | "accepted";

// What a provider does when I ask for it: the changes I tap [SAFE-01], and what's fetched on demand [GH-01]. Merge, update
// and auto-merge only go ahead on the head I saw (`target.headRefOid`) [PRS-04].
export interface Provider {
  updateBranch(target: Target): Promise<Outcome>;
  merge(target: Target): Promise<Outcome>;
  close(target: Target, comment?: string): Promise<Outcome>;
  claim(target: Target): Promise<Outcome>;
  unclaim(target: Target): Promise<Outcome>;
  closeIssue(target: Target, reason: IssueCloseReason, comment?: string): Promise<Outcome>;
  reopenIssue(target: Target): Promise<Outcome>;
  setReady(target: Target, ready: boolean): Promise<Outcome>;
  setAutoMerge(target: Target, on: boolean): Promise<Outcome>;
  react(subjectIds: string[], on: boolean): Promise<Outcome>;
  requestReviewers(target: Target, reviewers: string[], on: boolean): Promise<Outcome>;
  rerunFailed(repo: string, runIds: number[]): Promise<Outcome>;

  reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices>;
  itemDetails(subject: Subject, target: Target | undefined, checks: boolean): Promise<ItemDetails>;
  defaultBranch(repo: string): Promise<string | null>;
  sessionContext(kind: SessionKind, target: Target): Promise<string>;
}

// One of each; the server picks from these by a repository's host (providerOf), and previews have their own.
export type Providers = Record<ProviderId, Provider>;

const done =
  <A extends unknown[]>(change: (...args: A) => Promise<void>) =>
  async (...args: A): Promise<Outcome> => (await change(...args), "done");

export const realProviders: Providers = {
  github: {
    updateBranch: done(updateBranch),
    merge: done(mergePullRequest),
    close: done(closePullRequest),
    claim: done(claimIssue),
    unclaim: done(unclaimIssue),
    closeIssue: done(closeIssue),
    reopenIssue: done(reopenIssue),
    setReady: done(setReady),
    setAutoMerge: done(setAutoMerge),
    react: done(react),
    requestReviewers: done(requestReviewers),
    rerunFailed: done(rerunFailed),
    reviewerChoices,
    itemDetails,
    defaultBranch,
    sessionContext,
  },
};
