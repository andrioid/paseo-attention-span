import { itemKey, repoOf } from "../../shared/identity";
import { cantTellBehind, cantTellMerge, named } from "../../shared/names";
import type { LISTS } from "./queries";
import type { GitLabError } from "./glab";

// What the errors beside a list's answer left out of it, by the rule GitHub's go by (github/left-out.ts). Pure.

type Path = (string | number)[];
type List = keyof typeof LISTS;

// GitLab's word for hidden and for gone, where it doesn't just answer null.
export const isHidden = ({ message }: GitLabError) => /does not exist or you don't have permission/.test(message);

// Facts wherever they're null: never so in a whole answer.
const FACTS = new Set<string | number>([
  "id",
  "iid",
  "webUrl",
  "createdAt",
  "reference",
  "project",
  "fullPath",
  "notes",
  "nodes",
  "reviewers",
  "assignees",
  "workItems",
  "mine",
  "reviews",
  "merged",
  "closed",
  "todos",
  "mrs",
]);
// What decides nothing: without it a card shows less, or more than it should, but nothing that's on me goes and nothing is
// offered.
const EXTRAS = new Set<string | number>(["author", "labels", "type", "awardEmoji", "approvedBy", "approvedAt", "activity", "mergeError", "path", "repository", "title", "avatarUrl", "bot"]);
// Facts only where an error is of them, by list, as a whole answer may lack some.
const THREAD = ["state", "updatedAt", "bodyHtml", "descriptionHtml", "discussion", "mergeRequestInteraction", "reviewState"];
const CHANGE = [...THREAD, "draft", "sourceBranch", "targetBranch", "sourceProjectId", "targetProjectId"];
const CLOSED = ["closedAt", "closedBy", "movedToWorkItemUrl"];
const AT: Record<List, string[]> = {
  mine: [
    ...CHANGE,
    "diffHeadSha",
    "headPipeline",
    "status",
    "conflicts",
    "detailedMergeStatus",
    "rebaseInProgress",
    "autoMergeEnabled",
    "approved",
    "mergeTrainsCount",
    "ciCdSettings",
    "mergeTrainsEnabled",
    "workItemRelations",
  ],
  reviews: CHANGE,
  todos: [...THREAD, "target", "body", "description"],
  ended: ["mergedAt", "closedAt", "mergeUser"],
  assigned: CLOSED,
  merged: ["mergedAt", "workItemRelations"],
  reviewed: ["mergedAt"],
  approved: ["mergedAt"],
  closed: [...CLOSED, "moved"],
};
const NAMES: Record<List, string> = {
  mine: "your merge requests",
  reviews: "your review requests",
  todos: "your mentions",
  ended: "your closed merge requests",
  assigned: "your issues",
  merged: "your merged merge requests",
  reviewed: "merge requests you reviewed",
  approved: "merge requests you approved",
  closed: "your closed issues",
};
export const nameOfList = (list: List) => NAMES[list];

// Where a path ends: at what's there, or the first null on the way.
function reach(data: unknown, path: Path): { path: Path; value: unknown } {
  let value = data;
  for (const [index, step] of path.entries()) {
    value = (value as Record<string | number, unknown>)[step] ?? null;
    if (value === null) return { path: path.slice(0, index + 1), value };
  }
  return { path, value };
}

// The listed item a path is in.
function itemAt(data: unknown, path: Path): { [field: string]: unknown } | null {
  const at = path.indexOf("nodes") + 2;
  return at > 1 && path.length >= at ? (reach(data, path.slice(0, at)).value as { [field: string]: unknown } | null) : null;
}

// The facts null at or beneath `value`; a pipeline of mine only where an error may have taken it.
function nulls(value: unknown, path: Path): Path[] {
  const key = path.at(-1) ?? "";
  if (EXTRAS.has(key)) return [];
  if (value === null) return typeof key === "number" || FACTS.has(key) || (key === "headPipeline" && path.includes("mine")) ? [path] : [];
  return typeof value === "object" ? Object.entries(value).flatMap(([step, inner]) => nulls(inner, [...path, Array.isArray(value) ? Number(step) : step])) : [];
}

// What's missing, as the refresh fails over it, and what's only worth saying, a sentence each with whether it's settled as `Partly` has
// it. `unread` are merge requests of mine that Merge isn't known of, which is said or hidden.
export function weigh(data: object, list: List, errors: GitLabError[], host: string): { missing: string[]; beside: [string, boolean][]; unread: object[] } {
  const [missing, beside, unread] = [new Set<string>(), new Map<string, boolean>(), new Set<object>()];
  const say = (sentence: string, settled: boolean) => beside.set(sentence, settled && beside.get(sentence) !== false);
  const [behind, merge, doubtful] = [new Set<string>(), new Set<string>(), new Set<string>()];
  const nameOf = (path: Path): string => {
    const found = itemAt(data, path);
    const { reference, iid, project } = ((found?.target as typeof found) ?? found ?? {}) as { reference?: string; iid?: string; project?: { fullPath: string } | null };
    if (reference) return `${host}/${reference}`;
    return project && iid ? itemKey(repoOf({ host, path: project.fullPath }), Number(iid), path[0] === "closedIssues" ? "#" : "!") : path[0] === "closedIssues" ? NAMES.closed : NAMES[list];
  };
  const hidden = new Set(errors.flatMap((error) => (error.path && isHidden(error) ? [reach(data, error.path).path.join()] : [])));
  for (const error of errors) {
    const { path = [] } = error;
    const at = reach(data, path);
    const item = itemAt(data, at.path);
    const key = at.path.at(-1) ?? "";
    const ofMine = list === "mine" && item;
    if (isHidden(error)) {
      // A pipeline hidden from me isn't none, and nothing to say.
      if (ofMine && at.value === null && (key === "headPipeline" || key === "userPermissions")) unread.add(item);
      if (at.value === null && at.path.length === 1) missing.add(`GitLab won't show ${nameOf(at.path)}.`);
    } else if (ofMine && at.value === null && (key === "divergedFromTargetBranch" || key === "userPermissions")) {
      unread.add(item);
      (key === "userPermissions" ? merge : behind).add(nameOf(at.path));
    } else {
      const extra = at.path.some((step) => EXTRAS.has(step));
      const fact = at.path.length < 2 || typeof key === "number" || FACTS.has(key) || AT[list].includes(String(key)) || (path[0] === "closedIssues" && CLOSED.includes(String(key)));
      const taken = at.value === null ? (fact && !extra ? [at.path] : []) : nulls(at.value, at.path).filter((one) => !hidden.has(one.join()));
      for (const one of taken) {
        // A pipeline an error that says no place may have taken, though there may be none.
        const pipeline = path.length === 0 && one.at(-1) === "headPipeline" ? itemAt(data, one) : null;
        if (pipeline) {
          unread.add(pipeline);
          doubtful.add(nameOf(one));
        } else missing.add(`GitLab left something out of ${nameOf(one)}.`);
      }
      if (taken.length === 0) say(`GitLab reported a problem with ${nameOf(path)}.`, at.value !== null || extra);
    }
  }
  if (behind.size) say(cantTellBehind([...behind]), false);
  if (merge.size) say(cantTellMerge([...merge]), false);
  if (doubtful.size) say(`May not have read all of: ${named([...doubtful])}.`, false);
  return { missing: [...missing], beside: [...beside], unread: [...unread] };
}
