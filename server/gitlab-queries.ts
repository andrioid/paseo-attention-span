import { OWED, VERDICTS } from "./gitlab-adapter";
import type { Place } from "./gitlab-unclaimed";

// What GitLab is asked: a query per list for a live refresh and for History, and lookups by alias [GH-01]. GitLab counts what
// a query could return against a limit of 250; each of these is kept to about 200.

// Fields a GitLab that's older, or without a paid plan's code, may not have: it answers without them. Who hasn't reviewed, the
// verdict and the rest are asked of any.
export const OPTIONAL = [
  "MergeRequest.mergeTrainsCount",
  "Project.ciCdSettings",
  "ProjectCiCdSetting.mergeTrainsEnabled",
  "MergeRequest.availableAutoMergeStrategies",
  "MergeRequest.workItemRelations",
  "MergeRequest.squashOnMerge",
  "Project.squashReadOnly",
  "ProjectPermissions.createPipeline",
  "UserMergeRequestInteraction.approvedAt",
  "UserMergeRequestInteraction.updatedAt",
  "MergeRequest.awardEmoji",
  "Note.awardEmoji",
  "CurrentUser.workItems",
  "WorkItem.closedBy",
  "WorkItem.movedToWorkItemUrl",
  "Issue.type",
  "CurrentUser.reviewRequestedMergeRequests(reviewStates)",
] as const;
type Optional = (typeof OPTIONAL)[number];

// What GitLab has of those, asked once before the first refresh, so that they're found missing once. Not arguments, which it may
// leave out of this as experimental.
const TYPES = [...new Set(OPTIONAL.map((field) => field.split(".")[0]))];
export const SCHEMA = `query { ${TYPES.map((type) => `${type}: __type(name: "${type}") { fields(includeDeprecated: true) { name } }`).join(" ")} }`;
export type Schema = Record<string, { fields: { name: string }[] | null } | null>;
// Of a type it doesn't know by that name, nothing is known.
export const lacking = (schema: Schema): string[] =>
  OPTIONAL.filter((field) => {
    const [type, name] = field.split(".");
    const fields = schema[type]?.fields;
    return !!fields && !name.includes("(") && !fields.some((one) => one.name === name);
  });

// Who the merge requests I'm a reviewer on are asked of: in these states, where GitLab takes them.
const inStates = (missing: ReadonlySet<string>, ...states: string[]) => (missing.has("CurrentUser.reviewRequestedMergeRequests(reviewStates)") ? "" : `reviewStates: [${states.join(", ")}], `);

export const ME = "currentUser { username webUrl }";

const WHO = "username avatarUrl bot";
// GitLab's own notes on who did what, each with which kind it is, the last of them.
export const ACTIVITY = `notes(filter: ONLY_ACTIVITY, last: 100) { nodes { body createdAt author { ${WHO} } systemNoteMetadata { action } } }`;

const saysCloser = (missing: ReadonlySet<string>) => !missing.has("CurrentUser.workItems") && !missing.has("WorkItem.closedBy");

// My closed issues and who closed each, which issues don't say and work items, the same ones, do.
function closedBy(missing: ReadonlySet<string>, first: number): string {
  if (!saysCloser(missing)) return "";
  return `closedIssues: currentUser { workItems(assigneeWildcardId: ME, state: closed, closedAfter: $since, first: ${first}, sort: CLOSED_AT_DESC) { nodes {
    id iid title webUrl closedAt closedBy { ${WHO} } ${missing.has("WorkItem.movedToWorkItemUrl") ? "" : "movedToWorkItemUrl"} project { fullPath }
  } } }`;
}

function fragments(missing: ReadonlySet<string>) {
  const has = (field: Optional, text: string) => (missing.has(field) ? "" : text);
  const trains = missing.has("ProjectCiCdSetting.mergeTrainsEnabled") ? "" : has("Project.ciCdSettings", "ciCdSettings { mergeTrainsEnabled }");
  // Mine may be any of them, and GitLab takes no name: as many as it gives at once.
  const reactions = "awardEmoji(first: 100) { nodes { user { username } } }";
  // Comments only: most notes are GitLab's own, on what happened. Flat, as each says which discussion it's in.
  const notes = (last: number) => `notes(filter: ONLY_COMMENTS, last: ${last}) { nodes {
    id url createdAt system body bodyHtml author { ${WHO} } discussion { id resolvable resolved } ${has("Note.awardEmoji", reactions)}
  } }`;
  const opening = `id iid title webUrl createdAt state description descriptionHtml author { ${WHO} }`;
  const reviewed = `reviewers(first: 20) { nodes { ${WHO} mergeRequestInteraction {
    reviewState ${has("UserMergeRequestInteraction.approvedAt", "approvedAt")} ${has("UserMergeRequestInteraction.updatedAt", "updatedAt")}
  } } }`;
  const thread = `${opening} updatedAt project { fullPath } ${notes(30)} ${reviewed} ${has("MergeRequest.awardEmoji", reactions)}`;
  return {
    thread,
    issueThread: `${opening} updatedAt reference(full: true) ${notes(30)}`,
    change: (mine: boolean) => `${thread}
      draft sourceBranch targetBranch diffHeadSha sourceProjectId targetProjectId
      project { repository { rootRef } ${mine ? `${trains} ${has("Project.squashReadOnly", "squashReadOnly")} ${has("ProjectPermissions.createPipeline", "userPermissions { createPipeline }")}` : ""} }
      assignees(first: 10) { nodes { ${WHO} } }
      commits(first: 1) { nodes { committedDate } }
      headPipeline { status path }
      conflicts detailedMergeStatus divergedFromTargetBranch shouldBeRebased rebaseInProgress mergeError autoMergeEnabled
      ${mine ? `${has("MergeRequest.availableAutoMergeStrategies", "availableAutoMergeStrategies")} ${has("MergeRequest.mergeTrainsCount", "mergeTrainsCount")} ${has("MergeRequest.squashOnMerge", "squashOnMerge")} userPermissions { canMerge updateMergeRequest pushToSourceBranch }` : ""}
      approved approvedBy(first: 20) { nodes { ${WHO} } }
      ${has("MergeRequest.workItemRelations", "workItemRelations(types: [CLOSES], first: 5) { nodes { workItem { iid title webUrl state project { fullPath } } } }")}`,
    ended: `id iid title webUrl sourceBranch mergedAt closedAt project { fullPath } mergeUser { ${WHO} } assignees(first: 10) { nodes { ${WHO} } }`,
  };
}

// An issue to pick up.
const pickable = (missing: ReadonlySet<string>) => `id iid title webUrl createdAt reference(full: true) ${missing.has("Issue.type") ? "" : "type"} labels(first: 20) { nodes { title } }`;

const FINISHED = `id iid title webUrl mergedAt project { fullPath } author { ${WHO} } mergeUser { ${WHO} } labels(first: 20) { nodes { title } }`;

// Each list's query, with what it's asked with.
export const LISTS = {
  mine: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { mine: authoredMergeRequests(state: opened, first: 40, sort: UPDATED_DESC) { nodes { ${fragments(missing).change(true)} } } } }`,
  // Reviewers stay listed once they've reviewed, so only those owing one are asked for; an older GitLab's answer has who does.
  reviews: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { reviews: reviewRequestedMergeRequests(state: opened, ${inStates(missing, ...OWED)}first: 30, sort: UPDATED_DESC) { nodes { ${fragments(missing).change(false)} activity: ${ACTIVITY} } } } }`,
  // By when they changed, as GitLab takes when they closed only between two dates.
  ended: (missing: ReadonlySet<string>) => `query($since: Time!) { ${ME} list: currentUser {
    merged: authoredMergeRequests(state: merged, updatedAfter: $since, first: 50, sort: UPDATED_DESC) { nodes { ${fragments(missing).ended} } }
    closed: authoredMergeRequests(state: closed, updatedAfter: $since, first: 50, sort: UPDATED_DESC) { nodes { ${fragments(missing).ended} } }
  } }`,
  // Where I may be mentioned: what's a to-do, done or not, only says where to look. Nothing marks one done.
  todos: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { todos(action: [mentioned, directly_addressed], state: [pending, done], type: [MERGEREQUEST, ISSUE], sort: CREATED_DESC, first: 30) { nodes {
    createdAt target { __typename ... on MergeRequest { ${fragments(missing).thread} } ... on Issue { ${fragments(missing).issueThread} } }
  } } } }`,
  assigned: (missing: ReadonlySet<string>) => `query($logins: [String!]${saysCloser(missing) ? ", $since: Time!" : ""}) { ${ME} list: issues(assigneeUsernames: $logins, state: opened, first: 50, sort: UPDATED_DESC) { nodes { ${pickable(missing)} } }
    ${closedBy(missing, 50)} }`,

  // History's, each from `since`, which has a time of day.
  merged: (missing: ReadonlySet<string>) => `query($since: Time!) { ${ME} list: currentUser { mrs: authoredMergeRequests(state: merged, mergedAfter: $since, first: 100, sort: MERGED_AT_DESC) { nodes {
    ${FINISHED} sourceBranch description ${missing.has("MergeRequest.workItemRelations") ? "" : "workItemRelations(types: [CLOSES], first: 3) { nodes { workItem { iid project { fullPath } } } }"}
  } } } }`,
  // Where I'm still a reviewer and my review is an approval or a request for changes, which an older GitLab's answer has.
  reviewed: (missing: ReadonlySet<string>) => {
    const states = inStates(missing, ...VERDICTS);
    return `query($since: Time!) { ${ME} list: currentUser { mrs: reviewRequestedMergeRequests(state: merged, ${states}mergedAfter: $since, first: ${states ? 100 : 50}, sort: MERGED_AT_DESC) { nodes { ${FINISHED} ${states ? "" : "reviewers(first: 20) { nodes { username mergeRequestInteraction { reviewState } } }"} } } } }`;
  },
  // Where my approval stood, a reviewer or not.
  approved: () => `query($since: Time!, $logins: [String!]) { ${ME} list: mergeRequests(approvedBy: $logins, state: merged, mergedAfter: $since, first: 100, sort: MERGED_AT_DESC) { nodes { ${FINISHED} } } }`,
  closed: (missing: ReadonlySet<string>) => `query($since: Time!, $logins: [String!]) { ${ME} list: issues(assigneeUsernames: $logins, state: closed, closedAfter: $since, first: 100, sort: CLOSED_AT_DESC) { nodes { id iid title webUrl closedAt moved reference(full: true) ${missing.has("Issue.type") ? "" : "type"} labels(first: 20) { nodes { title } } } }
    ${closedBy(missing, 100)} }`,
};

const HELD = `assignees(first: 10) { nodes { ${WHO} } } ${ACTIVITY}`;
const gid = (id: string) => `id: ${JSON.stringify(id)}`;

// What's looked up by GitLab's own ids, or by project and number, with how many fit in a request.
export const HANDS = {
  size: 5,
  query: (id: string) => (/\/Issue\//.test(id) ? `issue(${gid(id)}) { id iid title webUrl state reference(full: true) ${HELD} }` : `mergeRequest(${gid(id)}) { id iid title webUrl state project { fullPath } ${HELD} }`),
};
export const STATE = { size: 20, query: (id: string) => `mergeRequest(${gid(id)}) { id iid title state project { id } }` };
// Open issues nobody is assigned to, the newest, of a group with its subgroups, of a project, or of my own projects.
// `fewer`, where asking for that many took too long.
export const UNCLAIMED = ({ kind, path }: Place, missing: ReadonlySet<string>, fewer = false) => {
  const [many, each] = fewer ? [15, 5] : [50, 20];
  const issues = (first: number, more = "") => `issues(state: opened, assigneeWildcardId: NONE, ${more}sort: CREATED_DESC, first: ${first}) { nodes { ${pickable(missing)} } }`;
  if (kind === "mine") return `currentUser { namespace { projects(first: 20) { nodes { archived ${issues(each)} } } } }`;
  return kind === "group" ? `group(fullPath: ${JSON.stringify(path)}) { ${issues(many, "includeSubgroups: true, ")} }` : `project(fullPath: ${JSON.stringify(path)}) { archived ${issues(many)} }`;
};
// The scoped labels there.
export const LABELS = ({ kind, path }: Place) => {
  const labels = (more = "") => `labels(searchTerm: "::", ${more}first: 100) { nodes { title } }`;
  if (kind === "mine") return `currentUser { namespace { projects(first: 20) { nodes { ${labels()} } } } }`;
  return `${kind}(fullPath: ${JSON.stringify(path)}) { ${labels(`includeAncestorGroups: true, ${kind === "group" ? "includeDescendantGroups: true, " : ""}`)} }`;
};
// A project's issues, at most 20, with the merge requests that close each.
export const ISSUES = {
  // Four scored 238.
  size: 3,
  query: ({ path, numbers }: { path: string; numbers: number[] }) => `project(fullPath: ${JSON.stringify(path)}) { fullPath workItems(iids: ${JSON.stringify(numbers.map(String))}, first: 20) { nodes {
    iid title webUrl state widgets(onlyTypes: [DEVELOPMENT]) { ... on WorkItemWidgetDevelopment { closingMergeRequests(first: 20) { nodes { mergeRequest { iid title webUrl state author { ${WHO} } } } } } }
  } } }`,
};

// A conversation, for a session's prompt: with the last comments, and of a merge request its reviews and what happened.
const SAID = (last: number) => `description notes(filter: ONLY_COMMENTS, last: ${last}) { pageInfo { hasPreviousPage } nodes {
  createdAt system body author { username } discussion { id resolvable resolved } position { filePath newLine oldLine }
} }`;
export const TALK = {
  issue: SAID(5),
  mergeRequest: `${SAID(100)} targetBranch diffHeadSha resolvableDiscussionsCount resolvedDiscussionsCount reviewers(first: 20) { nodes { username mergeRequestInteraction { reviewState } } } activity: ${ACTIVITY}`,
};
