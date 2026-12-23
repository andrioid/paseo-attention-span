import type { GraphqlFailure } from "./gh";
import { named } from "../../shared/names";
import { prKey, type SearchName } from "./queries";

// What the errors beside a search's answer left out of it. Pure. A refresh fails over an item or a fact I'd act on; what's
// hidden from me is left out silently, and any other error only makes it partly updated.

type Path = (string | number)[];

// Facts wherever they're null: never so in a whole answer.
const FACTS = new Set([
  "id",
  "number",
  "url",
  "repository",
  "nameWithOwner",
  "createdAt",
  "commits",
  "assignees",
  "reviewRequests",
  "latestReviews",
  "reviewThreads",
  "comments",
  "timelineItems",
  "closingIssuesReferences",
  "nodes",
]);
// What decides nothing: without it a card shows less, or more than it should, but nothing that's on me goes and nothing is
// offered. A reviewer I can't see still counts as asked.
const EXTRAS = new Set<string | number>([
  "author",
  "opener",
  "requestedReviewer",
  "reviewEvents",
  "labels",
  "issueType",
  "issueFieldValues",
  "projectItems",
  "reactionGroups",
  "closedByPullRequestsReferences",
  "defaultBranchRef",
]);
// Facts only where an error is of them, by list, as a whole answer may lack some: null reads as not a draft, not in
// conflict, not from a fork, undecided, merged by someone else or as no words of mine, and so on.
const PULL = ["isDraft", "updatedAt", "baseRefName", "headRefName", "isCrossRepository"];
const THREAD = ["body", "bodyHTML"];
const CLOSED = ["merged", "mergedAt", "closedAt", "mergedBy", "actor"];
const OWN = ["headRefOid", "mergeable", "mergeStateStatus", "reviewDecision", "autoMergeRequest", "squashMergeAllowed", "mergeCommitAllowed", "statusCheckRollup", "state", "submittedAt"];
const AT: Partial<Record<string | number, string[]>> = {
  mine: [...PULL, ...OWN],
  reviews: PULL,
  mentions: THREAD,
  involved: THREAD,
  asked: THREAD,
  opened: THREAD,
  ended: CLOSED,
  closedIssues: CLOSED,
  merged: ["mergedAt"],
  reviewed: ["mergedAt"],
  closed: ["closedAt"],
};
// Of my pull requests, what an error that says no place may have taken, though one may have none.
const DOUBTFUL = new Set<string | number>(["statusCheckRollup", "reviewDecision"]);
const NAMES: Record<SearchName, string> = {
  mine: "your pull requests",
  reviews: "your review requests",
  mentions: "your mentions",
  involved: "threads you're in",
  asked: "your issues",
  opened: "your issues",
  assigned: "issues assigned to you",
  unclaimed: "unclaimed issues",
  ended: "your closed pull requests",
  closedIssues: "your closed issues",
  merged: "your merged pull requests",
  reviewed: "pull requests you reviewed",
  closed: "your closed issues",
};

// The item a path is in, or else its list.
function nameOf(data: object, path: Path): string {
  const node = path.length > 3 ? reach(data, path.slice(0, 3)).value : null;
  if (node && (node as { repository?: unknown }).repository) return prKey(node as Parameters<typeof prKey>[0]);
  return NAMES[(path[0] ?? Object.keys(data).find((name) => name in NAMES)) as SearchName] ?? "your work";
}

// Where a path ends: at what's there, or the first null on the way.
function reach(data: unknown, path: Path): { path: Path; value: unknown } {
  let value = data;
  for (const [index, step] of path.entries()) {
    value = (value as Record<string | number, unknown>)[step] ?? null;
    if (value === null) return { path: path.slice(0, index + 1), value };
  }
  return { path, value };
}

const isFact = (path: Path): boolean => {
  const key = path.at(-1) ?? "";
  if (path.length < 2 || typeof key === "number" || FACTS.has(key)) return true;
  // A review's own commit only says what it was of.
  return key === "commit" ? path.includes("commits") : false;
};

// The facts null at or beneath `value`, and with `doubtful`, what may be.
function nulls(value: unknown, path: Path, doubtful: boolean): Path[] {
  const key = path.at(-1) ?? "";
  if (EXTRAS.has(key)) return [];
  if (value === null) return isFact(path) || (path[0] === "mine" && (key === "statusCheckRollup" || (doubtful && DOUBTFUL.has(key)))) ? [path] : [];
  return typeof value === "object" ? Object.entries(value).flatMap(([step, inner]) => nulls(inner, [...path, Array.isArray(value) ? Number(step) : step], doubtful)) : [];
}

// What's missing, as the refresh fails over it, and what's only worth saying; a sentence each.
// `settled`, beside one, is as `Partly` has it. `unread` are the pull requests whose checks or review decision an error that says no place may have taken, or that are hidden.
export function weigh(data: object, failures: GraphqlFailure[]): { missing: string[]; beside: [string, boolean][]; unread: object[] } {
  const [missing, beside, unread, unseen] = [new Set<string>(), new Map<string, boolean>(), new Map<object, string>(), new Set<object>()];
  const say = (sentence: string, settled: boolean) => beside.set(sentence, settled && beside.get(sentence) !== false);
  const hidden = new Set(failures.filter(({ type, path }) => path && (type === "FORBIDDEN" || type === "NOT_FOUND")).map(({ path }) => reach(data, path!).path.join()));
  for (const { type, path = [] } of failures) {
    const at = reach(data, path);
    if (type === "FORBIDDEN") {
      // Checks hidden from me aren't none, and nothing to say.
      const pr = path[0] === "mine" && path.includes("commits") && at.value === null ? reach(data, path.slice(0, 3)).value : null;
      if (pr) unseen.add(pr);
      if (Object.values(data).some((value) => !value)) missing.add(`GitHub won't show ${nameOf(data, path)}.`);
    } else if (at.value === null && type === "NOT_FOUND" && at.path.length === 3) {
      say(`Something in ${nameOf(data, at.path)} is no longer on GitHub.`, true);
    } else {
      // A scope my sign-in lacks takes only the field it guards, which would be null at the path.
      const doubtful = path.length === 0 && type !== "INSUFFICIENT_SCOPES";
      const here = at.path.some((step) => EXTRAS.has(step)) || !(isFact(at.path) || AT[at.path[0]]?.includes(String(at.path.at(-1)))) ? [] : [at.path];
      const taken = at.value === null ? here : nulls(at.value, at.path, doubtful).filter((one) => !hidden.has(one.join()) && (type !== "INSUFFICIENT_SCOPES" || !DOUBTFUL.has(one.at(-1)!)));
      for (const one of taken) {
        if (path.length === 0 && DOUBTFUL.has(one.at(-1)!)) unread.set(reach(data, one.slice(0, 3)).value as object, nameOf(data, one));
        else missing.add(`GitHub left something out of ${nameOf(data, one)}.`);
      }
      if (taken.length === 0) say(`GitHub reported a problem with ${nameOf(data, path)}.`, at.value !== null || at.path.some((step) => EXTRAS.has(step) || step === "title"));
    }
  }
  if (unread.size) say(`May not have read all of: ${named([...unread.values()])}.`, false);
  return { missing: [...missing], beside: [...beside], unread: [...unread.keys(), ...unseen] };
}
