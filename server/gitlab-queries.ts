// What a live refresh asks GitLab, a query per list [GH-01]. GitLab counts what a query could return against a limit of 250;
// the dearest of these is about 200.

// Fields a GitLab that's older, or without a paid plan's code, may not have: it answers without them. Who hasn't reviewed, the
// verdict and the rest are asked of any.
export const OPTIONAL = [
  "MergeRequest.approvalsLeft",
  "MergeRequest.mergeTrainsCount",
  "Project.ciCdSettings",
  "ProjectCiCdSetting.mergeTrainsEnabled",
  "MergeRequest.availableAutoMergeStrategies",
  "MergeRequest.workItemRelations",
  "UserMergeRequestInteraction.approvedAt",
  "UserMergeRequestInteraction.updatedAt",
  "MergeRequest.awardEmoji",
  "Note.awardEmoji",
] as const;
type Optional = (typeof OPTIONAL)[number];

const ME = "currentUser { username webUrl }";

function fragments(missing: ReadonlySet<string>) {
  const has = (field: Optional, text: string) => (missing.has(field) ? "" : text);
  const trains = missing.has("ProjectCiCdSetting.mergeTrainsEnabled") ? "" : has("Project.ciCdSettings", "ciCdSettings { mergeTrainsEnabled }");
  const reactions = "awardEmoji(first: 20) { nodes { user { username } } }";
  const who = "username avatarUrl bot";
  // Comments only: most notes are GitLab's own, on what happened. Flat, as each says which discussion it's in.
  const notes = (last: number) => `notes(filter: ONLY_COMMENTS, last: ${last}) { nodes {
    id url createdAt system body bodyHtml author { ${who} } discussion { id resolvable resolved } ${has("Note.awardEmoji", reactions)}
  } }`;
  const opening = `id iid title webUrl createdAt state description descriptionHtml author { ${who} }`;
  const reviewed = `reviewers(first: 20) { nodes { ${who} mergeRequestInteraction {
    reviewState ${has("UserMergeRequestInteraction.approvedAt", "approvedAt")} ${has("UserMergeRequestInteraction.updatedAt", "updatedAt")}
  } } }`;
  const thread = `${opening} updatedAt project { fullPath } ${notes(30)} ${reviewed} ${has("MergeRequest.awardEmoji", reactions)}`;
  return {
    thread,
    issueThread: `${opening} updatedAt reference(full: true) ${notes(30)}`,
    change: `${thread}
      draft sourceBranch targetBranch diffHeadSha sourceProjectId targetProjectId
      project { repository { rootRef } ${trains} }
      assignees(first: 10) { nodes { ${who} } }
      commits(first: 1) { nodes { committedDate } }
      headPipeline { status }
      conflicts detailedMergeStatus divergedFromTargetBranch shouldBeRebased rebaseInProgress mergeError autoMergeEnabled
      ${has("MergeRequest.availableAutoMergeStrategies", "availableAutoMergeStrategies")} ${has("MergeRequest.mergeTrainsCount", "mergeTrainsCount")}
      approved ${has("MergeRequest.approvalsLeft", "approvalsLeft")} approvedBy(first: 20) { nodes { ${who} } }
      userPermissions { canMerge }
      ${has("MergeRequest.workItemRelations", "workItemRelations(types: [CLOSES], first: 5) { nodes { workItem { iid title webUrl state project { fullPath } } } }")}`,
    ended: `id iid title webUrl sourceBranch mergedAt closedAt project { fullPath } mergeUser { ${who} } assignees(first: 10) { nodes { ${who} } }`,
  };
}

// Each list's query, with what it's asked with.
export const LISTS = {
  mine: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { mine: authoredMergeRequests(state: opened, first: 50, sort: UPDATED_DESC) { nodes { ${fragments(missing).change} } } } }`,
  // Reviewers stay listed once they've reviewed; which still owe one is in the answer.
  reviews: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { reviews: reviewRequestedMergeRequests(state: opened, first: 30, sort: UPDATED_DESC) { nodes { ${fragments(missing).change} } } } }`,
  // By when they changed, as GitLab takes when they closed only between two dates.
  ended: (missing: ReadonlySet<string>) => `query($since: Time!) { ${ME} list: currentUser {
    merged: authoredMergeRequests(state: merged, updatedAfter: $since, first: 50, sort: UPDATED_DESC) { nodes { ${fragments(missing).ended} } }
    closed: authoredMergeRequests(state: closed, updatedAfter: $since, first: 50, sort: UPDATED_DESC) { nodes { ${fragments(missing).ended} } }
  } }`,
  // Where I may be mentioned: what's a to-do, done or not, only says where to look. Nothing marks one done.
  todos: (missing: ReadonlySet<string>) => `query { ${ME} list: currentUser { todos(action: [mentioned, directly_addressed], state: [pending, done], type: [MERGEREQUEST, ISSUE], sort: CREATED_DESC, first: 30) { nodes {
    createdAt target { __typename ... on MergeRequest { ${fragments(missing).thread} } ... on Issue { ${fragments(missing).issueThread} } }
  } } } }`,
  assigned: () => `query($logins: [String!]) { ${ME} list: issues(assigneeUsernames: $logins, state: opened, first: 50, sort: UPDATED_DESC) { nodes { id iid title webUrl createdAt reference(full: true) labels(first: 20) { nodes { title } } } } }`,
};
