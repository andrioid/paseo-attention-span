import { z } from "zod";
import type { OthersChange } from "./changes";
import { keySet, uniqueKeys } from "./names";
import type { KeptRow } from "./archive";
import type { NewIssueInfo } from "./new-issue";
import type { AttentionConfig, MergeMethod, SessionKind } from "./config";
import { GITHUB_HOST, issueName, itemKey, type ProviderId, repoPlace } from "./identity";
import type { Work } from "./work";
import { wordsAt } from "./systems";

// Tabs tell the story of my work: what I finished, what needs me, what waits on others, what's next.
export type TabId = "history" | "doing" | "waiting" | "next";

// Each tab's data comes from one feed, fetched from GitHub on its own schedule. History changes only when I finish something.
export const FeedId = z.enum(["live", "history"]);
export type FeedId = z.infer<typeof FeedId>;
export const TAB_FEED: Record<TabId, FeedId> = { history: "history", doing: "live", waiting: "live", next: "live" };

// Within a tab, top to bottom. The order is also the priority: an item appears once, under the first section whose rule
// holds, its most urgent reason [ATT-02]. Moving a line here changes which section wins.
export const SECTIONS = {
  // Finished or out of my hands, with open Paseo sessions left to tidy up [ATT-22].
  wrap: { tab: "doing", title: "Wrap up" },
  reply: { tab: "doing", title: "Waiting for your reply" },
  // Someone answered my question without mentioning me [ATT-16].
  answered: { tab: "doing", title: "Answered" },
  assigned_pr: { tab: "doing", title: "Pull requests assigned to you" },
  review: { tab: "doing", title: "Review requested" },
  // What I can finish comes before what needs fixing.
  ready: { tab: "doing", title: "Ready to merge" },
  ci: { tab: "doing", title: "CI failing" },
  changes: { tab: "doing", title: "Changes requested" },
  upstream: { tab: "doing", title: "Needs upstream" },
  // Nobody has the next move until I ask someone [PRS-12].
  needs_reviewer: { tab: "doing", title: "Needs a reviewer" },
  // My drafts, and issues I started a session on that no other card shows yet [PRS-05, SES-11].
  drafts: { tab: "doing", title: "In progress" },
  // Waiting groups these by who they wait on, not by section [WAI-01].
  wait_review: { tab: "waiting", title: "Waiting for review" },
  wait_reviewer: { tab: "waiting", title: "Waiting for the reviewer" },
  wait_ci: { tab: "waiting", title: "CI running" },
  wait_answer: { tab: "waiting", title: "Questions I asked" },
  // What someone else did to my work, unread at the top of History [HIS-07].
  changed: { tab: "history", title: "Changed by others" },
  // [HIS-01, HIS-02]
  done: { tab: "history", title: "Done" },
  reviewed: { tab: "history", title: "Reviewed" },
  // Cleared changes that weren't my finished work: a PR closed unmerged, work taken out of my hands, a reopen [HIS-06, HIS-07].
  handed_off: { tab: "history", title: "Changed by others" },
} as const satisfies Record<string, { tab: TabId; title: string }>;
export type SectionId = keyof typeof SECTIONS;
export const SECTION_ORDER = Object.keys(SECTIONS) as SectionId[];

// The first is the card's main action; the item's sheet lists them all.
export type ActionId =
  | "reply"
  | "acknowledge"
  | "review"
  | "fix"
  | "rerun"
  // Opens the pipeline that waits for a job to be started by hand.
  | "start_job"
  | "address"
  | "update"
  | "rebase"
  | "refresh"
  | "ready"
  | "request_review"
  | "automerge"
  | "merge"
  | "close"
  | "start"
  // Clears a Changed by others note; nothing changes on GitHub [HIS-07].
  | "got_it";

// What History's filter can add to each week, both off at first [HIS-07].
export const HistoryFilter = z.enum(["reviewed", "changed"]);
export type HistoryFilter = z.infer<typeof HistoryFilter>;

// A short state label on a row [ATT-05]; tone picks its color.
export interface Chip {
  text: string;
  tone: "good" | "bad" | "warn" | "neutral";
  // In place of the dot, where a picture says it better.
  indicator?: Indicator;
  icon?: "thumbUp" | "hourglass";
  // What it means in words, on hover and to screen readers [ATT-11, ATT-19].
  hint?: string;
}

export type PersonRole = "author" | "changes";

// The person (or bot) I'm waiting on, or who is waiting on me.
export interface Person {
  login: string;
  // What they're called, where the login is only an id; the same on a reviewer and whom work waits on.
  name?: string;
  // What they are to the item, where no quote says it: who opened it, or whose comments are left to address [ATT-19].
  role?: PersonRole;
  avatarUrl?: string;
  bot: boolean;
  since: string;
  snippet?: string;
  url?: string;
  // What they said it on; on a card that's older, what leads it.
  key?: string;
  // Mentions only: every comment still waiting on me, for 👍 [MEN-02].
  comments?: WaitingComment[];
}

// Someone my waiting work waits on: a reviewer I asked, one who asked for changes, or someone I tagged. Never a guess [WAI-02].
export interface WaitingOn {
  login: string;
  name?: string;
  // The host the account is on, where it isn't github.com: the same login there is someone else.
  host?: string;
  avatarUrl?: string;
  team: boolean;
  // A requested bot reviewer: nobody to send a list to [WAI-03].
  bot?: boolean;
  // Since I asked or tagged them, or last pushed or replied.
  since: string;
}

// What my work waits for: on items in Waiting, and on my PRs in Doing that wait on reviewers too, which Waiting lists as
// well [WAI-01, PRS-15].
export interface Wait {
  blocked?: boolean;
  // In a word or two: "review", "re-review", "question", "tagged". None where the chips already say, like blocked by repo rules.
  reason?: string;
  // Since I asked, tagged, pushed or replied.
  since: string;
  // Waited at least waitingTooLongDays, where nudging is fair: not while the next step is mine, like failing CI, conflicts,
  // changes to make or a reply I owe, nor while CI runs [ATT-11].
  tooLong?: boolean;
}

// The same person or team, whatever the login's case [WAI-01].
export const waitingKey = ({ login, host = GITHUB_HOST, team }: Pick<WaitingOn, "login" | "host" | "team">): string => `${host}:${team ? "team" : "user"}:${login.toLowerCase()}`;

// Waiting's work under someone it waits on, longest wait first; the last group, without anyone, is work no person holds up.
// Work waiting on several people is under each [WAI-01, WAI-03].
export interface WaitingGroup {
  who?: WaitingOn;
  items: Item[];
}

export interface WaitingComment {
  // The comment's node, or the issue or PR when its description mentions me.
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
}

// Someone who can be asked to review: a person, or a team as "org/slug" [PRS-12].
export interface Reviewer {
  login: string;
  name?: string;
  avatarUrl?: string;
  team: boolean;
}

// What the reviewer picker offers, fetched when it opens [PRS-12, GH-01].
export interface ReviewerChoices {
  // GitHub's suggestions, from who touched the changed code.
  suggested: Reviewer[];
  // Who reviewed or was asked on my other PRs in the repo.
  recent: Reviewer[];
  teams: Reviewer[];
  // Who's in the project, where the provider suggests nobody.
  members?: Reviewer[];
  // Why some are missing, when the provider wouldn't list them.
  teamsNote?: string;
}

// The reasons for closing an issue that Next up offers, where its provider has them [NXT-11].
export const IssueCloseReason = z.enum(["completed", "not_planned"]);
export type IssueCloseReason = z.infer<typeof IssueCloseReason>;

// What a session or GitHub action works on.
export interface Target {
  kind: "pr" | "issue";
  // Where that isn't the card's own.
  key?: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  // Pull requests only.
  id?: string;
  headRefName?: string;
  baseRefName?: string;
  headRefOid?: string;
  round?: string;
  defaultBranch?: string;
  pipelineUrl?: string;
  // It has none yet, and that's the page of all.
  pipelineMissing?: true;
  // Missing where there's none to choose [PRS-04].
  mergeMethod?: MergeMethod;
  // Merged with its project's method, which says whether its commits are squashed, or leaves that to it.
  merging?: Merging;
  // Every PR in the stack, bottom first: mine, and others' that ask for my review [ATT-04].
  stack?: StackPr[];
}

export interface Merging {
  // Unknown where the provider doesn't say.
  squash?: boolean;
  fixed?: boolean;
}

export interface StackPr {
  number: number;
  head: string;
  base: string;
  // Someone else's, asking for my review; the rest are mine.
  review?: true;
  // Asking for my review again after I reviewed it: when, and on which commit [REV-02].
  reviewed?: LastReview;
}

export interface LastReview {
  at: string;
  // The commit my review was made on; missing when GitHub no longer has it.
  oid?: string;
}

// The PRs in a target's stack asking for my review again [REV-02].
export function reviewAgain(target: Pick<Target, "stack">): StackPr[] {
  return (target.stack ?? []).filter((pr) => pr.review && pr.reviewed);
}

// The PRs of mine in a target's stack: what Rebase, Refresh and Rerun act on. Others' branches are never pushed [ATT-04].
export function ownStack(target: Pick<Target, "stack">): StackPr[] {
  return (target.stack ?? []).filter((pr) => !pr.review);
}

// The PR a session checks out: for Review of a stack, its top, which has every PR's changes; otherwise the target [ATT-04].
export function checkoutPr(kind: SessionKind, target: Pick<Target, "number" | "headRefName" | "stack">): { number: number; head?: string } {
  const top = target.stack?.at(-1);
  return kind === "review" && top && target.stack!.length > 1 ? { number: top.number, head: top.head } : { number: target.number, head: target.headRefName };
}

// The name of a session and its new workspace; a review says so, apart from work on my own PRs [SES-09].
export function sessionTitle(kind: SessionKind, target: Pick<Target, "kind" | "repo" | "number" | "title">, hosts?: Hosts): string {
  const name = target.kind === "issue" ? issueName(itemKey(target.repo, target.number, "-")) : null;
  const item = `${name ?? `${target.kind === "pr" ? wordsAt(target.repo, hosts).pr : "Issue"} ${target.number}`}: ${target.title}`;
  return (kind === "review" ? `Review ${item}` : item).slice(0, 120);
}

export type PrState = "OPEN" | "DRAFT" | "CLOSED" | "MERGED";

export interface SubRow {
  key: string;
  // An issue; everything else is a change.
  issue?: true;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  // Optional for older saved groups; mergedAt and draft are the fallback.
  state?: PrState;
  chips: Chip[];
  // Behind its parent, conflicting or failing CI: shown even when the stack is collapsed.
  attention: boolean;
  // History only: who merged it, when it wasn't me [HIS-05].
  mergedBy?: string;
  // History only: the branch it merged from, and when, so a session left on it finds its row in Wrap up [ATT-22].
  headRefName?: string;
  mergedAt?: string;
}

export interface FollowUp {
  who: WaitingOn;
  reason: string;
  since: string;
  title: string;
  url: string;
  repo: string;
  number: number;
}

export interface Item {
  key: string;
  section: SectionId;
  kind: "pr" | "issue";
  draft: boolean;
  repo: string;
  number: number;
  title: string;
  url: string;
  chips: Chip[];
  person?: Person;
  // When separate PRs share an issue, retain the card for each independent action target [NAV-10, WAI-06].
  prCards?: Item[];
  ciFailing?: boolean;
  // Whom it waits on: in Waiting, and on my PRs in Doing whom I asked that hasn't reviewed yet [WAI-02, PRS-15].
  waitingOn?: WaitingOn[];
  wait?: Wait;
  // Why its provider couldn't merge or rebase what its actions apply to, in its words.
  problem?: string;
  actions: ActionId[];
  // Linked PRs under an issue, or the PRs above the bottom of a stack.
  children: SubRow[];
  target: Target;
  // What Close closes, where that isn't the target: a stack's top, so nothing is left building on a closed PR [PRS-16].
  closes?: Target;
  // Latest activity by someone else, for bringing back dismissed items [ATT-08].
  othersActivityAt: string;
  // My latest words or push on it, which bring back a dismissed wait too: my comments on a thread, or a push, review reply or
  // conversation comment on my PR [ATT-08].
  mineAt?: string;
  // History only: when it merged or closed.
  closedAt?: string;
  // What kind of work it is, when that can be told: in History from its labels too, in Doing from what the live lists
  // already have, an issue assigned to me or a PR's title [HIS-04, ATT-25].
  work?: Work;
  // History only: an issue closed as not planned, kept out of the copied week [HIS-03].
  notPlanned?: true;
  // A PR of mine I closed without merging, for Wrap up's words [ATT-22].
  closedUnmerged?: true;
  // History only: who merged my PR, when it wasn't me [HIS-05].
  mergedBy?: string;
  // History only: who closed an issue assigned to me, when it wasn't me [HIS-07].
  closedBy?: string;
  // A Changed by others note, unread or cleared [HIS-06, HIS-07].
  change?: OthersChange;
  // Doing's Wrap up only: its open sessions and what finishing looked like [ATT-22].
  wrap?: WrapInfo;
  // Only on the server, on a card with several changes, or a change and a reason of the issue's own: what each says, the issue
  // among them, so a dismissal of one is told from one of the rest [ATT-08].
  changes?: CardChange[];
  // Only on the server: what the issues its changes of mine name are called, branches' first, where they name any, and its own
  // row for beneath one that leads it from another source [ATT-03].
  named?: { names: string[]; row?: SubRow };
  // Issues its changes name besides the one that leads it.
  related?: SubRow[];
}

// What a dismissal of a change is compared with [ATT-08].
export interface CardChange extends Pick<Item, "key" | "othersActivityAt" | "mineAt"> {
  // Its stack's, on the PR that says why; the others' don't matter there.
  section?: SectionId;
  // My push or review reply on a PR above my bottom one: it brings nothing back there, so a dismissal has it too.
  mineAbove?: string;
}

// An item with nothing on it yet: no chips, actions or sub-rows, and no one else's activity unless given. Callers add the rest.
export function baseItem(
  { key, section, kind, repo, number, title, url }: Pick<Item, "key" | "section" | "kind" | "repo" | "number" | "title" | "url">,
  othersActivityAt = "1970-01-01T00:00:00Z",
): Item {
  return { key, section, kind, draft: false, repo, number, title, url, chips: [], actions: [], children: [], target: { kind, repo, number, title, url }, othersActivityAt };
}

// An open issue whose PRs of mine, grouped under it, have all merged, with none open for it: Wrap up asks "Close #12?" [ATT-24].
export interface CloseAsk {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  // My merged PRs under it, oldest merge first, each with its mergedAt.
  prs: SubRow[];
  // The latest of their merges: Keep open lasts until a later one.
  mergedAt: string;
}

// A Wrap up row's sessions: all idle, or it wouldn't be there [ATT-22, ATT-24].
export interface WrapInfo {
  sessions: AgentSummary[];
  // The finished item's own key; the row's is prefixed with "wrap:" so it never collides with it.
  itemKey: string;
  // memberKeys of the finished item: what its sessions are on and what archiving acknowledges [ATT-22].
  keys: string[];
  // "merged by dave 2h ago" or "closed 6h ago by alice", made when the row is.
  finish: string;
  // A session on someone else's PR that merged: its card says "review session" in words.
  review?: true;
  // An open issue whose PRs of mine all merged: the row asks "Close #12?", and has sessions only when one is open on that
  // work. Closing leaves its sessions to the usual row [ATT-24].
  ask?: true;
}

// A Wrap up row: with its sessions and keys; one asking to close an issue may have no session [ATT-22, ATT-24].
export type WrapItem = Item & { section: "wrap"; wrap: WrapInfo };

// The GitHub work an item stands for: itself, the PRs under it, and the work a change note is about, spelled as GitHub
// spells them, since Paseo's labels match exactly. Compare them with keySet [ATT-03, ATT-04, HIS-07].
export function memberKeys(item: Pick<Item, "key" | "children"> & { change?: Pick<OthersChange, "key"> }): string[] {
  return uniqueKeys([item.key, ...(item.change ? [item.change.key] : []), ...item.children.map((child) => child.key)]);
}

// The changes on a card, so without the issue leading it. None on an issue's own card [ATT-03, ATT-04].
export const changeKeys = (item: Pick<Item, "key" | "kind" | "children">): string[] => [...(item.kind === "pr" ? [item.key] : []), ...item.children.map((child) => child.key)];

// What each change on a card says; an issue's own card says what it does itself [ATT-08].
export function changesOn({ key, section, othersActivityAt, mineAt, ...card }: Item): CardChange[] {
  const keys = changeKeys({ key, ...card });
  return card.changes ?? (keys.length ? keys : [key]).map((of) => ({ key: of, section, othersActivityAt, mineAt }));
}

// Each open stack's and issue group's member keys, lower case, under every member, and when it was last seen open; so a
// member that merges still knows its open siblings [ATT-04, ATT-22].
export type RememberedGroups = Record<string, { keys: string[]; at: string }>;

// The colors GitHub lets an org give issue field options and a project its Status options. GRAY is what nothing chosen looks
// like, so it's shown untinted [NXT-10].
export type GithubColor = "GRAY" | "BLUE" | "GREEN" | "YELLOW" | "ORANGE" | "RED" | "PINK" | "PURPLE";

// An open project an issue is on, with its place on the board's built-in Status field [NXT-12].
export interface IssueProject {
  id: string;
  title: string;
  status?: string;
  color?: GithubColor;
}

// An open project Next up's issues are on, with every option of its Status field in the board's order, for the filter [NXT-03].
export interface ProjectInfo {
  id: string;
  title: string;
  statuses: { name: string; color: GithubColor }[];
}

// Whether Next up can read projects, and if not, why and how to fix it, for Settings [NXT-12]. Without them Next up just
// leaves projects out.
export interface ProjectsAccess {
  // missing: the token lacks read:project; failed: GitHub refused or didn't answer for another reason; unknown: not asked yet.
  state: "on" | "missing" | "failed" | "unknown";
  // GitHub's own words when it failed for another reason, like an org's SSO.
  error?: string;
  // What went wrong reading them on the last refresh while they're on, like boards an org's SSO hides, in GitHub's words.
  warning?: string;
  // Where gh's token comes from: its own login, which `gh auth refresh` can widen, or an environment variable it reads first.
  token: "gh" | "GH_TOKEN" | "GITHUB_TOKEN";
}

// An issue to pick up: assigned to me [NXT-06] or nobody [NXT-01].
export interface NextUpIssue {
  key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: string;
  // What kind of work it is, told as History tells it, so closing it keeps it [NXT-15, HIS-04].
  work?: Work;
  priority?: string;
  effort?: string;
  scope?: string;
  defaultBranch?: string;
  // Ids of the Next up sources that found it; empty without sources of its own [NXT-09].
  sources: string[];
  // Its priority's place in the field's order, 0 first; missing when unknown [NXT-02].
  priorityRank?: number;
  // The color the org gave its priority option; missing when the org colored none, so the card falls back on rank [NXT-10].
  priorityColor?: GithubColor;
  // The open projects it's on [NXT-12]. Missing when projects can't be read, or when GitHub cut its list short with none open
  // in what came: then which boards it's on is unknown, so it's neither on one nor on none.
  projects?: IssueProject[];
  // Open PRs that close it: someone may already be on it [NXT-10].
  openPrs: { number: number; url: string; author: string | null }[];
  // My PRs under it have all merged and Wrap up asks whether to close it [ATT-24].
  prsMerged?: true;
  // A question or tag of mine on it waits on an answer, as its card in Waiting says; gone once that's answered or
  // dismissed [WAI-01, NXT-06].
  wait?: Wait;
  waitingOn?: WaitingOn[];
}

// More about an item, fetched when its sheet opens rather than in every refresh [GH-01].
export interface ItemDetails {
  // The PR actions apply to.
  size?: { additions: number; deletions: number; files: number };
  // The issues a PR closes, or the PRs that close an issue.
  linked: { number: number; title: string; url: string; state: string }[];
  // Only asked for when the item offers Rerun: each PR in the stack with failing checks.
  failing: FailingChecks[];
  // What it says, as Markdown, where a card doesn't lead to where that's read.
  description?: string;
}

export interface FailingChecks {
  pipelineId?: string;
  pr: number;
  // On GitHub, checks from GitHub Actions can be rerun; other status checks can't.
  checks: { name: string; rerunnable: boolean }[];
  // What's rerun: GitHub's workflow runs, or GitLab's pipeline.
  runs: { id: number; attempt: number }[];
}

// Where Next up's unclaimed issues came from: the config, my Paseo projects' repos, or nowhere [NXT-08].
export type UnclaimedSource = "config" | "projects" | "none";

export interface Attention {
  login: string;
  items: Item[];
  assigned: NextUpIssue[];
  unclaimed: NextUpIssue[];
  unclaimedFrom?: UnclaimedSource;
  // Key -> its effort's place in the field's order, where known, to order Next up across sources [NXT-02].
  effortRanks?: Record<string, number>;
  // The projects Next up's issues are on, for its filter [NXT-03, NXT-12].
  projects?: ProjectInfo[];
  // Repo -> who reviewed or was asked on my PRs there, latest first, for the reviewer picker [PRS-12].
  reviewers?: Record<string, Reviewer[]>;
  // Open issues changes elsewhere may name ("OPS-87") that the lists don't have, like those only looked up [ATT-03].
  issues?: Pick<NextUpIssue, "key" | "repo" | "number" | "title" | "url">[];
  // My PRs that ended lately, closed by me unmerged or merged: finished work for Wrap up, never shown in History; a merged
  // one stands in until History has it [ATT-22, FRESH-03].
  ownClosed?: Item[];
  // Issues Wrap up asks to close that the live refresh found closed since, or with a PR open for them [ATT-24].
  askOff?: string[];
  // Checks still running on an open PR of mine, or its provider still working out whether it may merge: the live feed is fetched again every few minutes until none are [FRESH-01].
  checksRunning?: boolean;
}

export interface Section {
  id: SectionId;
  title: string;
  items: Item[];
}

// A Paseo session started from an item [ATT-07].
export interface AgentSummary {
  // Another tab is the only evidence for this link. Keep it for navigation, never for bulk merged cleanup.
  inheritedItem?: boolean;
  id: string;
  // The item it was started on: an issue or a PR.
  itemKey: string;
  // The action it was started for; sessions started before kinds were saved have none.
  kind?: SessionKind;
  status: string;
  requiresAttention: boolean;
  attentionReason?: string | null;
  backgroundWork?: { count: number; runningCount?: number };
  title: string | null;
  workspaceId: string | null;
  lastActivityAt: string | null;
  // Its workspace, for Wrap up: whether its worktree holds unsaved work, and whether it's Paseo's own worktree [ATT-22].
  workspace?: SessionWorkspace;
  // The sub-agents it started, and theirs, unarchived: archived with it, and while one works its row stays out [ATT-22].
  subAgents?: { count: number; working: boolean };
}

export interface SessionWorkspace {
  kind: "directory" | "worktree" | "checkout" | "local_checkout";
  name: string;
  directory?: string;
  branch?: string;
  // The repository its checkout's remote is, to tell an item's sessions in several apart [SES-15].
  repo?: string;
  // Paseo's own reading: true when there are uncommitted changes; missing when it couldn't tell.
  dirty?: boolean;
  // Commits not on the upstream branch, from Paseo; missing when it couldn't tell.
  ahead?: number;
  // Previews only, where Paseo has no worktree: how many files and lines are uncommitted, and the terminals open, for the
  // confirm sheet's words.
  dirtyFiles?: number;
  dirtyLines?: { added: number; deleted: number };
  terminals?: string[];
}

// An item's open sessions: started on it or on any PR under it, until it's merged or closed.
// One that needs me comes first, then the most recent [SES-03].
export function itemSessions(agents: AgentSummary[], item: Pick<Item, "key" | "closedAt" | "children">): AgentSummary[] {
  if (item.closedAt) return [];
  return matchSessions(agents, [item.key, ...item.children.map((child) => child.key)]);
}

// A session working on its turn, or starting up [ATT-07].
export const isWorking = (agent: { status: string; backgroundWork?: { count: number; runningCount?: number } | null }): boolean =>
  agent.status === "running" || agent.status === "initializing" || (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) > 0;
export type AgentState = "input" | "failed" | "running" | "unread" | "idle";
export type Indicator = Exclude<AgentState, "idle"> | "checks" | "manual";
export const indicatorLabels: Record<Indicator, string> = {
  input: "Needs input",
  failed: "Agent failed",
  running: "Running",
  unread: "Unread result",
  checks: "Required checks failed",
  manual: "Start pipeline",
};
export function agentState(agent: Parameters<typeof isWorking>[0] & { requiresAttention?: boolean; attentionReason?: string | null }): AgentState {
  if (agent.attentionReason === "permission" || (agent.requiresAttention && !agent.attentionReason)) return "input";
  if (agent.requiresAttention && agent.attentionReason === "error") return "failed";
  if (isWorking(agent)) return "running";
  return agent.requiresAttention ? "unread" : "idle";
}

// A sub-agent holds its session back while it runs or needs me, as for a permission. Finished or failed, it stays flagged
// for attention nobody gives it, as reporting back is its parent's job, so those two don't count; any other flag, or one
// with no reason, does [ATT-22].
export function subAgentBusy(agent: { status: string; requiresAttention?: boolean; attentionReason?: string | null }): boolean {
  return isWorking(agent) || (!!agent.requiresAttention && agent.attentionReason !== "finished" && agent.attentionReason !== "error");
}

// What holds a session back, in words: "Review PR 46 is still working", or "… is waiting on a permission" [ATT-22].
export function busyWords(agent: { title?: string | null; requiresAttention?: boolean; attentionReason?: string | null }, again = false): string {
  const who = agent.title ?? "A session";
  if (agent.requiresAttention && agent.attentionReason === "permission") return `${who} is waiting on a permission`;
  return `${who} is ${again ? "working again" : "still working"}`;
}

// A session is idle when it isn't working and doesn't need me; Wrap up and archiving both ask [ATT-22].
export function isIdle(agent: { status: string; requiresAttention?: boolean }): boolean {
  return !agent.requiresAttention && !isWorking(agent);
}

export function matchSessions(agents: AgentSummary[], keys: string[]): AgentSummary[] {
  const wanted = keySet(keys);
  return agents
    .filter((agent) => wanted.has(agent.itemKey.toLowerCase()))
    .sort((a, b) => Number(b.requiresAttention) - Number(a.requiresAttention) || (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
}

// Work in Waiting with an active session first: one that needs me, then one that's working. A finished session I've seen
// doesn't lift it. Otherwise the order stays as it was [WAI-01].
export function liftActive(items: Item[], agents: AgentSummary[]): Item[] {
  const rank = (item: Item) => {
    const agent = itemSessions(agents, item)[0];
    if (agent?.requiresAttention) return 0;
    return agent && isWorking(agent) ? 1 : 2;
  };
  return items
    .map((item) => ({ item, rank: rank(item) }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

// Sessions none of the item's actions would have started: no kind saved, or the action's gone, like Fix CI once checks pass.
// They lead the sheet; the rest sit in their action's line [SES-03].
export function looseSessions(sessions: AgentSummary[], kinds: SessionKind[]): AgentSummary[] {
  return sessions.filter((agent) => !agent.kind || !kinds.includes(agent.kind));
}

export interface FeedStatus {
  fetchedAt: string | null;
  refreshing: boolean;
  error: string | null;
  // What's wrong with what it shows, a short sentence each: why the last refresh failed, what the one that filled the lists
  // went without. Without an error, it's partly updated.
  problems?: string[];
  // Those of the problems the lists shown lacked already, beside why the last refresh failed.
  lacked?: string[];
  // The last refresh failed only as a provider wants to be asked nothing for a while.
  waiting?: true;
  // While a host wants to be asked nothing for a while, every host by name, with until when (ISO) on those that do [GH-01].
  sites?: { name: string; until?: string }[];
  // Nothing that could need me, and no Merge, is in doubt by them.
  settled?: true;
  // Of several hosts, whether each has answered or failed at least once, whatever is under way since: until then the lists
  // lack a host that's still on its first answer [ATT-25].
  answered?: boolean;
  // When the server next refreshes it by itself, on its schedule or an extra refresh: the screen reads the view again
  // shortly after [FRESH-01, FRESH-04].
  nextAt?: string;
}

// The tabs whose items can be dismissed [ATT-08].
export type DismissTab = "doing" | "waiting";

// The changes a source may support, each with its Undo, in words for when it doesn't (server/source.ts).
export const SOURCE_ACTIONS = {
  updateBranch: "update a branch",
  merge: "merge",
  close: "close a change",
  reopen: "reopen a change",
  claim: "claim or unclaim an issue",
  closeIssue: "close or reopen an issue",
  setReady: "mark a change ready for review",
  setAutoMerge: "turn auto-merge on or off",
  react: "react to a comment",
  requestReviewers: "ask for a review",
  rerunFailed: "rerun failed jobs",
};
export type SourceAction = keyof typeof SOURCE_ACTIONS;
export const EVERY_ACTION = Object.keys(SOURCE_ACTIONS) as SourceAction[];

// What a card's actions need of its source. The rest need nothing: sessions, opening, and notes of my own.
export const ACTION_NEEDS: Partial<Record<ActionId, SourceAction>> = {
  acknowledge: "react",
  rerun: "rerunFailed",
  update: "updateBranch",
  ready: "setReady",
  request_review: "requestReviewers",
  automerge: "setAutoMerge",
  merge: "merge",
  close: "close",
};

export type Hosts = Record<string, { provider: ProviderId; supports: readonly SourceAction[] }>;

// Whether something can be done where a repository is, as its host's source says. Before a view says, or from a server too
// old to list hosts, everything on github.com, which was all there was.
export function can(viewer: Pick<AttentionView, "hosts"> | null | undefined, repo: string, action: SourceAction): boolean {
  const host = repoPlace(repo).host.toLowerCase();
  return viewer?.hosts?.[host]?.supports.includes(action) ?? host === GITHUB_HOST;
}

// A host beside GitHub whose work shows since it was listed, and the CLI it shows through.
export interface NewHost {
  host: string;
  cli: string;
}

// What the client renders: dismissed items removed, grouped per tab.
export interface AttentionView {
  feeds: Record<FeedId, FeedStatus>;
  // GitHub's of `logins`, for an app from before that had every host's. A server from before has it alone, which
  // `loginAt` reads where `logins` hasn't GitHub's.
  login: string | null;
  // My account by host; one missing is unknown. A server from before had GitHub's in `login` alone.
  logins?: Record<string, string>;
  // What's said of a host's items without its source, by the hosts listed.
  hosts?: Hosts;
  // A host to say once that its work shows now too, until Got it.
  newHost?: NewHost;
  // Items in Doing that need me; the sidebar shows it, adding Wrap up's rows client-side [ATT-09, ATT-22].
  count: number;
  doing: Section[];
  waiting: WaitingGroup[];
  dismissedRequests?: FollowUp[];
  history: Item[];
  // Every item key on Doing, Waiting or Next up before dismissals, so Wrap up knows what still isn't done [ATT-22].
  activeKeys?: string[];
  // My PRs I closed without merging, and merged ones History may not have yet, for Wrap up only [ATT-22, FRESH-03].
  ownClosed?: Item[];
  // Key -> the keys of the stack or issue group it was last seen open in, lower case [ATT-22, ATT-04].
  groups?: Record<string, string[]>;
  // Open issues whose PRs of mine have all merged, not kept open since: Wrap up asks "Close #12?" [ATT-24].
  closeAsks?: CloseAsk[];
  assigned: NextUpIssue[];
  unclaimed: NextUpIssue[];
  unclaimedFrom: UnclaimedSource;
  // The projects Next up's issues are on [NXT-03, NXT-12].
  projects: ProjectInfo[];
  // How many of each tab's items are dismissed, for its "show them again" [ATT-08].
  dismissed: Record<DismissTab, number>;
  // Scopes ticked in Next up's filter; none means all [NXT-03].
  scopes: string[];
  // Sources ticked in Next up's filter; none means all [NXT-09].
  sources: string[];
  // Project statuses ticked in Next up's filter, as projectFilterId makes them; none means all [NXT-03].
  projectFilter: string[];
  // Unclaimed grouped by repository rather than one list by priority [NXT-14].
  unclaimedByRepo: boolean;
  // Reviewed and Changed by others shown in each of History's weeks; none means finished only [HIS-07].
  historyFilter: HistoryFilter[];
  config: AttentionConfig;
  // Where the New issue sheet can file, and what it started with last time [ISS-01].
  newIssue: NewIssueInfo;
  // Changes I just made that GitHub's search hasn't caught up with; the app checks back sooner while there are any [FRESH-02].
  pending: number;
  // Fixture mode only: the app shows made-up sessions, since the preview daemon has no agents (shared/fixture-sessions.ts);
  // with `fixtureNoStarted`, the ones started on issues are as good as archived [SES-11]; with `fixtureFullWrapUp`, Wrap up
  // has every case, not just one row from each host.
  fixture?: boolean;
  fixtureNoStarted?: boolean;
  fixtureFullWrapUp?: boolean;
  // Wrap up rows whose sessions are archived but whose worktree stayed, until it's gone or dismissed [ATT-22].
  kept?: KeptRow[];
  // Every host is switched off, so there's nothing to show or fetch [SRC-07].
  everyHostOff?: boolean;
  // The server's count of its own changes when it answered: a view answered before a change has a lower one, so it can't
  // undo the change's own answer, however late it arrives [FRESH-04].
  revision: number;
}

// Who I am, and what can be done, where a repository is; GitHub's login alone from a server from before `logins` had it.
export type Viewer = Pick<AttentionView, "logins" | "hosts"> & Partial<Pick<AttentionView, "login">>;
export function loginAt({ login, logins }: Viewer, repo: string): string | null {
  const { host } = repoPlace(repo);
  return logins?.[host] ?? (host === GITHUB_HOST ? login : null) ?? null;
}

// The view to keep when one arrives: never one the server answered before the one held [FRESH-04].
export function newerView(held: AttentionView | undefined, incoming: AttentionView): AttentionView {
  return held && incoming.revision < held.revision ? held : incoming;
}

// What a tick in Next up's project filter stands for: one status of one project, a project's issues without a status, or
// issues on no project [NXT-03].
export function projectFilterId(project: { id: string } | null, status?: string | null): string {
  if (!project) return "noproject";
  return status ? `status:${project.id}:${status}` : `nostatus:${project.id}`;
}

// The ticks an issue answers to: one per project it's on, or "noproject". None when its projects are unknown, so a project
// filter hides it rather than call it on no project.
export function projectFilterIds(issue: Pick<NextUpIssue, "projects">): string[] {
  if (!issue.projects) return [];
  return issue.projects.length ? issue.projects.map((project) => projectFilterId(project, project.status)) : [projectFilterId(null)];
}
