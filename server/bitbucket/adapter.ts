import { itemKey, repoOf } from "../../shared/identity";
import { plainText } from "../markdown";
import type { Change, Conversation, EndedChange, ItemRef, MergedChange, Message, Person, Review, Thread } from "../model";
import { describedNames } from "../references";

// Bitbucket Cloud's answers as Attention Span's models. Where Bitbucket says nothing, the fact is left out. Pure.

export const HOST = "bitbucket.org";

export interface User {
  uuid?: string;
  account_id?: string;
  display_name?: string;
  type?: string;
  links?: { avatar?: { href?: string } };
}
export interface Participant {
  user: User;
  role: "REVIEWER" | "PARTICIPANT";
  state: "approved" | "changes_requested" | null;
  participated_on: string | null;
}
interface End {
  branch: { name: string };
  commit?: { hash: string } | null;
  repository: { full_name: string; uuid?: string };
}
export interface PullRequest {
  id: number;
  title: string;
  description?: string;
  draft?: boolean;
  state: string;
  created_on: string;
  updated_on: string;
  comment_count?: number;
  task_count?: number;
  author: User | null;
  source: End;
  destination: End;
  links: { html: { href: string } };
  participants?: Participant[];
  reviewers?: User[];
  closed_by?: User | null;
  // When it was merged or declined, which later updates, like a thread resolved, don't move.
  closed_on?: string | null;
}
export interface Comment {
  id: number;
  created_on: string;
  deleted?: boolean;
  content: { raw: string };
  user: User | null;
  parent?: { id: number };
  inline?: { path: string; to?: number | null; from?: number | null };
  resolution?: { created_on?: string } | null;
  links?: { html?: { href?: string } };
}
export interface Task {
  id: number;
  created_on: string;
  state: "RESOLVED" | "UNRESOLVED";
  content: { raw: string };
  creator: User | null;
}
export interface Status {
  key: string;
  name?: string;
  state: "SUCCESSFUL" | "FAILED" | "INPROGRESS" | "STOPPED";
  url?: string;
}
// Of a check Bitbucket makes before merging.
export interface Check {
  type: string;
  status: "PASSED" | "FAILED" | "PENDING" | "SKIPPED" | "UNKNOWN";
  blocking: boolean;
  // False for a check the repository only suggests: it doesn't stop a merge.
  required?: boolean;
  reason?: string;
  check?: { kind?: string };
}

// What's read of a pull request beyond its listing: its comments, its open and done tasks, when each head was pushed, its
// builds, and Bitbucket's checks before merging. Left out where it wasn't read.
export interface Details {
  comments?: Comment[];
  tasks?: Task[];
  // Push times, oldest first: the date and the head it brought.
  pushes?: { at: string; head: string }[];
  statuses?: Status[];
  checks?: Check[];
  // More comments or tasks than were read.
  cut?: true;
}

// Who's asking.
export interface Me {
  uuid: string;
  account_id: string;
}

// A mention is written `@{account id}`.
const MENTION = /@\{([^}\s]+)\}/g;

export const person = (user: User | null | undefined): Person | null =>
  user?.account_id
    ? {
        host: HOST,
        login: user.account_id,
        kind: user.type === "app_user" ? "bot" : "person",
        ...(user.display_name ? { name: user.display_name } : {}),
        ...(user.links?.avatar?.href ? { avatarUrl: user.links.avatar.href } : {}),
      }
    : null;
export const isMe = (user: User | null | undefined, me: Me): boolean => !!user && (user.uuid === me.uuid || user.account_id === me.account_id);

export function ref(pr: Pick<PullRequest, "id" | "title" | "links" | "destination">): ItemRef {
  const repo = repoOf({ host: HOST, path: pr.destination.repository.full_name });
  return { key: itemKey(repo, pr.id), repo, number: pr.id, title: pr.title, url: pr.links.html.href };
}
// Numbers count in each repository; a renamed one keeps its id.
const idOf = (pr: PullRequest) => `${pr.destination.repository.uuid ?? pr.destination.repository.full_name}#${pr.id}`;

// Someone's words, with the names of whom they tag where those are known.
function message(said: { id?: number; user: User | null; raw: string; at: string; url?: string }, me: Me, names: Map<string, string>): Message {
  const tagged = [...said.raw.matchAll(MENTION)].map(([, id]) => id);
  // As it reads on Bitbucket, by name.
  const body = said.raw.replace(MENTION, (_, id: string) => `@${names.get(id) ?? "someone"}`);
  const text = plainText(body);
  const mine = names.get(me.account_id) ?? "you";
  return {
    ...(said.id === undefined ? {} : { id: String(said.id) }),
    author: person(said.user),
    body,
    createdAt: said.at,
    ...(said.url ? { url: said.url } : {}),
    asks: /[?？]/.test(plainText(said.raw.replace(/^>.*$/gm, "").replace(/```[\s\S]*?```|`[^`]*`/g, ""))),
    tags: tagged.map((login) => ({ host: HOST, login, kind: "person" as const, ...(names.get(login) ? { name: names.get(login) } : {}) })),
    mention: tagged.includes(me.account_id) ? { text, at: Math.max(0, text.indexOf(`@${mine}`)) } : null,
  };
}

// Everyone who's taken part, by account, so a tag can be told by name.
const namesOf = (pr: PullRequest, details: Details) =>
  new Map(
    [pr.author, ...(pr.participants ?? []).map(({ user }) => user), ...(pr.reviewers ?? []), ...(details.comments ?? []).map(({ user }) => user)].flatMap((user) =>
      user?.account_id && user.display_name ? [[user.account_id, user.display_name] as const] : [],
    ),
  );

// Comments in the code are threads, to resolve; the rest is conversation. A reply goes to its first comment's thread. Tasks are
// threads too: one that's open is left to address [PRS-02].
function talk(pr: PullRequest, details: Details, me: Me): { threads: Thread[]; comments: Message[] } {
  const names = namesOf(pr, details);
  const said = (comment: Comment) => message({ id: comment.id, user: comment.user, raw: comment.content.raw, at: comment.created_on, url: comment.links?.html?.href }, me, names);
  const comments = (details.comments ?? []).filter(({ deleted }) => !deleted).toSorted((a, b) => a.created_on.localeCompare(b.created_on));
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootOf = (comment: Comment): Comment => {
    let at = comment;
    for (let hops = 0; at.parent && byId.has(at.parent.id) && hops < 100; hops++) at = byId.get(at.parent.id)!;
    return at;
  };
  const inThreads = new Map<number, Comment[]>();
  const conversation: Comment[] = [];
  for (const comment of comments) {
    const root = rootOf(comment);
    if (root.inline) inThreads.set(root.id, [...(inThreads.get(root.id) ?? []), comment]);
    else conversation.push(comment);
  }
  const tasks = (details.tasks ?? []).map((task): Thread => ({
    resolved: task.state === "RESOLVED",
    openedBy: person(task.creator),
    messages: [message({ user: task.creator, raw: task.content.raw, at: task.created_on }, me, names)],
  }));
  return {
    threads: [...[...inThreads.values()].map((thread): Thread => ({ resolved: !!thread[0].resolution, openedBy: person(thread[0].user), messages: thread.map(said) })), ...tasks],
    comments: conversation.map(said),
  };
}

// A decision is a reviewer's state, as of when they last took part.
function reviews(pr: PullRequest): Review[] {
  return (pr.participants ?? []).flatMap(({ user, state, participated_on }): Review[] =>
    state ? [{ by: person(user), state, at: participated_on }] : participated_on ? [{ by: person(user), state: "commented", at: participated_on }] : [],
  );
}

// Asked of whom, and not yet decided by them.
const owing = (pr: PullRequest): User[] => (pr.reviewers ?? []).filter((reviewer) => !(pr.participants ?? []).some(({ user, state }) => state && user.uuid === reviewer.uuid));

// Builds are failing where any failed or was stopped, else running where any runs.
function checksOf(statuses: Status[] | undefined): Pick<Change, "checks" | "nothingRan"> {
  if (!statuses) return {};
  const has = (...states: Status["state"][]) => statuses.some(({ state }) => states.includes(state));
  const checks = has("FAILED", "STOPPED") ? "failing" : has("INPROGRESS") ? "pending" : statuses.length ? "passing" : "none";
  return { checks, nothingRan: checks === "none" };
}

const APPROVALS = new Set(["minimum_approvals", "minimum_default_reviewer_approvals"]);

// What Bitbucket's own checks before merging say: a conflict, whether I may, and what else blocks it. They're its verdict, so
// being behind its base is up to them too: one that may not merge so says. Unknown where they weren't read, or one couldn't be told.
function verdict(checks: Check[] | undefined): Pick<Change, "conflicts" | "mergeBlocked" | "behindBy" | "mergesBehind" | "cannot" | "reviewRequired"> & { approvalsWanted?: true } {
  if (!checks || checks.some(({ status }) => status === "UNKNOWN")) return {};
  const git = checks.find(({ type }) => type === "git_mergeability_check");
  const others = checks.filter((check) => check !== git && check.blocking);
  const may = !checks.some(({ type, blocking }) => type === "current_user_permission_check" && blocking);
  return {
    ...(git ? { conflicts: git.reason === "conflicts" } : {}),
    mergeBlocked: others.length > 0,
    behindBy: 0,
    mergesBehind: true,
    ...(may ? {} : { cannot: ["merge"] }),
    // A check for approvals, met or not, is its branch's rule that someone approve it; one it only suggests isn't [PRS-12].
    reviewRequired: checks.some(({ check, required }) => APPROVALS.has(check?.kind ?? "") && required !== false),
    ...(others.some(({ check }) => check?.kind === "minimum_approvals") ? { approvalsWanted: true as const } : {}),
  };
}

// Changes asked for come first; then one approval, unless Bitbucket's checks want more.
function decision(pr: PullRequest, wanted: boolean): Change["decision"] {
  const states = (pr.participants ?? []).map(({ state }) => state);
  if (states.includes("changes_requested")) return "changes_requested";
  return states.includes("approved") && !wanted ? "approved" : "undecided";
}

// When I last looked at someone else's pull request: my decision, else my last comment or anything else I did there.
function lookedAt(pr: PullRequest, me: Me): { at: string; state: Participant["state"] } | null {
  const mine = (pr.participants ?? []).find(({ user }) => isMe(user, me));
  return mine?.participated_on ? { at: mine.participated_on, state: mine.state } : null;
}

// My review is asked for again, since when: pushed to after I last looked, and I had asked for changes, the author tagged me since,
// or Bitbucket took my decision back. A push after my approval alone doesn't, or every rebase would ask again [REV-02].
function againSince(pr: PullRequest, details: Details, me: Me): string | null {
  const looked = lookedAt(pr, me);
  const pushed = details.pushes?.findLast(({ at }) => looked && at > looked.at)?.at;
  if (!looked || !pushed) return null;
  const tagged = (details.comments ?? []).some(
    (comment) => isMe(comment.user, me) === false && comment.user?.uuid === pr.author?.uuid && comment.created_on > looked.at && comment.content.raw.includes(`@{${me.account_id}}`),
  );
  return looked.state === "changes_requested" || looked.state === null || tagged ? pushed : null;
}

const fromFork = (pr: PullRequest) => pr.source.repository.full_name.toLowerCase() !== pr.destination.repository.full_name.toLowerCase();
// A fork's branch is named with its repository, as it's no branch of this one, open or finished.
const headOf = (pr: PullRequest) => (fromFork(pr) ? `${pr.source.repository.full_name}:${pr.source.branch.name}` : pr.source.branch.name);

export function change(pr: PullRequest, details: Details, me: Me): Change {
  const { threads, comments } = talk(pr, details, me);
  const { approvalsWanted, ...merge } = verdict(details.checks);
  const again = againSince(pr, details, me);
  return {
    ...ref(pr),
    id: idOf(pr),
    draft: !!pr.draft,
    createdAt: pr.created_on,
    updatedAt: pr.updated_on,
    author: person(pr.author),
    assignees: [],
    head: headOf(pr),
    headCommit: pr.source.commit?.hash ?? "",
    base: pr.destination.branch.name,
    fromFork: fromFork(pr),
    mergeMethods: [],
    autoMergeAllowed: false,
    autoMerge: false,
    // When its head was pushed, as Bitbucket noted it.
    ...(details.pushes?.length ? { pushedAt: details.pushes.at(-1)!.at } : {}),
    ...checksOf(details.statuses),
    ...merge,
    checking: false,
    // What Merge needs that wasn't read.
    ...(details.statuses === undefined || details.comments === undefined ? { unread: true } : {}),
    decision: decision(pr, !!approvalsWanted),
    requested: owing(pr).map(person),
    ...(again ? { askedAgain: { since: again } } : {}),
    reviews: reviews(pr),
    threads,
    comments,
    linkedIssues: [],
    closing: [],
    describes: describedNames(pr.description),
  };
}

// Its conversation, for whether someone waits on me there [MEN-01, ATT-16]: all its comments are read, so its opening is too.
export function conversation(pr: PullRequest, details: Details, me: Me): Conversation {
  const { threads, comments } = talk(pr, details, me);
  return {
    ...ref(pr),
    kind: "pr",
    opening: message({ user: pr.author, raw: pr.description ?? "", at: pr.created_on, url: pr.links.html.href }, me, namesOf(pr, details)),
    comments,
    complete: details.comments !== undefined && !details.cut,
    threads,
    reviews: reviews(pr),
  };
}

export const closedOn = (pr: Pick<PullRequest, "closed_on" | "updated_on">): string => new Date(pr.closed_on ?? pr.updated_on).toISOString();

// Mine that ended lately. Bitbucket says who closed it, which is who merged it too.
export function ended(pr: PullRequest): EndedChange {
  const merged = pr.state === "MERGED";
  const by = person(pr.closed_by);
  return {
    ...ref(pr),
    id: idOf(pr),
    head: headOf(pr),
    merged,
    mergedAt: merged ? closedOn(pr) : null,
    closedAt: closedOn(pr),
    ...(pr.closed_by !== undefined ? { by } : {}),
    assignees: [],
  };
}

export function merged(pr: PullRequest): MergedChange {
  return { ...ref(pr), head: headOf(pr), mergedAt: closedOn(pr), mergedBy: person(pr.closed_by), labels: [], linked: [], closing: [] };
}
