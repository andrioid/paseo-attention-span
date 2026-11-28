import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { type AttentionView, FeedId, HistoryFilter, IssueCloseReason, type ItemDetails, type ProjectsAccess, type ReviewerChoices, type Target } from "./attention";
import { type ArchiveOutcome, ArchiveTarget } from "./archive";
import { SessionKind } from "./config";
import { type ConfigStatus, type BitbucketStatus, type CoverageCheck, CoverageKind, type IssueField, type JiraStatus, type SetupStatus } from "./setup";
import type { FeedbackInfo } from "./feedback";
import type { ReadyProvider } from "./providers";
import type { UpdateNotice } from "./update";

// Both sides are this plugin, so the types are checked by TypeScript, not repeated as schemas.
const view = z.custom<AttentionView>();
const target = z.custom<Target>();
const done = z.object({ ok: z.literal(true) });

// The cached view. Feeds older than their schedule are refreshed from GitHub first; `refresh` fetches that feed now (⟳);
// `cached` skips GitHub altogether, for a view that only needs what the server already knows. `timeZone` is the device's
// IANA zone, which History's weeks follow [HIS-01]. `opened` says the screen just opened: answered at once from memory,
// with a live feed a few minutes old refreshed behind it [FRESH-01].
export const getAttention = defineRpc({
  name: "attention.get",
  input: z
    .object({ refresh: FeedId.optional(), cached: z.boolean().optional(), timeZone: z.string().optional(), opened: z.boolean().optional() })
    .refine((input) => !(input.refresh && input.cached), "refresh and cached don't go together"),
  output: view,
});
export const dismissItem = defineRpc({ name: "attention.dismiss", input: z.object({ key: z.string() }), output: view });
// Undo one dismissal [ATT-08].
export const undismissItem = defineRpc({ name: "attention.undismiss", input: z.object({ key: z.string() }), output: view });
// Keep open: Wrap up stops asking "Close #12?" until another PR merges under it; `on: false` is its Undo [ATT-24].
export const keepOpen = defineRpc({ name: "issue.keep-open", input: z.object({ key: z.string(), on: z.boolean() }), output: view });
// Clears Changed by others notes, one or all of them; `on: false` brings them back for Undo. Nothing changes on GitHub [HIS-07].
export const gotIt = defineRpc({ name: "attention.got-it", input: z.object({ ids: z.array(z.string()), on: z.boolean() }), output: view });
// Reviewed and Changed by others in History's weeks; remembered in state.json [HIS-07].
export const setHistoryFilter = defineRpc({ name: "history.filter", input: z.object({ filter: z.array(HistoryFilter) }), output: view });
// Archives a Wrap up row's sessions, acknowledging what others did to the work [ATT-22]. `confirm` is the sheet that named
// unsaved work, and `terminals` the open terminals it named.
export const archiveSessions = defineRpc({
  name: "attention.archive",
  input: z.object({
    targets: z.array(ArchiveTarget),
    confirm: z.boolean(),
    terminals: z.array(z.string()).default([]),
  }),
  output: z.custom<ArchiveOutcome>(),
});
// A kept worktree tried again on its own, with the same sheet; or dismissed, leaving the worktree be [ATT-22].
export const archiveWorktree = defineRpc({
  name: "attention.archive-worktree",
  input: z.object({ workspaceId: z.string(), confirm: z.boolean(), terminals: z.array(z.string()).default([]) }),
  output: z.custom<ArchiveOutcome>(),
});
export const dismissKept = defineRpc({ name: "attention.dismiss-kept", input: z.object({ workspaceId: z.string() }), output: view });
// One tab's dismissed items back, or every tab's [ATT-08].
export const restoreDismissed = defineRpc({ name: "attention.restore-dismissed", input: z.object({ tab: z.enum(["doing", "waiting"]).optional() }), output: view });
// Adds one entry to codeRepos in config.json [SES-07].
export const setCodeRepo = defineRpc({ name: "config.set-code-repo", input: z.object({ issueRepo: z.string(), codeRepo: z.string() }), output: view });
// What the setup checklist shows when nothing loads [SET-01].
export const setupStatus = defineRpc({ name: "setup.status", input: z.object({}), output: z.custom<SetupStatus>() });
// The settings screen: the orgs and repos in config.json, each checked on GitHub as it's added [SRC-02].
export const getCoverage = defineRpc({ name: "config.coverage", input: z.object({}), output: z.custom<ConfigStatus>() });
export const checkCoverage = defineRpc({ name: "config.check-coverage", input: z.object({ kind: CoverageKind, name: z.string() }), output: z.custom<CoverageCheck>() });
export const setCoverage = defineRpc({ name: "config.set-coverage", input: z.object({ orgs: z.array(z.string()), repos: z.array(z.string()) }), output: done });
// Where Next up looks, chosen in settings [NXT-04]; orgs are picked from the ones I belong to.
export const setNextUpSources = defineRpc({ name: "config.set-next-up", input: z.object({ mine: z.boolean(), orgs: z.array(z.string()), repos: z.array(z.string()) }), output: done });
// The org issue fields settings offers for Next up, and which one each role uses [NXT-04].
export const issueFields = defineRpc({ name: "config.issue-fields", input: z.object({}), output: z.custom<{ fields: IssueField[] }>() });
// Only the roles given change; one left out keeps what config.json says, including finding its field by name.
const fieldChoice = z.string().nullable().optional();
export const setNextUpFields = defineRpc({ name: "config.set-next-up-fields", input: z.object({ priority: fieldChoice, effort: fieldChoice, scope: fieldChoice }), output: done });
// Replies on others' threads without a tag, from settings [ATT-17].
export const setFollowThreads = defineRpc({ name: "config.set-follow-threads", input: z.object({ on: z.boolean() }), output: done });
// Only questions wait, from settings [WAI-01].
export const setOnlyQuestionsWait = defineRpc({ name: "config.set-only-questions-wait", input: z.object({ on: z.boolean() }), output: done });
// Bitbucket Cloud, read through bkt [SRC-03]: its settings, its login's status, and a repo checked before it's added.
export const setBitbucket = defineRpc({
  name: "config.set-bitbucket",
  input: z.object({ enabled: z.boolean().optional(), workspaces: z.array(z.string()).optional(), repos: z.array(z.string()).optional() }),
  output: done,
});
export const bitbucketStatus = defineRpc({ name: "config.bitbucket-status", input: z.object({}), output: z.custom<BitbucketStatus>() });
export const checkBitbucketRepo = defineRpc({ name: "config.check-bitbucket-repo", input: z.object({ name: z.string() }), output: z.custom<CoverageCheck>() });
// Jira Cloud, read through twg, for Next up [SRC-04]: its settings, whether twg can read it, and a project checked before it's added.
export const setJira = defineRpc({
  name: "config.set-jira",
  input: z.object({ enabled: z.boolean().optional(), projects: z.array(z.string()).optional() }),
  output: done,
});
export const jiraStatus = defineRpc({ name: "config.jira-status", input: z.object({}), output: z.custom<JiraStatus>() });
export const checkJiraProject = defineRpc({ name: "config.check-jira-project", input: z.object({ name: z.string() }), output: z.custom<CoverageCheck>() });
// Looked at: the items' new-activity dots go until someone else does something [ATT-25].
export const markSeen = defineRpc({ name: "attention.seen", input: z.object({ keys: z.array(z.string()) }), output: view });
export const myOrgs = defineRpc({ name: "config.my-orgs", input: z.object({}), output: z.object({ orgs: z.array(z.string()) }) });
// Remember the scopes and sources ticked in Next up's filter [NXT-03, NXT-09].
export const setScopes = defineRpc({ name: "next-up.scopes", input: z.object({ scopes: z.array(z.string()) }), output: view });
export const setSources = defineRpc({ name: "next-up.sources", input: z.object({ sources: z.array(z.string()) }), output: view });
// And the project statuses [NXT-03].
export const setProjectFilter = defineRpc({ name: "next-up.projects", input: z.object({ projects: z.array(z.string()) }), output: view });
// Unclaimed grouped by repository, or not [NXT-14].
export const setUnclaimedByRepo = defineRpc({ name: "next-up.by-repo", input: z.object({ on: z.boolean() }), output: view });
export const setRepoFolded = defineRpc({ name: "next-up.fold-repo", input: z.object({ repo: z.string(), folded: z.boolean() }), output: view });
// Whether the gh login may read projects, asked again now, for Settings [NXT-12].
export const projectsAccess = defineRpc({ name: "config.projects-access", input: z.object({}), output: z.custom<ProjectsAccess>() });

// GitHub changes, each from an explicit tap [SAFE-01], answered with the list after it.
// `key` is the card it was done from, which shows the change until GitHub's search does [FRESH-02].
export const updateBranch = defineRpc({ name: "pr.update-branch", input: z.object({ key: z.string(), target }), output: view });
export const mergePullRequest = defineRpc({ name: "pr.merge", input: z.object({ key: z.string(), target }), output: view });
export const closePullRequest = defineRpc({ name: "pr.close", input: z.object({ key: z.string(), target, comment: z.string().optional() }), output: view });
export const claimIssue = defineRpc({ name: "issue.claim", input: z.object({ key: z.string(), target }), output: view });
export const unclaimIssue = defineRpc({ name: "issue.unclaim", input: z.object({ key: z.string(), target }), output: view });
// Close an issue from Next up; reopen is its Undo [NXT-11].
export const closeIssue = defineRpc({ name: "issue.close", input: z.object({ key: z.string(), target, reason: IssueCloseReason, comment: z.string().optional() }), output: view });
export const reopenIssue = defineRpc({ name: "issue.reopen", input: z.object({ key: z.string(), target }), output: view });
// `ready: false` and `on: false` are the Undo of each.
export const setReady = defineRpc({ name: "pr.ready", input: z.object({ key: z.string(), target, ready: z.boolean() }), output: view });
export const setAutoMerge = defineRpc({ name: "pr.auto-merge", input: z.object({ key: z.string(), target, on: z.boolean() }), output: view });
// Ask people or teams ("org/slug") to review; `on: false` withdraws them for Undo [PRS-12].
export const requestReviewers = defineRpc({ name: "pr.request-reviewers", input: z.object({ key: z.string(), target, reviewers: z.array(z.string()), on: z.boolean() }), output: view });
// Ask Bitbucket reviewers to look again with a comment tagging them, answered with its id for Undo, which deletes it [PRS-16].
export const askReviewAgain = defineRpc({
  name: "pr.ask-review-again",
  input: z.object({ key: z.string(), target, accountIds: z.array(z.string()).min(1), message: z.string() }),
  output: z.object({ view, commentId: z.number() }),
});
export const withdrawAskAgain = defineRpc({ name: "pr.withdraw-ask-again", input: z.object({ key: z.string(), target, commentId: z.number() }), output: view });
export const react = defineRpc({ name: "comment.react", input: z.object({ key: z.string(), subjectIds: z.array(z.string()), on: z.boolean() }), output: view });
export const rerunFailed = defineRpc({ name: "checks.rerun", input: z.object({ key: z.string(), repo: z.string(), runIds: z.array(z.number()) }), output: view });

// What an item's sheet shows beyond the card [ATT-06]. `checks` asks for failing checks too, for Rerun.
export const itemDetails = defineRpc({
  name: "item.details",
  input: z.object({ subject: z.object({ kind: z.enum(["pr", "issue"]), repo: z.string(), number: z.number() }), target: target.optional(), checks: z.boolean() }),
  output: z.custom<ItemDetails>(),
});

// Who the reviewer picker offers, fetched when it opens [PRS-12].
export const reviewerChoices = defineRpc({ name: "pr.reviewer-choices", input: z.object({ target }), output: z.custom<ReviewerChoices>() });

// The branch a session on an issue starts from, when its code lives in another repo [SES-07].
export const defaultBranch = defineRpc({ name: "repo.default-branch", input: z.object({ repo: z.string() }), output: z.object({ name: z.string().nullable() }) });

// Context for a session prompt: failing logs, unresolved threads, descriptions [SES-04].
export const sessionContext = defineRpc({
  name: "session.context",
  input: z.object({ kind: SessionKind, target }),
  output: z.object({ context: z.string() }),
});

// Where a feedback session runs and the version it reports [FB-01].
export const feedbackInfo = defineRpc({ name: "feedback.info", input: z.object({}), output: z.custom<FeedbackInfo>() });
// The host's ready providers, read by the plugin's server: the app's own snapshot can arrive compact, with no entries [SES-06].
export const readyProviders = defineRpc({ name: "providers.ready", input: z.object({}), output: z.custom<{ providers: ReadyProvider[] }>() });

// A newer Attention Span, by Paseo's own update check; null when there's none or it was put off [UPD-01].
export const checkUpdate = defineRpc({ name: "update.check", input: z.object({}), output: z.custom<UpdateNotice | null>() });
// Starts `paseo plugin update` for the version on offer; it restarts the plugin when it's done.
export const applyUpdate = defineRpc({ name: "update.apply", input: z.object({ latest: z.string() }), output: done });
export const skipUpdate = defineRpc({ name: "update.skip", input: z.object({ latest: z.string() }), output: done });

// What the New issue sheet starts with next time: the repository and agent profile it just started with [ISS-01].
export const setNewIssueChoice = defineRpc({ name: "new-issue.choice", input: z.object({ repo: z.string(), profileId: z.string().nullable() }), output: view });
