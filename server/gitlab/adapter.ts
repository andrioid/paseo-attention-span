import type { SourceAction } from "../../shared/attention";
import { itemKey, repoOf } from "../../shared/identity";
import { sameName } from "../../shared/names";
import { asksQuestion, gitLabTags, plainText } from "../markdown";
import type { Change, ClosedIssue, Conversation, EndedChange, EndedIssue, Hands, Issue, ItemRef, MergedChange, Message, Person, ReferencedIssue, Review, ReviewedChange, Thread } from "../model";
import { describedNames, gitLabClosingRefs, refKey } from "../references";

// GitLab's payloads as Attention Span's models. Where GitLab says nothing, the fact is left out. Pure, like the classifier it feeds.

// Whose answer it is, and from where.
export interface Context {
  host: string;
  me: string;
  // Where its web pages are, for pictures it keeps itself.
  origin: string;
}

export type Nodes<T> = { nodes: (T | null)[] };
export interface User {
  username: string;
  avatarUrl?: string | null;
  bot?: boolean | null;
}
interface Brief {
  id: string;
  iid: string;
  title: string;
  webUrl: string;
}
interface Reactions {
  awardEmoji?: Nodes<{ user: { username: string } | null }> | null;
}
interface Note extends Reactions {
  id: string;
  url?: string | null;
  createdAt: string;
  system: boolean;
  body: string;
  bodyHtml?: string | null;
  author: User | null;
  discussion: { id: string; resolvable: boolean; resolved: boolean } | null;
}
interface Opening extends Brief {
  createdAt: string;
  updatedAt: string;
  state: string;
  description?: string | null;
  descriptionHtml?: string | null;
  author: User | null;
  notes: Nodes<Note> | null;
}
interface Reviewer extends User {
  mergeRequestInteraction: { reviewState?: string | null; approvedAt?: string | null; updatedAt?: string | null } | null;
}
export interface MergeRequestThread extends Opening, Reactions {
  __typename?: "MergeRequest";
  project: { fullPath: string } | null;
  reviewers: Nodes<Reviewer> | null;
  activity?: Nodes<Activity> | null;
}
// One of GitLab's own notes on what happened.
export interface Activity {
  body: string;
  createdAt: string;
  author: User | null;
  systemNoteMetadata: { action: string | null } | null;
}
export interface IssueThread extends Opening {
  __typename: "Issue";
  reference: string;
}
export interface MergeRequest extends MergeRequestThread {
  // May not have been read in full: no pipeline isn't no checks.
  unread?: true;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  diffHeadSha: string | null;
  sourceProjectId: number | null;
  targetProjectId: number;
  project: {
    fullPath: string;
    repository: { rootRef: string | null } | null;
    ciCdSettings?: { mergeTrainsEnabled: boolean | null } | null;
    squashReadOnly?: boolean;
    userPermissions?: { createPipeline: boolean } | null;
  } | null;
  assignees: Nodes<User> | null;
  commits: Nodes<{ committedDate: string | null }> | null;
  headPipeline: { status: string; path?: string | null } | null;
  conflicts: boolean;
  detailedMergeStatus: string | null;
  divergedFromTargetBranch: boolean | null;
  shouldBeRebased: boolean | null;
  rebaseInProgress: boolean;
  mergeError: string | null;
  autoMergeEnabled: boolean;
  availableAutoMergeStrategies?: string[] | null;
  // Null where the project has no merge trains.
  mergeTrainsCount?: number | null;
  // Whether merging squashes it, by its project's setting and its own.
  squashOnMerge?: boolean;
  approved: boolean | null;
  // How many approvals its rules require; a GitLab without a paid plan's code doesn't say.
  approvalsRequired?: number | null;
  approvedBy: Nodes<User> | null;
  userPermissions: { canMerge: boolean; updateMergeRequest?: boolean; pushToSourceBranch?: boolean } | null;
  workItemRelations?: Nodes<{ workItem: { iid: string; title: string; webUrl: string; state: string; project: { fullPath: string } | null } | null }> | null;
}
export interface EndedMergeRequest extends Brief {
  sourceBranch: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  project: { fullPath: string } | null;
  mergeUser: User | null;
  assignees: Nodes<User> | null;
}
export interface AssignedIssue extends Brief {
  createdAt: string;
  reference: string;
  // "ISSUE", "INCIDENT", "TASK" and others.
  type?: string | null;
  labels: Nodes<{ title: string }> | null;
}

export interface ClosedWorkItem extends Brief {
  closedAt: string | null;
  closedBy: User | null;
  movedToWorkItemUrl?: string | null;
  project: { fullPath: string } | null;
}
export interface Held extends Brief {
  state: string;
  project?: { fullPath: string } | null;
  // An issue's.
  reference?: string;
  assignees: Nodes<User> | null;
  notes: Nodes<Activity> | null;
}
export interface FinishedMergeRequest extends Brief {
  mergedAt: string | null;
  sourceBranch?: string | null;
  description?: string | null;
  project: { fullPath: string } | null;
  author: User | null;
  mergeUser: User | null;
  labels: Nodes<{ title: string }> | null;
  // Where GitLab doesn't take which reviews to list.
  reviewers?: Nodes<Pick<Reviewer, "username" | "mergeRequestInteraction">> | null;
  workItemRelations?: Nodes<{ workItem: { iid: string; project: { fullPath: string } | null } | null }> | null;
}
export interface DoneIssue extends Brief {
  closedAt: string | null;
  moved: boolean | null;
  reference: string;
  type?: string | null;
  labels: Nodes<{ title: string }> | null;
}
export type Linked = Omit<Brief, "id"> & { state: string; author?: User | null };
export interface ProjectIssues {
  fullPath: string;
  workItems: Nodes<Linked & { widgets: { closingMergeRequests?: Nodes<{ mergeRequest: Linked | null }> | null }[] | null }> | null;
}

// GitLab answers null for what I can't see.
export const listed = <T>(of: Nodes<T> | null | undefined): T[] => (of?.nodes ?? []).filter((node) => node !== null) as T[];

export function person(user: User | null | undefined, { host, origin }: Context): Person | null {
  if (!user) return null;
  // Its own pictures are paths on it.
  const avatarUrl = user.avatarUrl ? new URL(user.avatarUrl, origin).href : undefined;
  return { host, login: user.username, kind: user.bot === undefined || user.bot === null ? undefined : user.bot ? "bot" : "person", avatarUrl };
}
const people = (of: Nodes<User> | null, at: Context) => listed(of).map((user) => person(user, at)!);

// Merge requests (!) and issues (#) are numbered apart, in each project.
function ref({ iid, title, webUrl }: Omit<Brief, "id">, path: string, sigil: "!" | "#", { host }: Context): ItemRef {
  const repo = repoOf({ host, path });
  return { key: itemKey(repo, Number(iid), sigil), repo, number: Number(iid), title, url: webUrl };
}
const pathOf = (reference: string) => reference.slice(0, reference.lastIndexOf("#"));

type Written = Reactions & { body?: string | null; html?: string | null; id?: string; url?: string | null; createdAt: string; author: User | null };
function message({ id, author, body, html, createdAt, url, awardEmoji }: Written, at: Context): Message {
  const tags = html === null || html === undefined ? undefined : gitLabTags(html);
  const text = plainText(body ?? "");
  return {
    // Only where a reaction shows, as 👍 elsewhere wouldn't clear it: not on an issue's description.
    id: awardEmoji ? id : undefined,
    author: person(author, at),
    body: body ?? "",
    createdAt,
    url: url ?? undefined,
    reacted: awardEmoji ? listed(awardEmoji).some(({ user }) => sameName(user?.username, at.me)) : undefined,
    asks: html === null || html === undefined ? undefined : asksQuestion(html),
    tags: tags?.map((login) => ({ host: at.host, login, kind: "person" })),
    mention: tags?.some((login) => sameName(login, at.me)) ? { text, at: Math.max(0, text.toLowerCase().indexOf(`@${at.me.toLowerCase()}`)) } : null,
  };
}

const opening = (node: Opening & Reactions, at: Context) => message({ ...node, body: node.description, html: node.descriptionHtml, url: node.webUrl }, at);

// The discussions its comments are in: a thread can be resolved, the rest is conversation. Its first comment fetched is taken
// for what opened it. GitLab's own notes on what happened aren't comments.
function discussions(node: Opening, at: Context): { threads: Thread[]; comments: Message[] } {
  const notes = listed(node.notes).filter(({ system }) => !system);
  const said = (note: Note) => message({ ...note, html: note.bodyHtml }, at);
  const threads = new Map<string, { resolved: boolean; notes: Note[] }>();
  for (const note of notes) {
    const { discussion } = note;
    if (!discussion?.resolvable) continue;
    threads.set(discussion.id, { resolved: discussion.resolved, notes: [...(threads.get(discussion.id)?.notes ?? []), note] });
  }
  return {
    threads: [...threads.values()].map((thread) => ({ resolved: thread.resolved, openedBy: person(thread.notes[0].author, at), messages: thread.notes.map(said) })),
    comments: notes.filter(({ discussion }) => !discussion?.resolvable).map(said),
  };
}

const REVIEWS: Record<string, Review["state"]> = { APPROVED: "approved", REQUESTED_CHANGES: "changes_requested", REVIEWED: "commented", UNAPPROVED: "dismissed" };
// Reviewers stay listed once they've reviewed; only these still owe one.
export const OWED = ["UNREVIEWED", "REVIEW_STARTED"];
// A review that says something, as History has it.
export const VERDICTS = ["APPROVED", "REQUESTED_CHANGES"];
export const owes = ({ mergeRequestInteraction: is }: Pick<Reviewer, "mergeRequestInteraction">) => OWED.includes(is?.reviewState ?? "");

// What I did, by the kind of GitLab's note on it.
export const DID: Record<string, Review["state"]> = { approved: "approved", requested_changes: "changes_requested", reviewed: "commented" };
const names = (body: string, login: string) => [...body.matchAll(/@([\w.-]*\w)/g)].some(([, named]) => sameName(named, login));

// My last review, where I owe one again, and since when [REV-02]: someone asked for mine after it, or a push took my approval
// back. Having started another myself isn't being asked. What a note says is in whichever language its author reads, so only
// its kind and the names in it are read: after a review, a change of reviewers that names me asks for mine.
function askedAgain(mr: MergeRequestThread, at: Context): { review: Review; since: string } | null {
  const mine = listed(mr.reviewers).find(({ username }) => sameName(username, at.me));
  if (!mine || !owes(mine)) return null;
  const notes = listed(mr.activity).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const action = (note: Activity) => note.systemNoteMetadata?.action ?? "";
  const isMe = ({ author }: Activity) => sameName(author?.username, at.me);
  const last = notes.findLast((note) => isMe(note) && action(note) in DID);
  const asked = last && notes.findLast((note) => !isMe(note) && note.createdAt > last.createdAt && ["reviewer", "approvals_reset"].includes(action(note)) && names(note.body, at.me));
  return asked ? { review: { by: person(mine, at), state: DID[action(last)], at: last.createdAt }, since: asked.createdAt } : null;
}

// When GitLab doesn't say, a review is as old as its author's last comment, or as new as the last thing that happened: changes
// asked for then stay mine, rather than count as answered by an earlier push [PRS-02].
function reviews(mr: MergeRequestThread & { approvedBy?: Nodes<User> | null }, at: Context): Review[] {
  const commented = (login: string) =>
    listed(mr.notes)
      .filter(({ system, author }) => !system && sameName(author?.username, login))
      .at(-1)?.createdAt;
  const found = listed(mr.reviewers).flatMap((reviewer): Review[] => {
    const { reviewState, approvedAt, updatedAt } = reviewer.mergeRequestInteraction ?? {};
    const state = REVIEWS[reviewState ?? ""];
    const since = (state === "approved" ? approvedAt : null) ?? updatedAt ?? commented(reviewer.username);
    return state ? [{ by: person(reviewer, at), state, at: since ?? (state === "changes_requested" ? mr.updatedAt : null) }] : [];
  });
  const again = askedAgain(mr, at);
  if (again) found.push(again.review);
  // Anyone may approve, asked or not.
  const others = listed(mr.approvedBy).filter(({ username }) => !listed(mr.reviewers).some((reviewer) => sameName(reviewer.username, username)));
  return [...found, ...others.map((user): Review => ({ by: person(user, at), state: "approved", at: null }))];
}

export function conversation(node: MergeRequestThread | IssueThread, at: Context): Conversation | null {
  const { threads, comments } = discussions(node, at);
  const common = { opening: opening(node, at), comments, threads };
  if ("reference" in node) return { ...ref(node, pathOf(node.reference), "#", at), kind: "issue", ...common, reviews: [] };
  return node.project && { ...ref(node, node.project.fullPath, "!", at), kind: "pr", ...common, reviews: reviews(node, at) };
}

// A pipeline skipped, or waiting for a job to be started by hand, checks nothing, and no pipeline is no checks.
const CHECKS: Record<string, Change["checks"]> = {
  SUCCESS: "passing",
  FAILED: "failing",
  CANCELED: "failing",
  SKIPPED: "none",
  MANUAL: "none",
  CREATED: "pending",
  WAITING_FOR_RESOURCE: "pending",
  PREPARING: "pending",
  WAITING_FOR_CALLBACK: "pending",
  PENDING: "pending",
  RUNNING: "pending",
  CANCELING: "pending",
  SCHEDULED: "pending",
};
// Said only once nothing but the pipeline is in the way, so of one that waits by hand it's that job.
const PIPELINE_BLOCKS = new Set(["CI_MUST_PASS", "CI_STILL_RUNNING"]);
const CHECKING = new Set(["UNCHECKED", "CHECKING", "PREPARING", "APPROVALS_SYNCING"]);

// A pipeline its project requires and that never ran, where GitLab says I may see one: no pipeline is also GitLab's answer about
// one that's hidden from me. Who may run pipelines may see them; those of a fork are the fork's to show.
const pipelineMissing = (mr: MergeRequest) =>
  !mr.headPipeline && !mr.unread && mr.detailedMergeStatus === "CI_MUST_PASS" && mr.project?.userPermissions?.createPipeline === true && mr.sourceProjectId === mr.targetProjectId;

const trains = (mr: MergeRequest) => typeof mr.mergeTrainsCount === "number" || !!mr.project?.ciCdSettings?.mergeTrainsEnabled;

// GitLab's own verdict, passed on: only its MERGEABLE merges, behind its target or not. NEED_REBASE is updated first. Any other
// value, one that's new too, blocks. Where a merge train is on, merging would join it, which isn't done yet.
function verdict(mr: MergeRequest): Pick<Change, "checking" | "mergeBlocked" | "conflicts" | "behindBy" | "mergesBehind"> {
  const status = mr.detailedMergeStatus ?? undefined;
  const checking = mr.rebaseInProgress || CHECKING.has(status ?? "");
  const rebase = status === "NEED_REBASE";
  const never = mr.userPermissions?.canMerge === false || trains(mr);
  return {
    checking,
    mergeBlocked: never ? true : checking || !status || !mr.userPermissions ? undefined : status !== "MERGEABLE" && !rebase,
    conflicts: mr.conflicts || status === "CONFLICT",
    behindBy: rebase || mr.divergedFromTargetBranch ? true : mr.divergedFromTargetBranch === false ? 0 : undefined,
    // Until it's merged GitLab names one thing in the way, so a rebase it needs may be behind another.
    mergesBehind: status === "MERGEABLE" || (!rebase && mr.shouldBeRebased === false),
  };
}

// What GitLab says I may not do to it, and merging where that would join a train.
function cannot(mr: MergeRequest): SourceAction[] {
  const may = mr.userPermissions;
  return [
    ...(may?.canMerge === false || trains(mr) ? (["merge", "setAutoMerge"] as const) : []),
    ...(may?.updateMergeRequest === false ? (["setReady", "requestReviewers", "close"] as const) : []),
    ...(may?.pushToSourceBranch === false ? (["updateBranch"] as const) : []),
  ];
}

// Changes asked for come first: an approval beside them doesn't take them back. Approved is what GitLab's GraphQL API says: where
// nobody has to approve, that's true on a public project and false on a private one on the free plan, where REST says true.
function decision(mr: MergeRequest): Change["decision"] {
  if (mr.detailedMergeStatus === "REQUESTED_CHANGES" || listed(mr.reviewers).some(({ mergeRequestInteraction: is }) => is?.reviewState === "REQUESTED_CHANGES")) return "changes_requested";
  // Where its rules require no approval and nobody gave one, approved only says nothing's missing [PRS-12].
  const vacuous = mr.approvalsRequired === 0 && listed(mr.approvedBy).length === 0;
  return mr.approved && !vacuous ? "approved" : mr.approved === false || vacuous ? "undecided" : undefined;
}

// Whether its approval rules require a review: NOT_APPROVED while they want one, else how many they require. Unknown where GitLab
// doesn't say [PRS-12].
function reviewRequired(mr: MergeRequest): boolean | undefined {
  if (mr.detailedMergeStatus === "NOT_APPROVED" || (mr.approvalsRequired ?? 0) > 0) return true;
  return mr.approvalsRequired === 0 ? false : undefined;
}

// The issues a description closes, by GitLab's keywords: GitLab links only what merges into the default branch.
const closing = (description: string | null | undefined, path: string, { host }: Context) => gitLabClosingRefs(description ?? undefined, repoOf({ host, path })).map(refKey);

// `pushedAt` is left out: GitLab's newest diff also comes of a change of target, with nothing pushed.
export function change(mr: MergeRequest, at: Context): Change | null {
  if (!mr.project) return null;
  const { threads, comments } = discussions(mr, at);
  const again = askedAgain(mr, at);
  const checks = mr.headPipeline ? CHECKS[mr.headPipeline.status] : mr.unread ? undefined : "none";
  return {
    ...ref(mr, mr.project.fullPath, "!", at),
    id: mr.id,
    draft: mr.draft,
    createdAt: mr.createdAt,
    updatedAt: mr.updatedAt,
    author: person(mr.author, at),
    assignees: people(mr.assignees, at),
    head: mr.sourceBranch,
    headCommit: mr.diffHeadSha ?? "",
    base: mr.targetBranch,
    // A source project that's gone, or that I can't see, isn't this one.
    fromFork: mr.sourceProjectId !== mr.targetProjectId,
    defaultBranch: mr.project.repository?.rootRef ?? undefined,
    // The project's, not chosen per merge.
    mergeMethods: [],
    merging: { squash: mr.squashOnMerge, fixed: mr.project.squashReadOnly },
    autoMergeAllowed: !!mr.availableAutoMergeStrategies?.includes("merge_when_checks_pass"),
    autoMerge: mr.autoMergeEnabled,
    lastCommitAt: listed(mr.commits)[0]?.committedDate ?? undefined,
    checks,
    nothingRan: checks === "none",
    ...(mr.unread ? { unread: true } : {}),
    ...(pipelineMissing(mr) ? { pipelineMissing: { url: `${mr.webUrl}/pipelines` } } : {}),
    ...(mr.headPipeline?.status === "MANUAL" && PIPELINE_BLOCKS.has(mr.detailedMergeStatus ?? "")
      ? { manualJob: { url: mr.headPipeline.path ? new URL(mr.headPipeline.path, at.origin).href : mr.webUrl } }
      : {}),
    ...verdict(mr),
    cannot: cannot(mr),
    ...(mr.rebaseInProgress ? { rebasing: true } : {}),
    ...(mr.mergeError ? { mergeError: mr.mergeError } : {}),
    decision: decision(mr),
    reviewRequired: reviewRequired(mr),
    requested: listed(mr.reviewers)
      .filter(owes)
      .map((reviewer) => person(reviewer, at)),
    ...(again ? { askedAgain: { since: again.since } } : {}),
    reviews: reviews(mr, at),
    threads,
    comments,
    linkedIssues: listed(mr.workItemRelations).flatMap(({ workItem: issue }) => (issue?.project && issue.state === "OPEN" ? [ref(issue, issue.project.fullPath, "#", at)] : [])),
    closing: closing(mr.description, mr.project.fullPath, at),
    describes: describedNames(mr.description, true),
  };
}

// Whether it's me who still owes it a review.
export const asksMe = (mr: MergeRequest, { me }: Context): boolean => listed(mr.reviewers).some((reviewer) => sameName(reviewer.username, me) && owes(reviewer));

// Its conversation, for whether I'm answered there [ATT-16]. Only as much as was fetched of it, so its opening isn't my last word.
export const involved = (found: Conversation): Conversation => ({ ...found, threads: [], reviews: [], complete: false });

export function ended(mr: EndedMergeRequest, merged: boolean, at: Context): EndedChange | null {
  const closedAt = merged ? mr.mergedAt : mr.closedAt;
  if (!mr.project || !closedAt) return null;
  const by = person(mr.mergeUser, at);
  return {
    ...ref(mr, mr.project.fullPath, "!", at),
    id: mr.id,
    head: mr.sourceBranch ?? undefined,
    merged,
    mergedAt: merged ? mr.mergedAt : null,
    closedAt,
    // GitLab says who merged it, not who closed it.
    ...(merged && by ? { by } : {}),
    assignees: people(mr.assignees, at),
  };
}

export const assigned = (issue: AssignedIssue, at: Context): Issue => ({
  ...ref(issue, pathOf(issue.reference), "#", at),
  id: issue.id,
  createdAt: issue.createdAt,
  type: typeOf(issue.type),
  labels: titles(issue.labels),
  fields: scopedLabels(titles(issue.labels)),
  sources: [],
  openChanges: [],
});

const titles = (labels: Nodes<{ title: string }> | null) => listed(labels).map(({ title }) => title);

// "incident"; a plain issue is of no type.
const typeOf = (type: string | null | undefined) => (type && type !== "ISSUE" ? type.toLowerCase().replaceAll("_", " ") : undefined);

// Scoped labels, "priority::1", as fields: the scope is all before the last "::". GitLab doesn't order a scope's labels, so a
// number in one does (`scopesRanked`).
export const scopeOf = (label: string): { name: string; value: string } | null => {
  const [, name, value] = /^(.+)::(.+)$/.exec(label) ?? [];
  return name && value ? { name: name.trim(), value: value.trim() } : null;
};
const scopedLabels = (labels: string[]): Issue["fields"] => labels.flatMap((label) => scopeOf(label) ?? []);
export const byNumber = (a: string, b: string): number => numberIn(a) - numberIn(b) || a.localeCompare(b);
function numberIn(value: string): number {
  const [digits] = /\d+/.exec(value) ?? [];
  return digits ? Number(digits) : Number.MAX_SAFE_INTEGER;
}

// Every issue's scopes with their place among the values seen: numbers first, the best being 0 where one is and otherwise 1,
// then the rest by name. One with two labels of a scope, which a free plan allows, goes by the better.
export function scopesRanked(issues: Issue[]): Issue[] {
  const values = new Map<string, string[]>();
  for (const { name, value } of issues.flatMap(({ fields }) => fields)) values.set(name.toLowerCase(), [...(values.get(name.toLowerCase()) ?? []), value!]);
  const rank = ({ name, value = "" }: Issue["fields"][number]) => {
    const seen = values.get(name.toLowerCase())!;
    const numbers = seen.map(numberIn).filter((number) => number < Number.MAX_SAFE_INTEGER);
    const number = numberIn(value);
    if (number < Number.MAX_SAFE_INTEGER) return number - (numbers.includes(0) ? 0 : 1);
    const words = [...new Set(seen.map((one) => one.toLowerCase()).filter((one) => numberIn(one) === Number.MAX_SAFE_INTEGER))].sort(byNumber);
    return (numbers.length ? Math.max(...numbers) + 1 : 0) + words.indexOf(value.toLowerCase());
  };
  return issues.map((issue) => ({ ...issue, fields: issue.fields.map((field) => ({ ...field, rank: rank(field) })).sort((a, b) => a.rank - b.rank) }));
}

// ---- Changed by others ----

// Of a work item, under the id its issue has. One moved elsewhere isn't done: it's open there.
export function endedIssue(item: ClosedWorkItem, at: Context): EndedIssue | null {
  if (!item.project || !item.closedAt || item.movedToWorkItemUrl) return null;
  const by = person(item.closedBy, at);
  return { ...ref(item, item.project.fullPath, "#", at), id: item.id.replace("/WorkItem/", "/Issue/"), closedAt: item.closedAt, ...(by ? { by } : {}) };
}

const STATES: Record<string, Hands["state"]> = { opened: "open", locked: "open", closed: "closed", merged: "merged" };
export const stateOf = (state: string): Hands["state"] | undefined => STATES[state];

// What a note on assignees says, "assigned to @a and @b and unassigned @c"; null when it isn't in those words.
function assignments({ body, createdAt, author }: Activity, at: Context): Hands["events"] | null {
  const parts = [...body.matchAll(/\b(assigned to|unassigned)\b((?:(?!\b(?:assigned to|unassigned)\b)[^])*)/g)];
  const events = parts.flatMap(([, said, rest]) =>
    [...rest.matchAll(/@([\w.-]*\w)/g)].map(([, login]): Hands["events"][number] => ({
      kind: said === "unassigned" ? "unassigned" : "assigned",
      at: createdAt,
      by: person(author, at),
      who: { host: at.host, login, kind: "person" },
    })),
  );
  // Someone unknown is nobody to name.
  return events.length && author ? events : null;
}

// Null where GitLab's answer isn't one this knows. Who assigned whom is in its notes; with one that can't be read, what the
// others say could name the wrong person, so none count.
export function hands(node: Held, at: Context): Hands | null {
  const issue = node.reference !== undefined;
  const path = issue ? pathOf(node.reference!) : node.project?.fullPath;
  const state = stateOf(node.state);
  if (!path || !state) return null;
  const events = listed(node.notes)
    .filter((note) => note.systemNoteMetadata?.action === "assignee")
    .map((note) => assignments(note, at));
  return {
    ...ref(node, path, issue ? "#" : "!", at),
    id: node.id,
    kind: issue ? "issue" : "pr",
    state,
    assignees: people(node.assignees, at),
    events: events.includes(null) ? [] : events.flatMap((of) => of ?? []),
  };
}

// ---- History ----

const finished = (mr: FinishedMergeRequest, at: Context) =>
  mr.project && mr.mergedAt ? { ...ref(mr, mr.project.fullPath, "!", at), mergedAt: mr.mergedAt, mergedBy: person(mr.mergeUser, at), labels: titles(mr.labels) } : null;

export function mergedChange(mr: FinishedMergeRequest, at: Context): MergedChange | null {
  const found = finished(mr, at);
  if (!found) return null;
  const linked = listed(mr.workItemRelations).flatMap(({ workItem: issue }) => (issue?.project ? [itemKey(repoOf({ host: at.host, path: issue.project.fullPath }), Number(issue.iid))] : []));
  return { ...found, head: mr.sourceBranch ?? undefined, linked, closing: closing(mr.description, mr.project!.fullPath, at) };
}

export function reviewedChange(mr: FinishedMergeRequest, at: Context): ReviewedChange | null {
  const found = finished(mr, at);
  return found && { ...found, author: person(mr.author, at) };
}

// GitLab has no reason an issue closed for. `closedBy` by its id.
export function closedIssue(issue: DoneIssue, closedBy: Map<string, Person | null>, at: Context): ClosedIssue | null {
  if (!issue.closedAt || issue.moved) return null;
  return {
    ...ref(issue, pathOf(issue.reference), "#", at),
    closedAt: issue.closedAt,
    notPlanned: false,
    closedBy: closedBy.get(issue.id) ?? null,
    type: typeOf(issue.type),
    labels: titles(issue.labels),
  };
}

// A project's issues that were looked up, each with whether any merge request closing it is open.
export function projectIssues({ fullPath, workItems }: ProjectIssues, at: Context): ReferencedIssue[] {
  return listed(workItems).flatMap((issue): ReferencedIssue[] => {
    const closers = issue.widgets?.find(({ closingMergeRequests }) => closingMergeRequests)?.closingMergeRequests;
    // Whether one is open isn't known without them.
    if (!closers) return [];
    const open = listed(closers).flatMap(({ mergeRequest: mr }) => (mr && stateOf(mr.state) === "open" ? [mr] : []));
    const openChanges = open.map((mr) => ({ number: Number(mr.iid), url: mr.webUrl, author: person(mr.author, at) }));
    return [{ ...ref(issue, fullPath, "#", at), open: issue.state === "OPEN", openChange: open.length > 0, openChanges }];
  });
}
