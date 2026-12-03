// Made-up domain objects for tests: the shapes the server hands the screen, with defaults that don't matter to a test.
// What GitHub has, for tests of GitHub's own, is made in server/github/fake.ts.
import type { ActionId, AgentSummary, FeedStatus, Item, NextUpIssue, Viewer } from "./attention";
import type { OthersChange } from "./changes";
import { AttentionConfig } from "./config";
import { parseKey } from "./identity";
import { sheetPlan } from "./item-view";
import { ITEM_LABEL, KIND_LABEL, LABEL, type SessionWorkspaceEntry } from "./item-sessions";
import type { PaseoAgentEntry } from "./linked-sessions";
import type { Change, ClosedIssue, Conversation, EndedChange, HistoryData, Issue, LiveData, MergedChange, Message, Person } from "../server/model";

// Times relative to a test's fixed `now`.
export function clock(now: Date) {
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  return { now, hoursAgo, daysAgo: (days: number) => hoursAgo(days * 24) };
}

// An item keyed like GitHub's "owner/repo#number"; a bare key like "a" is a PR #1 in o/r.
export function item(key: string, section: Item["section"], fields: Partial<Item> = {}): Item {
  const { repo, number } = parseKey(key) ?? { repo: "o/r", number: 1 };
  const url = `https://github.com/${repo}/pull/${number}`;
  return {
    key,
    section,
    kind: "pr",
    draft: false,
    repo,
    number,
    title: key,
    url,
    chips: [],
    actions: [],
    children: [],
    target: { kind: "pr", repo, number, title: key, url },
    othersActivityAt: "2026-10-01T00:00:00Z",
    ...fields,
  };
}

// A Next up issue keyed "owner/repo#number", found by no source of its own, on no known project, unless `fields` says otherwise.
export function issue(key: string, fields: Partial<NextUpIssue> = {}): NextUpIssue {
  const { repo, number } = parseKey(key)!;
  return { key, repo, number, title: key, url: `https://github.com/${repo}/issues/${number}`, createdAt: "2026-10-01T00:00:00Z", sources: [], openPrs: [], ...fields };
}

// A Paseo session on an item, idle and seen, unless `fields` says otherwise.
export function agent(id: string, itemKey: string, fields: Partial<AgentSummary> = {}): AgentSummary {
  return { id, itemKey, status: "idle", requiresAttention: false, title: null, workspaceId: null, lastActivityAt: null, ...fields };
}

// An agent as Paseo lists it: idle, unlabelled, in no workspace, unless `fields` says otherwise.
export function paseoAgent(id: string, fields: Partial<PaseoAgentEntry> = {}): PaseoAgentEntry {
  return { id, status: "idle", labels: {}, title: null, workspaceId: null, updatedAt: null, ...fields };
}

// An agent Attention Span started on `itemKey` for `kind`, as Paseo lists it.
export function startedAgent(id: string, itemKey: string, kind = "fix", fields: Partial<PaseoAgentEntry> = {}): PaseoAgentEntry {
  return paseoAgent(id, { ...fields, labels: { [LABEL]: "1", [ITEM_LABEL]: itemKey, [KIND_LABEL]: kind, ...fields.labels } });
}

// A clean worktree of acme/shop on `branch`, as Paseo lists it, unless `fields` says otherwise.
export function paseoWorkspace(id: string, branch: string, fields: Partial<SessionWorkspaceEntry> = {}): SessionWorkspaceEntry {
  return { id, workspaceKind: "worktree", name: id, gitRuntime: { currentBranch: branch, remoteUrl: "git@github.com:acme/shop.git", isDirty: false, aheadOfOrigin: 0 }, ...fields };
}

// Something someone else did to my work [HIS-07].
export function change(kind: OthersChange["kind"], key: string, fields: Partial<OthersChange> = {}): OthersChange {
  return { id: `${kind}:${key}`, kind, subjectId: key, subject: "pr", key, repo: "acme/shop", number: 9, title: key, url: "u", actor: "dave", to: "carol", at: "2026-11-13T10:00:00Z", ...fields };
}

// A feed that refreshed fine, unless `fields` says otherwise.
export function feed(fields: Partial<FeedStatus> = {}): FeedStatus {
  return { fetchedAt: "2026-11-09T10:00:00Z", refreshing: false, error: null, ...fields };
}

// ---- The classifier's models, as an adapter makes them ----

// Someone on github.com, unless `host` says otherwise.
export function personAt(login: string, host = "github.com"): Person {
  return { host, login, kind: "person" };
}

// A change of `author`'s that's approved, passing and current, unless `fields` says otherwise.
export function changeModel(key: string, author: Person, fields: Partial<Change> = {}): Change {
  const { repo, number, title, url } = item(key, "ready");
  return {
    key,
    repo,
    number,
    title,
    url,
    author,
    id: key,
    draft: false,
    createdAt: "2026-10-27T00:00:00Z",
    updatedAt: "2026-10-27T00:00:00Z",
    assignees: [],
    head: `branch-${number}`,
    headCommit: "oid",
    base: "main",
    fromFork: false,
    mergeMethods: ["squash"],
    autoMergeAllowed: false,
    autoMerge: false,
    checks: "passing",
    conflicts: false,
    mergeBlocked: false,
    checking: false,
    behindBy: 0,
    decision: "approved",
    requested: [],
    reviews: [],
    threads: [],
    comments: [],
    linkedIssues: [],
    closing: [],
    ...fields,
  };
}

// An issue's conversation, opened by `author`, all of it fetched unless `fields` says otherwise.
export function conversationModel(key: string, author: Person, comments: Message[], fields: Partial<Conversation> = {}): Conversation {
  const { repo, number, title, url } = item(key, "reply");
  return { key, repo, number, title, url, kind: "issue", opening: { author, createdAt: "2026-10-20T00:00:00Z" }, comments, complete: true, threads: [], reviews: [], ...fields };
}

// An issue to pick up, with nothing known of it unless `fields` says otherwise.
export function issueModel(key: string, fields: Partial<Issue> = {}): Issue {
  const { repo, number, title, url } = item(key, "reply");
  return { key, repo, number, title, url, createdAt: "2026-10-20T00:00:00Z", labels: [], fields: [], sources: [], openChanges: [], ...fields };
}

// A change of mine merged by `by`, unless `fields` says otherwise.
export function endedModel(key: string, by: Person | null | undefined, fields: Partial<EndedChange> = {}): EndedChange {
  const { repo, number, title, url } = item(key, "done");
  return { key, repo, number, title, url, id: key, by, merged: true, mergedAt: "2026-11-13T10:00:00Z", closedAt: "2026-11-13T10:00:00Z", assignees: [], ...fields };
}

// A refresh that found nothing but what `fields` says.
export function liveModel(viewer: Person, fields: Partial<LiveData> = {}): LiveData {
  return { viewer, mine: [], reviews: [], mentions: [], involved: [], assigned: [], unclaimed: [], ended: [], endedIssues: [], issues: {}, boardStatuses: {}, ...fields };
}

// What buildView needs besides the lists.
export function viewMeta(fields: { config?: AttentionConfig; feed?: FeedStatus } = {}) {
  const status = fields.feed ?? feed();
  return {
    feeds: { live: status, history: status },
    scopes: [],
    sources: [],
    projectFilter: [],
    unclaimedByRepo: false,
    historyFilter: [],
    config: fields.config ?? AttentionConfig.parse({}),
    pending: 0,
    newIssue: { repos: [] as string[], repo: null, profileId: null },
    revision: 1,
  };
}

// ---- Messages and History, as an adapter makes them ----

// A comment by `author`, in its own words: it asks where it has a question mark and mentions me where it says @me; it tags
// nobody and I haven't reacted, unless `fields` says otherwise.
export function messageModel(author: Person | null, body: string, createdAt: string, fields: Partial<Message> = {}): Message {
  const at = body.indexOf("@me");
  return { author, body, createdAt, reacted: false, asks: body.includes("?"), tags: [], mention: at >= 0 ? { text: body, at } : null, ...fields };
}

// A change of mine merged at `mergedAt` by nobody known, closing nothing, unless `fields` says otherwise.
export function mergedChangeModel(key: string, mergedAt: string, fields: Partial<MergedChange> = {}): MergedChange {
  const { repo, number, title, url } = item(key, "done");
  return { key, repo, number, title, url, mergedAt, mergedBy: null, labels: [], linked: [], closing: [], ...fields };
}

// An issue of mine closed as completed at `closedAt`, by nobody known, unless `fields` says otherwise.
export function closedIssueModel(key: string, closedAt: string, fields: Partial<ClosedIssue> = {}): ClosedIssue {
  const { repo, number, title, url } = item(key, "done");
  return { key, repo, number, title, url, closedAt, notPlanned: false, closedBy: null, labels: [], ...fields };
}

// A History fetch for `viewer` that found nothing but what `fields` says.
export function historyModel(viewer: Person, fields: Partial<HistoryData> = {}): HistoryData {
  return { viewer, merged: [], reviewed: [], closed: [], referenced: {}, ...fields };
}

// What an item's sheet says under an action's line, where it offers one.
export function sheetDetail(item: Item, action: ActionId, viewer: Viewer | null = null): string | undefined {
  const step = sheetPlan(item, [], viewer).find((step) => (step.kind === "ask" || step.kind === "action") && step.action === action);
  return step && "detail" in step ? step.detail : undefined;
}

// What an item's sheet offers to do, in its words, in its order.
export function sheetActions(item: Item, viewer: Viewer | null = null): string[] {
  return sheetPlan(item, [], viewer).flatMap((step) => (step.kind === "ask" || step.kind === "action" || step.kind === "rerun" ? [step.label] : []));
}
