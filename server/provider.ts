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

// What a provider does when I ask for it: the changes I tap [SAFE-01], each done once it resolves, and what's fetched on demand [GH-01]. Merge, update
// and auto-merge only go ahead on the head I saw (`target.headRefOid`) [PRS-04].
export interface Provider {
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

// One of each; the server picks from these by a repository's host (providerOf), and previews have their own.
export type Providers = Record<ProviderId, Provider>;

export const realProviders: Providers = {
  github: {
    updateBranch,
    merge: mergePullRequest,
    close: closePullRequest,
    claim: claimIssue,
    unclaim: unclaimIssue,
    closeIssue,
    reopenIssue,
    setReady,
    setAutoMerge,
    react,
    requestReviewers,
    rerunFailed,
    reviewerChoices,
    itemDetails,
    defaultBranch,
    sessionContext,
  },
};
