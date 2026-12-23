import type { IssueProject } from "../../shared/attention";
import { GITHUB_HOST } from "../../shared/identity";
import { sameName } from "../../shared/names";
import type {
  Actor,
  AssignmentEvent,
  AssignmentSubject,
  ClosedIssue,
  Comment,
  Details,
  EndedPullRequest,
  HistoryResult,
  IssueNode,
  LiveResult,
  MentionNode,
  PickableNode,
  ProjectItemNode,
  PullRequestNode,
  ReferencedIssue as GitHubIssue,
  ReopenSubject,
  RequestedReviewer,
  ReviewThread,
} from "./types";
import { asksQuestion, plainText, taggedIn } from "../markdown";
import type { Change, Conversation, EndedChange, EndedIssue, Hands, HistoryData, Issue, ItemRef, LiveData, Message, Person, ReferencedIssue, Reopening, Review, Thread } from "../model";
import { prKey } from "./queries";
import { closingRefs, describedNames, refKey } from "../references";

// GitHub's payloads as Attention Span's models. Where GitHub says nothing, this says what that means on GitHub: an unknown
// merge state or mergeability lets it merge, a missing behind count is 0 (null is one that couldn't be read), and what's
// behind is updated before it merges. It's never still checking: that's the unknown merge state. Pure, like the classifier it feeds.

type Node = { number: number; title: string; url: string; repository: { nameWithOwner: string } };

// Search returns empty objects for result types a fragment doesn't cover.
const compact = <T>(nodes: (T | null | undefined)[]) => nodes.filter((node): node is T => !!node && Object.keys(node).length > 0);

// Those of a connection that decides nothing, which an error may have taken.
const extras = <T>(connection: { nodes: T[] } | null | undefined) => compact(connection?.nodes ?? []);

const ref = (node: Node): ItemRef => ({ key: prKey(node), repo: node.repository.nameWithOwner, number: node.number, title: node.title ?? "", url: node.url });

const KINDS: Record<string, Person["kind"]> = { Bot: "bot", Team: "team" };
const kindOf = (typename: string | undefined): Person["kind"] => (typename ? (KINDS[typename] ?? "person") : undefined);

const person = (actor: Actor | null | undefined): Person | null => (actor ? { host: GITHUB_HOST, login: actor.login, kind: kindOf(actor.__typename), avatarUrl: actor.avatarUrl } : null);

const people = ({ nodes }: { nodes: Actor[] }): Person[] => nodes.map((node) => person(node)!);

// A requested person, or a team by its "org/slug".
function requested(reviewer: RequestedReviewer | null | undefined): Person | null {
  const login = reviewer?.login ?? reviewer?.combinedSlug;
  return login ? person({ __typename: reviewer!.__typename, login, avatarUrl: reviewer!.avatarUrl }) : null;
}

// Where a comment tags `me`, or -1. Quoted replies don't count, and a team mention (@org/team) never matches a login [MEN-04].
function mentionIndex(body: string, me: string): number {
  const text = body.replace(/^\s*>.*$/gm, "");
  const match = new RegExp(`(^|[^\\w/@-])@${me.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`, "i").exec(text);
  return match ? match.index + match[1].length : -1;
}

function mentionOf(body: string, me: string): Message["mention"] {
  if (mentionIndex(body, me) < 0) return null;
  // The quote is cut around the mention, so it's plain text.
  const text = plainText(body);
  return { text, at: Math.max(0, mentionIndex(text, me)) };
}

// A tag gives just a name, so a person's picture is GitHub's for that name [WAI-02].
function tagsOf(html: string, threadUrl: string): Person[] {
  return taggedIn(html).map(({ login, team }) => ({
    host: GITHUB_HOST,
    login,
    kind: team ? "team" : "person",
    avatarUrl: team ? undefined : `${new URL(threadUrl).origin}/${login}.png?size=64`,
  }));
}

// A comment of the thread at `threadUrl`.
function message(comment: Comment, me: string, threadUrl: string): Message {
  return {
    id: comment.id,
    author: person(comment.author),
    body: comment.body,
    createdAt: comment.createdAt,
    url: comment.url,
    reacted: comment.reactionGroups?.some((group) => group?.viewerHasReacted),
    asks: comment.bodyHTML === undefined ? undefined : asksQuestion(comment.bodyHTML),
    tags: comment.bodyHTML === undefined ? undefined : tagsOf(comment.bodyHTML, threadUrl),
    mention: comment.body === undefined ? undefined : mentionOf(comment.body, me),
  };
}

// A thread whose opener wasn't asked for apart is taken as opened by the first of its comments.
const thread = (node: ReviewThread, me: string, url: string): Thread => ({
  resolved: node.isResolved,
  openedBy: person((extras(node.opener)[0] ?? node.comments.nodes[0])?.author),
  messages: node.comments.nodes.map((comment) => message(comment, me, url)),
});

const REVIEW_STATES: Record<string, Review["state"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed", PENDING: "pending" };

const review = (node: { author: Actor | null; state?: string; submittedAt: string | null; commit?: { oid: string } | null }): Review => ({
  by: person(node.author),
  state: node.state ? REVIEW_STATES[node.state] : undefined,
  at: node.submittedAt,
  commit: node.commit?.oid || undefined,
});

// No rollup is no checks.
function checksOf(state: string | undefined): Change["checks"] {
  if (!state) return "none";
  if (state === "FAILURE" || state === "ERROR") return "failing";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "passing";
}

// The issues a description closes, by GitHub's keywords.
const closing = (body: string | undefined, repo: string) => closingRefs(body, repo).map(refKey);

function change(pr: PullRequestNode, details: Details, me: string): Change {
  const commit = pr.commits?.nodes[0]?.commit;
  const { repository } = pr;
  const mergeState = details.mergeState[prKey(pr)] ?? pr.mergeStateStatus;
  return {
    ...ref(pr),
    id: pr.id,
    draft: pr.isDraft,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    author: person(pr.author),
    assignees: people(pr.assignees),
    head: pr.headRefName,
    headCommit: pr.headRefOid,
    base: pr.baseRefName,
    fromFork: !!pr.isCrossRepository,
    defaultBranch: repository.defaultBranchRef?.name,
    // Rebase isn't asked about: GitHub allows at least one, so it's what's left [PRS-04].
    mergeMethods: [...(repository.squashMergeAllowed !== false ? (["squash"] as const) : []), ...(repository.mergeCommitAllowed ? (["merge"] as const) : []), "rebase"],
    autoMergeAllowed: !!repository.autoMergeAllowed,
    autoMerge: !!pr.autoMergeRequest,
    lastCommitAt: commit?.committedDate,
    // GitHub doesn't say when it was pushed; the commit's date is taken for it.
    pushedAt: commit?.committedDate ?? pr.createdAt,
    checks: pr.unread && !commit?.statusCheckRollup ? undefined : checksOf(commit?.statusCheckRollup?.state),
    unread: pr.unread || details.behind[prKey(pr)] === null || details.checks[prKey(pr)] === null,
    requiredChecks: details.checks[prKey(pr)] ?? undefined,
    conflicts: pr.mergeable === "CONFLICTING",
    // Asked a few PRs at a time where we could; search's answer is BLOCKED for all once there are more than a few [PRS-13].
    mergeBlocked: mergeState === "BLOCKED",
    checking: false,
    behindBy: details.behind[prKey(pr)] === null ? undefined : (details.behind[prKey(pr)] ?? 0),
    // Behind its base, it merges unless a branch rule wants it up to date first [PRS-04].
    mergesBehind: mergeState !== "BEHIND",
    decision: pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes_requested" : pr.unread && !pr.reviewDecision ? undefined : "undecided",
    // GitHub has a review decision only where a branch rule requires a review: none where nothing does [PRS-12].
    reviewRequired: pr.unread && !pr.reviewDecision ? undefined : !!pr.reviewDecision,
    requested: pr.reviewRequests.nodes.map((request) => {
      const who = requested(request.requestedReviewer);
      if (!who) return null;
      // Only time requests still outstanding, using the most recent request for that account [WAI-05].
      const event = pr.reviewEvents?.nodes?.findLast((e) => e?.requestedReviewer && sameName(e.requestedReviewer.login ?? e.requestedReviewer.combinedSlug ?? "", who.login));
      return event ? { ...who, requestedAt: event.createdAt } : who;
    }),
    reviews: pr.latestReviews.nodes.map(review),
    threads: pr.reviewThreads.nodes.map((node) => thread(node, me, pr.url)),
    comments: pr.comments.nodes.map((comment) => message(comment, me, pr.url)),
    linkedIssues: pr.closingIssuesReferences.nodes.map(ref),
    closing: closing(pr.body, repository.nameWithOwner),
    describes: describedNames(pr.body),
  };
}

function mention(node: MentionNode, me: string): Conversation {
  const { id, author, body, createdAt, url, reactionGroups } = node;
  return {
    ...ref(node),
    kind: node.__typename === "PullRequest" ? "pr" : "issue",
    opening: message({ id, author, body, createdAt, url, reactionGroups }, me, url),
    comments: node.comments.nodes.map((comment) => message(comment, me, url)),
    threads: (node.reviewThreads?.nodes ?? []).map((item) => thread(item, me, url)),
    reviews: (node.reviews?.nodes ?? []).map(review),
  };
}

function conversation(node: IssueNode, me: string): Conversation {
  const { author, bodyHTML, createdAt, url, comments } = node;
  return {
    ...ref(node),
    kind: node.__typename === "PullRequest" ? "pr" : "issue",
    opening: message({ author, bodyHTML, createdAt }, me, url),
    comments: comments.nodes.map((comment) => message(comment, me, url)),
    // Without a count, what was fetched counts as all of them.
    complete: comments.totalCount === undefined || comments.totalCount <= comments.nodes.length,
    threads: [],
    reviews: [],
  };
}

// ---- Next up ----

function issue(node: PickableNode, details: Details): Issue {
  // What the issue's own org set a field up with. Two orgs may both have a Priority field, ordered and colored differently
  // [NXT-02, NXT-10].
  const org = node.repository.nameWithOwner.split("/")[0].toLowerCase();
  const ofOrg = <T>(byOrg: Record<string, Record<string, T>> | undefined, field: string) => Object.entries(byOrg?.[org] ?? {}).find(([name]) => sameName(name, field))?.[1];
  return {
    ...ref(node),
    id: node.id,
    createdAt: node.createdAt,
    type: node.issueType?.name,
    labels: extras(node.labels).map((label) => label.name),
    fields: extras(node.issueFieldValues).flatMap(({ name: value, field }) => {
      if (!field) return [];
      const colors = ofOrg(details.fieldColors, field.name);
      // Gray is what GitHub gives an option nobody colored.
      const colored = colors && Object.values(colors).some((color) => color !== "GRAY");
      return [{ name: field.name, value, options: ofOrg(details.fieldOptions, field.name), colors: colored ? colors : undefined }];
    }),
    defaultBranch: node.repository.defaultBranchRef?.name,
    sources: node.sources ?? [],
    openChanges: extras(node.closedByPullRequestsReferences)
      .filter((pr) => pr.state === "OPEN")
      .map((pr) => ({ number: pr.number, url: pr.url, author: person(pr.author) })),
    boards: boards(node),
  };
}

// The items of an issue on open projects; a closed project's board is done with [NXT-12].
function openItems(node: PickableNode): { project: NonNullable<ProjectItemNode["project"]>; status: ProjectItemNode["status"] }[] {
  return (node.projectItems?.nodes ?? []).flatMap((item) => (item?.project && !item.project.closed ? [{ project: item.project, status: item.status }] : []));
}

// The open boards an issue is on, with its Status on each [NXT-12]. Undefined when projects weren't read, or when GitHub cut
// the list short with none open in what came: then which boards it's on is unknown, rather than none.
function boards(node: PickableNode): IssueProject[] | undefined {
  if (!node.projectItems) return undefined;
  const open = openItems(node);
  if (open.length === 0 && node.projectItems.pageInfo?.hasNextPage) return undefined;
  return open.map(({ project, status }) => ({ id: project.id, title: project.title, ...(status?.name ? { status: status.name, color: status.color } : {}) }));
}

// The ids of the open boards Next up's issues are on, for projectStatusesQuery [NXT-03].
export function issueBoardIds(nodes: (PickableNode | null)[]): string[] {
  return [...new Set(nodes.flatMap((node) => (node ? openItems(node).map(({ project }) => project.id) : [])))];
}

// ---- Changed by others ----

// Who closed it is its last close event's actor.
const ended = (pr: EndedPullRequest): EndedChange => ({
  ...ref(pr),
  id: pr.id,
  head: pr.headRefName || undefined,
  merged: pr.merged,
  mergedAt: pr.mergedAt,
  closedAt: pr.closedAt,
  by: person(pr.merged ? pr.mergedBy : pr.timelineItems.nodes.at(-1)?.actor),
  assignees: people(pr.assignees),
});

const REASONS: Record<string, EndedIssue["reason"]> = { COMPLETED: "completed", NOT_PLANNED: "not_planned" };
const endedIssue = (node: ClosedIssue): EndedIssue => ({
  ...ref(node),
  id: node.id,
  closedAt: node.closedAt,
  by: person(node.timelineItems.nodes.at(-1)?.actor),
  reason: REASONS[node.stateReason ?? ""],
});

const STATES = { OPEN: "open", CLOSED: "closed", MERGED: "merged" } as const;
const isAssignment = (node: AssignmentEvent | Record<string, never>): node is AssignmentEvent => "__typename" in node && "createdAt" in node;

export const hands = (subject: AssignmentSubject): Hands => ({
  ...ref(subject),
  id: subject.id,
  kind: subject.__typename === "PullRequest" ? "pr" : "issue",
  state: STATES[subject.state],
  assignees: people(subject.assignees),
  events: compact(subject.timelineItems.nodes)
    .filter(isAssignment)
    .map(({ __typename, createdAt, actor, assignee }) => ({
      kind: __typename === "AssignedEvent" ? "assigned" : "unassigned",
      at: createdAt,
      by: person(actor),
      who: assignee?.login ? person({ login: assignee.login }) : null,
    })),
});

export function reopening({ id, title, state, timelineItems }: ReopenSubject): Reopening {
  const event = timelineItems?.nodes.at(-1);
  return { id, title, state: STATES[state], reopened: event ? { by: person(event.actor), at: event.createdAt } : null };
}

// ---- One refresh ----

export function liveData(data: LiveResult, details: Details): LiveData {
  const me = data.viewer.login;
  const changes = (nodes: PullRequestNode[]) => compact(nodes).map((pr) => change(pr, details, me));
  // My request goes once I review, so one beside a review of mine asks again; GitHub doesn't say since when [REV-02].
  const again = (pr: Change): Change => (pr.reviews.some(({ by }) => sameName(by?.login, me)) ? { ...pr, askedAgain: {} } : pr);
  const issues = (nodes: PickableNode[]) => compact(nodes).map((node) => issue(node, details));
  return {
    viewer: person(data.viewer)!,
    mine: changes(data.mine.nodes),
    reviews: changes(data.reviews.nodes).map(again),
    mentions: compact(data.mentions.nodes).map((node) => mention(node, me)),
    // Several searches can find one thread; the last one's answer counts.
    involved: [data.involved, data.asked, data.opened].flatMap(({ nodes }) => compact(nodes).map((node) => conversation(node, me))),
    assigned: issues(data.assigned.nodes),
    unclaimed: issues(data.unclaimed.nodes),
    ended: compact(data.ended.nodes).map(ended),
    endedIssues: compact(data.closedIssues.nodes).map(endedIssue),
    issues: Object.fromEntries(Object.entries(details.issues).map(([key, node]) => [key, ref(node)])),
    boardStatuses: details.projectStatuses ?? {},
  };
}

export function historyData(data: HistoryResult): HistoryData {
  const labels = (node: { labels?: { nodes: { name: string }[] } }) => extras(node.labels).map((label) => label.name);
  return {
    viewer: person(data.viewer) ?? undefined,
    merged: compact(data.merged.nodes).map((pr) => ({
      ...ref(pr),
      head: pr.headRefName || undefined,
      mergedAt: pr.mergedAt,
      mergedBy: person(pr.mergedBy),
      labels: labels(pr),
      linked: pr.closingIssuesReferences.nodes.map(prKey),
      closing: closing(pr.body, pr.repository.nameWithOwner),
    })),
    reviewed: compact(data.reviewed.nodes).map((pr) => ({ ...ref(pr), author: person(pr.author), mergedAt: pr.mergedAt, mergedBy: person(pr.mergedBy), labels: labels(pr) })),
    closed: compact(data.closed.nodes).map((node) => ({
      ...ref(node),
      closedAt: node.closedAt,
      notPlanned: node.stateReason === "NOT_PLANNED",
      closedBy: person(node.timelineItems?.nodes.at(-1)?.actor),
      type: node.issueType?.name,
      labels: labels(node),
    })),
    referenced: referencedIssues(data.referenced ?? {}),
  };
}

// The issues my merged PRs refer to, by key.
export function referencedIssues(found: Record<string, GitHubIssue>): Record<string, ReferencedIssue> {
  return Object.fromEntries(
    Object.entries(found).map(([key, node]) => [key, { ...ref(node), open: node.state === "OPEN", openChange: (node.closedByPullRequestsReferences?.nodes ?? []).some((pr) => pr.state === "OPEN") }]),
  );
}
