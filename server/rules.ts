import { type ActionId, type Person, SECTION_ORDER, type SectionId } from "../shared/attention";

// Which section an item goes in, as one rule per section. The regions of an item's state (CI, review, mergeability, draft)
// are flags; a rule is a guard over them. SECTIONS order is the priority: the first section whose rule holds wins [ATT-02].

export interface Rule<S> {
  when: (s: S) => boolean;
  // The first is the card's main action.
  actions?: (s: S) => ActionId[];
}
export type Rules<S> = { [K in SectionId]?: Rule<S> };

// The first section, in SECTIONS order, whose rule holds.
export function pick<S>(rules: Rules<S>, s: S): SectionId | undefined {
  return SECTION_ORDER.find((id) => rules[id]?.when(s));
}

// Reply there, or 👍 the waiting comments, which clears them too [MEN-02].
export function replyActions(waiting: Person | undefined): ActionId[] {
  return waiting?.comments?.length ? ["reply", "acknowledge"] : ["reply"];
}

// ---- My PRs: a stack decided by its bottom PR [ATT-04] ----

export interface PrState {
  draft: boolean;
  // Someone mentioned me and is waiting [MEN-01].
  waiting?: Person;
  // Someone commented on it after me, lately, and I haven't 👍'd it [ATT-16].
  answer?: Person;
  ciFailing: boolean;
  ciPending: boolean;
  // Its pipeline waits for a job I can start, or to be run at all, and the merge for that [PRS-01].
  manualJob: boolean;
  changes: boolean;
  approved: boolean;
  conflicts: boolean;
  // The repo's rules block merging it now, for whatever reason [PRS-13].
  mergeBlocked: boolean;
  // Something Merge depends on isn't known: its checks, conflicts, reviews, the repo's rules or how far it's
  // behind, or the provider is still working out whether it may merge [PRS-04].
  unknown: boolean;
  // Conflicts, or a PR above it no longer builds on its parent [UPS-01, UPS-02].
  blocked: boolean;
  autoMerge: boolean;
  autoMergeAllowed: boolean;
  // Behind its base, and its provider doesn't say it may merge so [UPS-07].
  updateFirst: boolean;
  stacked: boolean;
  stale: boolean;
  // Someone has the next move: a person or team is requested, or someone else has reviewed [PRS-12].
  asked: boolean;
  // Its provider says a review is required. Where none is, or that can't be told, nothing is said about reviews [PRS-12].
  reviewRequired: boolean;
  // I replied to the reviewer, or pushed after changes were requested.
  replied: boolean;
}

// Nobody asked, and nothing says a review is required: what's known of it decides where it goes, not reviews [PRS-03, PRS-12].
const unreviewed = (s: PrState) => !s.asked && !s.reviewRequired;

// Approved, or needing no review, and nothing I know of in the way, yet the repo's rules still block it: signed commits, a required
// check that never reported, a resolved-conversations rule, and the like. Nothing for me to do here, so it waits [PRS-13].
export const rulesBlock = (s: PrState) => !s.draft && s.mergeBlocked && (s.approved || unreviewed(s)) && !s.ciPending && !s.ciFailing && !s.manualJob && !s.changes && !s.conflicts;

// Fair to nudge whoever it waits on once it has waited too long: not while the next step is mine (failing CI, a job to start, conflicts or a
// stack out of sync, changes to make, a reply I owe), nor while CI runs, which a reviewer may fairly wait out [ATT-11].
export const nudgeable = (s: PrState) => !s.draft && !s.waiting && !s.answer && !s.ciFailing && !s.ciPending && !s.manualJob && !s.changes && !s.blocked;

// Merge once CI passed, unless the provider wants it brought up to date first [PRS-04, UPS-07]. Until then, auto-merge if the repo allows it [PRS-10].
// What isn't known is no reason to offer either.
function readyActions(s: PrState): ActionId[] {
  if (s.updateFirst) return [s.stacked ? "rebase" : "update"];
  if (s.unknown) return [];
  if (s.ciPending) return s.autoMergeAllowed ? ["automerge"] : [];
  return ["merge"];
}

// A stale draft offers Refresh and Close instead of Rebase [PRS-07]; a healthy one, Ready for review [PRS-11].
function draftActions(s: PrState): ActionId[] {
  if (s.stale) return ["refresh", "close"];
  if (s.blocked) return ["rebase"];
  if (s.ciFailing) return ["fix", "rerun"];
  return ["ready"];
}

// Where no review is in play, asking for one is still offered, after the rest.
const andAsk = (s: PrState, actions: ActionId[]): ActionId[] => (unreviewed(s) ? [...actions, "request_review"] : actions);

export const PR_RULES: Rules<PrState> = {
  reply: { when: (s) => !!s.waiting, actions: (s) => replyActions(s.waiting) },
  answered: { when: (s) => !!s.answer, actions: (s) => replyActions(s.answer) },
  // Approved, or needing no review once CI passed and in step with its stack. Auto-merge waiting on CI leaves nothing for me
  // to do. A job to start by hand comes first. Blocked while CI runs counts as waiting on CI, which auto-merge covers [PRS-03,
  // PRS-10, PRS-13].
  ready: {
    when: (s) =>
      !s.draft && (s.approved || (unreviewed(s) && !s.ciPending && !s.blocked)) && !s.conflicts && !s.ciFailing && !s.manualJob && !s.changes && !(s.autoMerge && s.ciPending) && !rulesBlock(s),
    actions: (s) => andAsk(s, readyActions(s)),
  },
  // Rerun is for flaky checks, without an agent [PRS-09]. A job to start by hand has nothing to fix or rerun.
  ci: { when: (s) => !s.draft && (s.ciFailing || s.manualJob), actions: (s) => (s.ciFailing ? ["fix", "rerun"] : ["start_job"]) },
  changes: { when: (s) => !s.draft && s.changes, actions: () => ["address"] },
  upstream: { when: (s) => !s.draft && s.blocked, actions: () => ["rebase"] },
  // Mine until I ask someone, where the repo requires a review, even while CI runs. Merge, where its provider lets it merge
  // all the same, once CI passed on the current base and the repo's rules allow it [PRS-12, PRS-04, PRS-13].
  needs_reviewer: {
    when: (s) => !s.draft && !s.asked && s.reviewRequired,
    actions: (s) => (!s.ciFailing && !s.ciPending && !s.updateFirst && !s.mergeBlocked && !s.unknown ? ["request_review", "merge"] : ["request_review"]),
  },
  drafts: { when: (s) => s.draft, actions: draftActions },
  // Otherwise it waits on others: CI, the reviewer after my reply, or a review, however long; Waiting says when that's too
  // long [WAI-01, ATT-11]. Blocked by rules waits with reviews [PRS-13]. One needing no review waits on CI, with Auto-merge
  // where the repo allows it, as a ready one does [PRS-03, PRS-10].
  wait_review: { when: (s) => !s.draft && !s.ciPending && ((s.asked && !s.replied) || rulesBlock(s)), actions: (s) => andAsk(s, []) },
  wait_reviewer: { when: (s) => !s.draft && s.asked && !s.ciPending && s.replied && !rulesBlock(s) },
  wait_ci: { when: (s) => !s.draft && s.ciPending, actions: (s) => andAsk(s, unreviewed(s) && !s.autoMerge ? readyActions(s) : []) },
};

// ---- Issues and others' PRs I'm in [WAI-01, ATT-16] ----

export interface IssueState {
  // I opened it.
  authored: boolean;
  // I follow threads I've commented on, so replies there count without a tag: the followThreads setting [ATT-17].
  follow: boolean;
  // My comment is the last one from a person; bots don't count [MEN-05].
  mineLast: boolean;
  // My words since someone else last spoke ask something [WAI-01].
  question: boolean;
  // My words since someone else last spoke tag someone [WAI-01, WAI-02].
  tags: boolean;
  // Only questions wait: a statement waits on nobody, even one that tags someone. The onlyQuestionsWait setting [WAI-01].
  onlyQuestions: boolean;
  // A person commented after me (or after I opened it) within mentionDays, and I haven't 👍'd it [MEN-02].
  answered: boolean;
  // My last comment is within mentionDays.
  fresh: boolean;
}

// An issue may match none, and then isn't listed: an answer I 👍'd needs nothing more, nor an old thread of someone else's.
// Mentions come first, through their own search [MEN-01].
export const ISSUE_RULES: Rules<IssueState> = {
  // A recent comment after mine, without mentioning me: mine until I reply, 👍 it or dismiss it [ATT-16].
  // On someone else's thread only when I've allowed replies without a tag [ATT-17].
  answered: { when: (s) => s.answered && (s.authored || s.follow) },
  // My question, or a tag unless only questions wait, waits on an answer: on my own issues however long ago, on others' only
  // while fresh. Waiting says when it's waited too long [WAI-01, ATT-11].
  wait_answer: { when: (s) => s.mineLast && (s.question || (s.tags && !s.onlyQuestions)) && (s.authored || s.fresh) },
};
