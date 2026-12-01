import type { GraphqlFailure } from "./gh";
import { named } from "../shared/names";
import { prKey, type SearchName } from "./queries";

// What the errors beside a search's answer left out of it. Pure. A refresh fails over an item or a fact I'd act on; what's
// hidden from me is left out silently, and any other error only makes it partly updated.

type Path = (string | number)[];

// Never null in a whole answer, but for checks, which a PR without any lacks: those an error may have taken count as taken, or unknown.
const FACTS = new Set(["statusCheckRollup", "repository", "commits", "assignees", "reviewRequests", "latestReviews", "reviewThreads", "comments", "timelineItems", "closingIssuesReferences", "nodes"]);
// Nothing is decided by these: a reviewer I can't see still counts as asked.
const EXTRAS = new Set<string | number>(["requestedReviewer", "labels", "issueType", "projectItems"]);
const NAMES: Record<SearchName, string> = {
  ...{ mine: "your pull requests", reviews: "your review requests", mentions: "your mentions", involved: "threads you're in" },
  ...{ asked: "your issues", opened: "your issues", assigned: "issues assigned to you", unclaimed: "unclaimed issues", ended: "your closed pull requests" },
  ...{ closedIssues: "your closed issues", merged: "your merged pull requests", reviewed: "pull requests you reviewed", closed: "your closed issues" },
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

// What's null at or beneath `value` that a whole answer would have.
function nulls(value: unknown, path: Path): Path[] {
  const key = path.at(-1) ?? "";
  if (EXTRAS.has(key)) return [];
  if (value === null) return path.length < 2 || typeof key === "number" || FACTS.has(key) ? [path] : [];
  return typeof value === "object" ? Object.entries(value as object).flatMap(([step, inner]) => nulls(inner, [...path, Array.isArray(value) ? Number(step) : step])) : [];
}

// What's missing, as the refresh fails over it, and what's only worth saying; a sentence each.
// `unread` are the pull requests whose checks an error that says no place may have taken.
export function weigh(data: object, failures: GraphqlFailure[]): { missing: string[]; beside: string[]; unread: object[] } {
  const [missing, beside, unread] = [new Set<string>(), new Set<string>(), new Map<object, string>()];
  const hidden = new Set(failures.filter(({ type, path }) => path && (type === "FORBIDDEN" || type === "NOT_FOUND")).map(({ path }) => reach(data, path!).path.join()));
  for (const { type, path = [] } of failures) {
    const at = reach(data, path);
    if (type === "FORBIDDEN") {
      if (Object.values(data).some((value) => !value)) missing.add(`GitHub won't show ${nameOf(data, path)}.`);
    } else if (at.value === null && type === "NOT_FOUND" && at.path.length === 3) {
      beside.add(`Something in ${nameOf(data, at.path)} is no longer on GitHub.`);
    } else {
      // A scope my sign-in lacks takes only the field it guards, which would be null at the path.
      const taken = at.value === null ? (EXTRAS.has(at.path.at(-1)!) ? [] : [at.path]) : nulls(at.value, at.path).filter((one) => !hidden.has(one.join()) && (type !== "INSUFFICIENT_SCOPES" || one.at(-1) !== "statusCheckRollup"));
      for (const one of taken) {
        if (path.length === 0 && one.at(-1) === "statusCheckRollup") unread.set(reach(data, one.slice(0, 3)).value as object, nameOf(data, one));
        else missing.add(`GitHub left something out of ${nameOf(data, one)}.`);
      }
      if (taken.length === 0) beside.add(`GitHub reported a problem with ${nameOf(data, path)}.`);
    }
  }
  if (unread.size) beside.add(`Couldn't read the checks of ${named([...unread.values()])}.`);
  return { missing: [...missing], beside: [...beside], unread: [...unread.keys()] };
}
