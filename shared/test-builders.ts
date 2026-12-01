// Made-up domain objects for tests: the shapes the server hands the screen, with defaults that don't matter to a test.
// GitHub's own shapes, as searches return them, are built by `builders` in server/fixture.ts.
import type { AgentSummary, FeedStatus, Item, NextUpIssue } from "./attention";
import type { OthersChange } from "./changes";
import { AttentionConfig } from "./config";
import { parseKey, type ProviderId } from "./identity";
import { ITEM_LABEL, KIND_LABEL, LABEL, type SessionWorkspaceEntry } from "./item-sessions";
import type { PaseoAgentEntry } from "./linked-sessions";
import type { Chosen, ConfigStatus } from "./setup";
import type { Change, Conversation, EndedChange, Issue, LiveData, Message, Person } from "../server/model";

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

// What's chosen of each provider: nothing, unless `fields` says otherwise.
export function chosenOf(fields: Partial<Record<ProviderId, Partial<Chosen>>> = {}): Pick<ConfigStatus, "chosen"> {
  const of = (provider: ProviderId): Chosen => ({ orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: [] }, fields: {}, ...fields[provider] });
  return { chosen: { github: of("github"), gitlab: of("gitlab") } };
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
