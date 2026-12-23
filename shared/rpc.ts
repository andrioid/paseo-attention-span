import { defineRpc } from "@getpaseo/plugin";
import type { CodeRepoSuggestion } from "./code-repos";
import { z } from "zod";
import { type AttentionView, type FailingChecks, FeedId, HistoryFilter, IssueCloseReason, type ItemDetails, type ProjectsAccess, type ReviewerChoices, type Target } from "./attention";
import { type ArchiveOutcome, ArchiveTarget } from "./archive";
import { SessionKind } from "./config";
import { type ConfigStatus, type CoverageCheck, CoverageKind, type FoundProject, type HostSwitched, type IssueField, type SetupStatus } from "./setup";
import type { FeedbackInfo } from "./feedback";
import { type AgentChoices, PROFILE_ROLES, type ReadyProvider } from "./providers";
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
// Got it on the notice of a host newly listed beside GitHub. Kept in state.json; nothing is sent anywhere.
export const gotItHost = defineRpc({ name: "host.got-it", input: z.object({ host: z.string() }), output: view });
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
// A session just started, with its new worktree, put away to start it in another repository [SES-14].
export const takeBackStart = defineRpc({
  name: "attention.take-back-start",
  input: z.object({
    agentId: z.string(),
    // The card it was started on, for the row a worktree that stays is kept under.
    item: z.object({ itemKey: z.string(), title: z.string(), repo: z.string(), number: z.number(), kind: z.enum(["issue", "pr"]) }),
  }),
  output: z.custom<ArchiveOutcome>(),
});
export const archiveWorktree = defineRpc({
  name: "attention.archive-worktree",
  input: z.object({ workspaceId: z.string(), confirm: z.boolean(), terminals: z.array(z.string()).default([]) }),
  output: z.custom<ArchiveOutcome>(),
});
export const dismissKept = defineRpc({ name: "attention.dismiss-kept", input: z.object({ workspaceId: z.string() }), output: view });
// One tab's dismissed items back, or every tab's [ATT-08].
export const restoreDismissed = defineRpc({ name: "attention.restore-dismissed", input: z.object({ tab: z.enum(["doing", "waiting"]).optional() }), output: view });
// Adds a repository to an issue source's codeRepos in config.json, or with `remove` takes it off [SES-07].
export const setCodeRepo = defineRpc({ name: "config.set-code-repo", input: z.object({ issueRepo: z.string(), codeRepo: z.string(), remove: z.boolean().default(false) }), output: view });
// Repositories an issue source's code may live in, as merged work says, for the picker and Settings [SES-13].
export const codeRepoSuggestions = defineRpc({ name: "config.code-repo-suggestions", input: z.object({ source: z.string() }), output: z.object({ suggestions: z.custom<CodeRepoSuggestion[]>() }) });
// What the setup checklist shows when nothing loads [SET-01], and settings' hosts.
export const setupStatus = defineRpc({ name: "setup.status", input: z.object({}), output: z.custom<SetupStatus>() });
// A host on or off, from settings or the checklist [SRC-07].
export const setHost = defineRpc({ name: "config.set-host", input: z.object({ host: z.string(), on: z.boolean() }), output: z.custom<HostSwitched>() });
// A host's settings; GitHub's without one, from an app before every host had them.
const at = { host: z.string().optional() };
// The settings screen: the orgs and repos in config.json, each checked on their host as it's added [SRC-02].
export const getCoverage = defineRpc({ name: "config.coverage", input: z.object({}), output: z.custom<ConfigStatus>() });
export const checkCoverage = defineRpc({ name: "config.check-coverage", input: z.object({ ...at, kind: CoverageKind, name: z.string() }), output: z.custom<CoverageCheck>() });
export const setCoverage = defineRpc({ name: "config.set-coverage", input: z.object({ ...at, orgs: z.array(z.string()), repos: z.array(z.string()) }), output: done });
// Where Next up looks, chosen in settings [NXT-04]; orgs are picked from the ones I belong to.
export const setNextUpSources = defineRpc({ name: "config.set-next-up", input: z.object({ ...at, mine: z.boolean(), orgs: z.array(z.string()), repos: z.array(z.string()) }), output: done });
// The org issue fields settings offers for Next up, and which one each role uses [NXT-04].
export const issueFields = defineRpc({ name: "config.issue-fields", input: z.object(at), output: z.custom<{ fields: IssueField[] }>() });
// Only the roles given change; one left out keeps what config.json says, including finding its field by name.
const fieldChoice = z.string().nullable().optional();
// Where a host's unclaimed issues come from [NXT-16].
export const setNextUpMode = defineRpc({ name: "config.set-next-up-mode", input: z.object({ ...at, mode: z.enum(["coverage", "listed", "off"]) }), output: done });
export const setNextUpFields = defineRpc({ name: "config.set-next-up-fields", input: z.object({ ...at, priority: fieldChoice, effort: fieldChoice, scope: fieldChoice }), output: done });
// Replies on others' threads without a tag, from settings [ATT-17].
export const setFollowThreads = defineRpc({ name: "config.set-follow-threads", input: z.object({ on: z.boolean() }), output: done });
// Only questions wait, from settings [WAI-01].
export const setOnlyQuestionsWait = defineRpc({ name: "config.set-only-questions-wait", input: z.object({ on: z.boolean() }), output: done });
// Paseo's agent profiles and what its default is now, for Settings [SES-01, SES-06].
export const agentChoices = defineRpc({ name: "providers.agent-choices", input: z.object({}), output: z.custom<AgentChoices>() });
// The agent profile sessions use, by its Paseo id, for reviews or every other session; null for Paseo's default [SES-01].
export const setProfile = defineRpc({ name: "config.set-profile", input: z.object({ role: z.enum(PROFILE_ROLES), profileId: z.string().nullable() }), output: done });
// Where I'm a member, and projects found by key or name, to pick a source from [SRC-02, NXT-04].
export const myOrgs = defineRpc({ name: "config.my-orgs", input: z.object(at), output: z.object({ orgs: z.array(z.string()) }) });
export const findProjects = defineRpc({
  name: "config.find-projects",
  input: z.object({ ...at, query: z.string() }),
  output: z.object({ projects: z.array(z.custom<FoundProject>()) }),
});
// Remember the scopes and sources ticked in Next up's filter [NXT-03, NXT-09].
export const setScopes = defineRpc({ name: "next-up.scopes", input: z.object({ scopes: z.array(z.string()) }), output: view });
export const setSources = defineRpc({ name: "next-up.sources", input: z.object({ sources: z.array(z.string()) }), output: view });
// And the project statuses [NXT-03].
export const setProjectFilter = defineRpc({ name: "next-up.projects", input: z.object({ projects: z.array(z.string()) }), output: view });
// Unclaimed grouped by repository, or not [NXT-14].
export const setUnclaimedByRepo = defineRpc({ name: "next-up.by-repo", input: z.object({ on: z.boolean() }), output: view });
// Whether the gh login may read projects, asked again now, for Settings [NXT-12].
export const projectsAccess = defineRpc({ name: "config.projects-access", input: z.object({}), output: z.custom<ProjectsAccess>() });

// Changes at the source the target's repository is on (server/source.ts), each from an explicit tap [SAFE-01], answered with the list after it.
// `key` is the card it was done from; the card that has the target then shows it until a fetch does [FRESH-02].
export const updateBranch = defineRpc({ name: "pr.update-branch", input: z.object({ key: z.string(), target }), output: view });
export const mergePullRequest = defineRpc({
  name: "pr.merge",
  input: z.object({ key: z.string(), target, includeDownstack: z.boolean().optional() }),
  output: z.custom<AttentionView | "confirmStack" | "pending" | "enqueued">(),
});
export const closePullRequest = defineRpc({ name: "pr.close", input: z.object({ key: z.string(), target, comment: z.string().optional() }), output: view });
// Its Undo, where the source has it.
export const reopenPullRequest = defineRpc({ name: "pr.reopen", input: z.object({ key: z.string(), target }), output: view });
export const claimIssue = defineRpc({ name: "issue.claim", input: z.object({ key: z.string(), target }), output: view });
export const unclaimIssue = defineRpc({ name: "issue.unclaim", input: z.object({ key: z.string(), target }), output: view });
// Close an issue from Next up, with a reason where its provider has them; reopen is its Undo [NXT-11].
export const closeIssue = defineRpc({ name: "issue.close", input: z.object({ key: z.string(), target, reason: IssueCloseReason.optional(), comment: z.string().optional() }), output: view });
export const reopenIssue = defineRpc({ name: "issue.reopen", input: z.object({ key: z.string(), target }), output: view });
// `ready: false` and `on: false` are the Undo of each.
export const setReady = defineRpc({ name: "pr.ready", input: z.object({ key: z.string(), target, ready: z.boolean() }), output: view });
export const setAutoMerge = defineRpc({ name: "pr.auto-merge", input: z.object({ key: z.string(), target, on: z.boolean() }), output: view });
// Ask people or teams ("org/slug") to review; `on: false` withdraws them for Undo [PRS-12].
export const requestReviewers = defineRpc({ name: "pr.request-reviewers", input: z.object({ key: z.string(), target, reviewers: z.array(z.string()), on: z.boolean() }), output: view });
// `target` is what the comments are on: the ids alone don't say whose they are.
export const react = defineRpc({
  name: "comment.react",
  input: z.object({ key: z.string(), target: z.object({ key: z.string(), repo: z.string() }), subjectIds: z.array(z.string()), on: z.boolean() }),
  output: view,
});
// With the failing checks the sheet knows, its stack's too.
export const rerunFailed = defineRpc({ name: "checks.rerun", input: z.object({ key: z.string(), target, failing: z.array(z.custom<FailingChecks>()) }), output: view });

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
export const checkoutRound = defineRpc({ name: "session.checkout-round", input: z.object({ target, projectId: z.string() }), output: z.string() });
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

// Host and project scope every workspace ID. Bulk confirmation never authorizes stopping work.
export const archiveWorkspaces = defineRpc({
  name: "sidebar.archive-workspaces",
  input: z.object({
    host: z.string(),
    project: z.string(),
    ids: z.array(z.string()),
    merged: z.array(z.object({ id: z.string(), tabs: z.array(z.string()), keys: z.array(z.string()) })).optional(),
    archive: z.boolean(),
    stop: z.array(z.string()).optional(),
  }),
  output: z.array(z.object({ id: z.string(), reason: z.string().optional(), busy: z.array(z.string()), canStop: z.boolean(), archived: z.boolean() })),
});
