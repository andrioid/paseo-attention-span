import { type CliAnswer, NoAnswer } from "../cli";
import { NoGlab, type RunGlab } from "./glab";
import { MINUTE, START } from "../test-harness";

// A made-up GitLab and glab, for tests. It holds what a GitLab has, answers `glab api` by REST path and `glab api graphql` by
// what a query asks (which objects, filtered how), and is changed by what's written to it. Only what tests use is modelled.

const DAY = 24 * 60 * MINUTE;
// What's made is dated from the harness's start, or the clock a site is made with.
let clock = () => START;
const ago = (ms: number) => new Date(clock() - ms).toISOString();
export const HIDDEN = "The resource that you are attempting to access does not exist or you don't have permission to perform this action";

export interface User {
  id: number;
  username: string;
  avatarUrl: string | null;
  bot: boolean;
}
let people = 0;
const known = new Map<string, User>();
// Someone on any GitLab, the same one each time they're named.
export function user(username: string, fields: Partial<User> = {}): User {
  const found = known.get(username) ?? { id: ++people, username, avatarUrl: null, bot: false };
  known.set(username, found);
  return Object.assign(found, fields);
}

export interface Award {
  user: User;
  name: string;
}
export interface Note {
  id: number;
  createdAt: string;
  system: boolean;
  body: string;
  bodyHtml: string;
  author: User | null;
  discussion: { id: string; resolvable: boolean; resolved: boolean } | null;
  awardEmoji: Award[];
  position: { filePath: string | null; newLine: number | null; oldLine: number | null } | null;
  // GitLab's own notes say what they're of.
  systemNoteMetadata: { action: string } | null;
}
let noteIds = 0;
const tagged = (body: string) =>
  `<p>${body.replace(/@([\w.-]*\w)/g, (_, login) => `<a href="/${login}" class="gfm gfm-project_member js-user-link" data-user="7" data-original="@${login}" data-reference-type="user">@${login}</a>`)}</p>`;
// A comment, its @mentions made links as GitLab renders them.
export const note = (author: string | User | null, body: string, fields: Partial<Note> = {}): Note => {
  const id = ++noteIds;
  return {
    id,
    createdAt: ago(60 * MINUTE),
    system: false,
    body,
    bodyHtml: tagged(body),
    author: typeof author === "string" ? user(author) : author,
    discussion: { id: `d${id}`, resolvable: false, resolved: false },
    awardEmoji: [],
    position: null,
    systemNoteMetadata: null,
    ...fields,
  };
};
// A comment in a thread that can be resolved.
export const threaded = (thread: string, resolved: boolean, of: Note): Note => ({ ...of, discussion: { id: thread, resolvable: true, resolved } });
// One of GitLab's own notes on what someone did.
export const did = (author: string | null, action: string, body: string, when = ago(60 * MINUTE)) =>
  note(author && user(author), body, { system: true, createdAt: when, systemNoteMetadata: { action }, discussion: null });

export interface Job {
  id: number;
  name: string;
  status: string;
  allowFailure: boolean;
  retried: boolean;
  webPath: string | null;
  trace?: string;
}
export interface Pipeline {
  id: number;
  status: string;
  path: string | null;
  retryable: boolean;
  // Whether I may retry it.
  mine: boolean;
  jobs: Job[];
}
let jobIds = 0;
export const job = (name: string, status = "FAILED", fields: Partial<Job> = {}): Job => ({ id: ++jobIds, name, status, allowFailure: false, retried: false, webPath: null, ...fields });

export interface Reviewer {
  user: User;
  reviewState: string;
  approvedAt: string | null;
  updatedAt: string | null;
}
export const asked = (who: string, reviewState = "UNREVIEWED", updatedAt: string | null = ago(60 * MINUTE)): Reviewer => ({
  user: user(who),
  reviewState,
  approvedAt: reviewState === "APPROVED" ? updatedAt : null,
  updatedAt,
});

export interface MergeRequest {
  kind: "MergeRequest";
  id: number;
  iid: number;
  project: string;
  title: string;
  description: string;
  descriptionHtml: string;
  state: string;
  draft: boolean;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  author: User;
  assignees: User[];
  reviewers: Reviewer[];
  approvedBy: User[];
  approved: boolean | null;
  labels: string[];
  // Comments and GitLab's own notes, oldest first.
  notes: Note[];
  awardEmoji: Award[];
  sourceBranch: string;
  targetBranch: string;
  diffHeadSha: string | null;
  sourceProjectId: number | null;
  targetProjectId: number;
  commits: { committedDate: string | null }[];
  headPipeline: Pipeline | { status: string; path?: string | null } | null;
  // GitLab's verdict and the rest it works out, as it says them.
  conflicts: boolean;
  detailedMergeStatus: string | null;
  divergedFromTargetBranch: boolean | null;
  shouldBeRebased: boolean | null;
  rebaseInProgress: boolean;
  mergeError: string | null;
  autoMergeEnabled: boolean;
  availableAutoMergeStrategies: string[];
  mergeTrainsCount: number | null;
  squashOnMerge: boolean;
  userPermissions: { canMerge: boolean; updateMergeRequest?: boolean; pushToSourceBranch?: boolean } | null;
  diffStatsSummary: { additions: number; deletions: number; fileCount: number } | null;
  resolvableDiscussionsCount: number;
  resolvedDiscussionsCount: number;
  // The issues of its project it closes, by number.
  closes: number[];
  mergeUser: User | null;
  closedBy: User | null;
  stateEvents: { state: string; created_at: string; user: { username: string } | null }[];
  versions: { created_at: string; head_commit_sha: string }[];
  // When a rebase that's under way ends.
  rebasedAt?: number;
}
export interface Issue {
  kind: "Issue";
  id: number;
  iid: number;
  project: string;
  title: string;
  description: string;
  descriptionHtml: string;
  state: string;
  type: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: User | null;
  movedTo: string | null;
  author: User;
  assignees: User[];
  labels: string[];
  notes: Note[];
  awardEmoji: Award[];
}
export interface Project {
  id: number;
  path: string;
  // Paths it had before, where it's found too.
  formerly: string[];
  archived: boolean;
  rootRef: string;
  labels: string[];
  members: { username: string; state: string; access_level: number }[];
  squashReadOnly: boolean;
  mergeTrains: boolean | null;
  createPipeline: boolean | null;
  // Where an issue takes one assignee.
  oneAssignee: boolean;
  // The most issues it lists in time; more takes too long.
  slow: number;
}
export interface Group {
  path: string;
  labels: string[];
  member: boolean;
  slow: number;
}
export interface Todo {
  // Whose it is.
  user: string;
  createdAt: string;
  action: string;
  state: string;
  target: MergeRequest | Issue;
}
// An error GitLab answers beside its data: what it leaves null, of a record (or a field of it), or a field wherever it's asked.
export interface Break {
  of?: object;
  field?: string;
  args?: Record<string, unknown>;
  hidden?: boolean;
  pathless?: boolean;
  // Null without a word; or only its REST answer fails.
  quiet?: boolean;
  rest?: boolean;
}
export interface Request {
  method: string;
  path: string;
  query?: Operation;
}
// How glab answers about a host it's signed in to, or tried to be.
export interface AuthStatus {
  host: string;
  state: string;
  user?: string;
  error?: string;
  token_source?: string;
  api_endpoint?: string;
}

// ---- GraphQL, as much of it as is asked ----

export interface Field {
  alias: string;
  name: string;
  args: Record<string, unknown>;
  selections: Selection[];
}
export type Selection = Field | { on: string; selections: Selection[] };
export interface Operation {
  mutation: boolean;
  selections: Selection[];
  // Variables declared and never used, and fragments defined and never spread, which GraphQL refuses.
  unused: string[];
  unusedFragments: string[];
}

export function parse(text: string, variables: Record<string, unknown> = {}): Operation {
  const tokens = (text.match(/\.\.\.|"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?|\w+|[{}()[\]:!$=]/g) ?? []).filter((token) => token !== ",");
  let at = 0;
  const next = () => tokens[at++];
  const peek = () => tokens[at];
  const used = new Set<string>();
  const declared: string[] = [];
  const value = (): unknown => {
    const token = next();
    if (token === "$") return (used.add(peek()), variables[next()]);
    if (token.startsWith('"')) return JSON.parse(token);
    if (/^-?\d/.test(token)) return Number(token);
    if (token === "[") {
      const list: unknown[] = [];
      while (peek() !== "]") list.push(value());
      return (next(), list);
    }
    if (token === "{") {
      const object: Record<string, unknown> = {};
      while (peek() !== "}") {
        const key = next();
        next();
        object[key] = value();
      }
      return (next(), object);
    }
    return token === "true" ? true : token === "false" ? false : token === "null" ? null : token;
  };
  const type = (): void => {
    if (next() === "[") {
      type();
      next();
    }
    if (peek() === "!") next();
  };
  const selections = (): Selection[] => {
    const found: Selection[] = [];
    next();
    while (peek() !== "}") {
      if (peek() === "...") {
        next();
        // A named fragment's spread is filled in once all of them are read.
        if (peek() !== "on") found.push({ on: `...${next()}`, selections: [] });
        else {
          next();
          found.push({ on: next(), selections: selections() });
        }
        continue;
      }
      let name = next();
      const alias = name;
      if (peek() === ":") {
        next();
        name = next();
      }
      const args: Record<string, unknown> = {};
      if (peek() === "(") {
        next();
        while (peek() !== ")") {
          const key = next();
          next();
          args[key] = value();
        }
        next();
      }
      found.push({ alias, name, args, selections: peek() === "{" ? selections() : [] });
    }
    next();
    return found;
  };
  const mutation = peek() === "mutation";
  if (peek() === "query" || mutation) next();
  if (/^\w/.test(peek())) next();
  if (peek() === "(") {
    next();
    while (peek() !== ")") {
      next();
      declared.push(next());
      next();
      type();
      if (peek() === "=") {
        next();
        value();
      }
    }
    next();
  }
  const operation = { mutation, selections: selections(), unused: [] as string[], unusedFragments: [] as string[] };
  const fragments = new Map<string, { on: string; selections: Selection[] }>();
  while (peek() === "fragment") {
    next();
    const name = next();
    next();
    fragments.set(name, { on: next(), selections: selections() });
  }
  const spread = new Set<string>();
  const expand = (list: Selection[]): Selection[] =>
    list.map((one) => {
      if ("name" in one) return { ...one, selections: expand(one.selections) };
      const named = one.on.startsWith("...") ? one.on.slice(3) : null;
      if (!named) return { on: one.on, selections: expand(one.selections) };
      const fragment = fragments.get(named);
      if (!fragment) throw new Error(`Fragment ${named} was used, but not defined`);
      spread.add(named);
      return { on: fragment.on, selections: expand(fragment.selections) };
    });
  operation.selections = expand(operation.selections);
  operation.unused = declared.filter((name) => !used.has(name));
  operation.unusedFragments = [...fragments.keys()].filter((name) => !spread.has(name));
  return operation;
}

// Every field asked, at any depth, with the type it's asked of.
export function fieldsOf(selections: Selection[], type = "Query"): { type: string; field: Field }[] {
  return selections.flatMap((one) => ("on" in one ? fieldsOf(one.selections, one.on) : [{ type, field: one }, ...fieldsOf(one.selections, one.name === "nodes" ? type : childType(type, one.name))]));
}
// Whether a request asks for `name`, with these arguments among its own.
export const asks = ({ query }: Request, name: string, args: Record<string, unknown> = {}) =>
  !!query && fieldsOf(query.selections).some(({ field }) => field.name === name && Object.entries(args).every(([key, value]) => JSON.stringify(field.args[key]) === JSON.stringify(value)));

const TYPES: Record<string, string> = {
  currentUser: "CurrentUser",
  authoredMergeRequests: "MergeRequest",
  reviewRequestedMergeRequests: "MergeRequest",
  mergeRequests: "MergeRequest",
  mergeRequest: "MergeRequest",
  issues: "Issue",
  issue: "Issue",
  workItems: "WorkItem",
  workItem: "WorkItem",
  project: "Project",
  projects: "Project",
  group: "Group",
  namespace: "Namespace",
  notes: "Note",
  author: "UserCore",
  mergeUser: "UserCore",
  closedBy: "UserCore",
  user: "UserCore",
  assignees: "UserCore",
  approvedBy: "UserCore",
  reviewers: "MergeRequestReviewer",
  mergeRequestInteraction: "UserMergeRequestInteraction",
  ciCdSettings: "ProjectCiCdSetting",
  headPipeline: "Pipeline",
  pipeline: "Pipeline",
  jobs: "CiJob",
  todos: "Todo",
  labels: "Label",
  awardEmoji: "AwardEmoji",
  workItemRelations: "WorkItemRelation",
  widgets: "WorkItemWidgetDevelopment",
  closingMergeRequests: "WorkItemClosingMergeRequest",
};
function childType(parent: string, name: string): string {
  if (name === "userPermissions") return parent === "MergeRequest" || parent === "Pipeline" ? `${parent}Permissions` : "ProjectPermissions";
  return TYPES[name] ?? `${parent}.${name}`;
}

// ---- The site ----

const gid = (kind: string, id: number) => `gid://gitlab/${kind}/${id}`;
const idOf = (id: unknown) => Number(/\/(\d+)$/.exec(String(id))?.[1]);
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const within = (path: string, group: string) => path.toLowerCase().startsWith(`${group.toLowerCase()}/`);
const sha = (n: number) => n.toString(16).padStart(40, "0");
const RUNNING = new Set(["RUNNING", "PENDING", "CREATED", "WAITING_FOR_RESOURCE", "PREPARING", "SCHEDULED"]);
// GitLab's own words for too many requests, as glab prints them.
export const tooMany = (retryAfter?: string) =>
  retryAfter ? `glab: HTTP 429 glab: rate limited by burst_traffic_per_user_free_plan, retry after ${retryAfter}` : "glab: HTTP 429 Too Many Requests\n";
// A refused REST request, as glab prints it.
export const refusal = (status: number, message: unknown): CliAnswer => ({ code: 1, stdout: JSON.stringify({ message }), stderr: `glab: ${JSON.stringify(message)} (HTTP ${status})` });

export function gitLab({ host = "gitlab.com", path = "group/app", now: dated = () => START }: { host?: string; path?: string; now?: () => number } = {}) {
  clock = dated;
  let ids = 0;
  const site = {
    host,
    // Where its pages are.
    origin: `https://${host}`,
    // Whom glab's token is for; null where it has none, and GitLab answers as to anyone.
    me: "me" as string | null,
    // Whom a request is answered for, where that's another than `me`.
    account: null as ((request: Request) => string | null) | null,
    scopes: ["api"] as string[] | null,
    projects: [] as Project[],
    groups: [] as Group[],
    mrs: [] as MergeRequest[],
    issues: [] as Issue[],
    todos: [] as Todo[],
    // An older GitLab's: fields ("Type.field") and arguments ("Type.field(argument)") it doesn't have, and the review states it knows.
    lacks: [] as string[],
    reviewStates: ["UNREVIEWED", "REVIEWED", "REQUESTED_CHANGES", "APPROVED", "UNAPPROVED", "REVIEW_STARTED"],
    breaks: [] as Break[],
    // Too many requests, said this way to each; every request answered so; a write refused so.
    limited: null as string | null,
    down: null as CliAnswer | null,
    refuses: null as ((request: Request) => CliAnswer | undefined) | null,
    // How long a rebase takes, and what it fails with.
    rebaseMs: 5_000,
    rebaseFails: null as string | null,
    // glab: whether it's there, its own host, what `auth status` says of each host where that isn't as this GitLab has it, what
    // it fails with whatever it's asked but its host, and how long it takes to answer.
    missing: false,
    configured: host,
    signIns: null as AuthStatus[] | null,
    broken: null as Error | CliAnswer | null,
    takesMs: 0,
    requests: [] as Request[],
  };

  const project = (at: string): Project => {
    const found = site.projects.find((one) => same(one.path, at) || one.formerly.some((old) => same(old, at)));
    if (found) return found;
    const made: Project = {
      id: ++ids,
      path: at,
      formerly: [],
      archived: false,
      rootRef: "main",
      labels: [],
      members: ["me", "bob", "carol"].map((username) => ({ username, state: "active", access_level: 30 })),
      squashReadOnly: false,
      mergeTrains: null,
      createPipeline: null,
      oneAssignee: false,
      slow: Infinity,
    };
    site.projects.push(made);
    return made;
  };
  const group = (at: string, fields: Partial<Group> = {}): Group => {
    const found = site.groups.find((one) => same(one.path, at));
    if (found) return Object.assign(found, fields);
    const made = { path: at, labels: [], member: true, slow: Infinity, ...fields };
    site.groups.push(made);
    return made;
  };
  const projectId = (of: string) => project(of).id;

  // A merge request of mine, opened five days ago, that GitLab says is approved and mergeable, unless `fields` say otherwise.
  const mr = (iid: number, fields: Partial<MergeRequest> = {}): MergeRequest => {
    const place = fields.project ?? path;
    const made: MergeRequest = {
      kind: "MergeRequest",
      id: ++ids,
      iid,
      project: place,
      title: `Change ${iid}`,
      description: "",
      descriptionHtml: "",
      state: "opened",
      draft: false,
      createdAt: ago(5 * DAY),
      updatedAt: ago(60 * MINUTE),
      mergedAt: null,
      closedAt: null,
      author: user(site.me ?? "me"),
      assignees: [],
      reviewers: [],
      approvedBy: [],
      approved: true,
      labels: [],
      notes: [],
      awardEmoji: [],
      sourceBranch: `b${iid}`,
      targetBranch: "main",
      diffHeadSha: sha(iid),
      sourceProjectId: projectId(place),
      targetProjectId: projectId(place),
      commits: [{ committedDate: ago(2 * DAY) }],
      headPipeline: { status: "SUCCESS" },
      conflicts: false,
      detailedMergeStatus: "MERGEABLE",
      divergedFromTargetBranch: false,
      shouldBeRebased: false,
      rebaseInProgress: false,
      mergeError: null,
      autoMergeEnabled: false,
      availableAutoMergeStrategies: [],
      mergeTrainsCount: null,
      squashOnMerge: false,
      userPermissions: { canMerge: true, updateMergeRequest: true, pushToSourceBranch: true },
      diffStatsSummary: null,
      resolvableDiscussionsCount: 0,
      resolvedDiscussionsCount: 0,
      closes: [],
      mergeUser: null,
      closedBy: null,
      stateEvents: [],
      versions: [],
      ...fields,
    };
    site.mrs.push(made);
    return made;
  };
  // An open issue, opened a day ago, unless `fields` say otherwise.
  const issue = (iid: number, fields: Partial<Issue> = {}): Issue => {
    const made: Issue = {
      kind: "Issue",
      id: ++ids,
      iid,
      project: path,
      title: `Issue ${iid}`,
      description: "",
      descriptionHtml: "",
      state: "opened",
      type: "ISSUE",
      createdAt: ago(DAY),
      updatedAt: ago(60 * MINUTE),
      closedAt: null,
      closedBy: null,
      movedTo: null,
      author: user("bob"),
      assignees: [],
      labels: [],
      notes: [],
      awardEmoji: [],
      ...fields,
    };
    project(made.project);
    site.issues.push(made);
    return made;
  };
  // A to-do of mine about it, done or not.
  const todo = (target: MergeRequest | Issue, fields: Partial<Todo> = {}): Todo => {
    const made = { user: site.me ?? "me", createdAt: ago(60 * MINUTE), action: "mentioned", state: "pending", target, ...fields };
    site.todos.push(made);
    return made;
  };
  // A pipeline that failed, with a job that failed.
  const pipeline = (fields: Partial<Pipeline> = {}): Pipeline => ({ id: ++ids, status: "FAILED", path: `/${path}/-/pipelines/${ids}`, retryable: true, mine: true, jobs: [job("test")], ...fields });

  // ---- What's asked of it ----

  const now = () => new Date().toISOString();
  const webUrl = (record: MergeRequest | Issue) => `${site.origin}/${record.project}/-/${record.kind === "MergeRequest" ? "merge_requests" : "issues"}/${record.iid}`;
  const placeOf = (at: string) => site.projects.find((one) => same(one.path, at) || one.formerly.some((old) => same(old, at))) ?? null;
  const of = <T extends MergeRequest | Issue>(list: T[], at: string, iid: number) => list.find((one) => placeOf(one.project) === placeOf(at) && one.iid === iid);
  const mrOf = (at: string, iid: number) => of(site.mrs, at, iid);
  const issueOf = (at: string, iid: number) => of(site.issues, at, iid);
  // A rebase under way ends when it's due.
  const settle = (one: MergeRequest) => {
    if (one.rebasedAt === undefined || Date.now() < one.rebasedAt) return;
    delete one.rebasedAt;
    one.rebaseInProgress = false;
    if (site.rebaseFails) return void (one.mergeError = site.rebaseFails);
    one.diffHeadSha = sha(++ids);
    one.versions.unshift({ created_at: now(), head_commit_sha: one.diffHeadSha });
    Object.assign(one, { divergedFromTargetBranch: false, shouldBeRebased: false, detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" }, updatedAt: now() });
  };

  const after = (value: string | null, since: unknown) => !since || (!!value && Date.parse(value) >= Date.parse(since as string));
  const sorted = <T extends object>(list: T[], sort: unknown) => {
    const by = { UPDATED_DESC: "updatedAt", MERGED_AT_DESC: "mergedAt", CREATED_DESC: "createdAt", CLOSED_AT_DESC: "closedAt" }[String(sort)] as keyof T | undefined;
    return by ? list.toSorted((a, b) => String(b[by] ?? "").localeCompare(String(a[by] ?? ""))) : list;
  };
  const inState = (state: string, asked: unknown) => !asked || asked === "all" || state === asked;
  const mrsBy = (list: MergeRequest[], args: Record<string, unknown>) =>
    sorted(
      list.filter((one) => (settle(one), inState(one.state, args.state) && after(one.updatedAt, args.updatedAfter) && after(one.mergedAt, args.mergedAfter))),
      args.sort,
    );
  const assigned = (one: Issue, args: Record<string, unknown>, me: string | null) => {
    const names = args.assigneeUsernames as string[] | undefined;
    const wildcard = args.assigneeWildcardId;
    return (
      (!names || names.some((name) => one.assignees.some(({ username }) => same(username, name)))) &&
      (wildcard !== "NONE" || one.assignees.length === 0) &&
      (wildcard !== "ANY" || one.assignees.length > 0) &&
      (wildcard !== "ME" || one.assignees.some(({ username }) => same(username, me)))
    );
  };
  const issuesBy = (list: Issue[], args: Record<string, unknown>, me: string | null) =>
    sorted(
      list.filter((one) => inState(one.state, args.state) && after(one.closedAt, args.closedAfter) && assigned(one, args, me) && (!args.iids || (args.iids as string[]).includes(String(one.iid)))),
      args.sort,
    );
  // Where it's slow, asked for more issues than it lists in time.
  const tooLong = (place: { slow: number }, args: Record<string, unknown>) => Number(args.first ?? 0) > place.slow;

  type Resolve = (parent: never, args: Record<string, unknown>, me: string | null) => unknown;
  const issueFields: Record<string, Resolve> = {
    id: (one: Issue) => gid("Issue", one.id),
    iid: (one: Issue) => String(one.iid),
    webUrl,
    reference: (one: Issue) => `${one.project}#${one.iid}`,
    project: (one: Issue) => project(one.project),
    labels: (one: Issue) => one.labels.map((title) => ({ title })),
    moved: (one: Issue) => !!one.movedTo,
    notes: (one: Issue, args) => notesOf(one, args),
  };
  const notesOf = (one: MergeRequest | Issue, { filter }: Record<string, unknown>) =>
    one.notes.filter(({ system }) => (filter === "ONLY_COMMENTS" ? !system : filter === "ONLY_ACTIVITY" ? system : true));
  const labelsOf = (places: { labels: string[] }[], { searchTerm }: Record<string, unknown>) =>
    [...new Set(places.flatMap(({ labels }) => labels))].filter((title) => !searchTerm || title.includes(searchTerm as string)).map((title) => ({ title }));
  const ancestors = (at: string) => site.groups.filter((one) => within(at, one.path) || same(one.path, at));

  const RESOLVE: Record<string, Record<string, Resolve>> = {
    Query: {
      currentUser: (_, _args, me) => me && { ...user(me), webUrl: `${site.origin}/${me}` },
      mergeRequest: (_, { id }) => site.mrs.find((one) => one.id === idOf(id)) ?? null,
      issue: (_, { id }) => site.issues.find((one) => one.id === idOf(id)) ?? null,
      issues: (_, args, me) => issuesBy(site.issues, args, me),
      mergeRequests: (_, args) =>
        mrsBy(
          site.mrs.filter((one) => (args.approvedBy as string[]).some((name) => one.approvedBy.some(({ username }) => same(username, name)))),
          args,
        ),
      project: (_, { fullPath }) => placeOf(String(fullPath)),
      group: (_, { fullPath }) => site.groups.find((one) => same(one.path, String(fullPath))) ?? null,
    },
    CurrentUser: {
      authoredMergeRequests: (mine: User, args) =>
        mrsBy(
          site.mrs.filter((one) => same(one.author.username, mine.username)),
          args,
        ),
      reviewRequestedMergeRequests: (mine: User, args) =>
        mrsBy(
          site.mrs.filter(({ reviewers }) => reviewers.some((one) => same(one.user.username, mine.username) && (!args.reviewStates || (args.reviewStates as string[]).includes(one.reviewState)))),
          args,
        ),
      todos: (mine: User, { action, state, type, first }) =>
        sorted(
          site.todos.filter(
            (one) =>
              same(one.user, mine.username) && (action as string[]).includes(one.action) && (state as string[]).includes(one.state) && (type as string[]).includes(one.target.kind.toUpperCase()),
          ),
          "CREATED_DESC",
        ).slice(0, Number(first)),
      workItems: (mine: User, args) => issuesBy(site.issues, args, mine.username),
      namespace: (mine: User) => ({ projects: site.projects.filter((one) => within(one.path, mine.username)) }),
    },
    MergeRequest: {
      id: (one: MergeRequest) => gid("MergeRequest", one.id),
      iid: (one: MergeRequest) => String(one.iid),
      webUrl,
      project: (one: MergeRequest) => project(one.project),
      notes: (one: MergeRequest, args) => notesOf(one, args),
      labels: (one: MergeRequest) => one.labels.map((title) => ({ title })),
      workItemRelations: (one: MergeRequest) => one.closes.flatMap((iid) => issueOf(one.project, iid) ?? []).map((workItem) => ({ workItem })),
      headPipeline: (one: MergeRequest) => (settle(one), one.headPipeline),
      rebaseInProgress: (one: MergeRequest) => (settle(one), one.rebaseInProgress),
    },
    MergeRequestReviewer: {
      id: (one: Reviewer) => gid("User", one.user.id),
      username: (one: Reviewer) => one.user.username,
      avatarUrl: (one: Reviewer) => one.user.avatarUrl,
      bot: (one: Reviewer) => one.user.bot,
      mergeRequestInteraction: (one: Reviewer) => one,
    },
    UserCore: { id: (one: User) => gid("User", one.id) },
    Issue: issueFields,
    WorkItem: {
      ...issueFields,
      id: (one: Issue) => gid("WorkItem", one.id),
      state: (one: Issue) => one.state.replace("opened", "OPEN").replace("closed", "CLOSED"),
      movedToWorkItemUrl: (one: Issue) => one.movedTo,
      widgets: (one: Issue) => [
        { closingMergeRequests: site.mrs.filter((mr) => project(mr.project) === project(one.project) && mr.closes.includes(one.iid)).map((mergeRequest) => ({ mergeRequest })) },
      ],
    },
    Project: {
      id: (one: Project) => gid("Project", one.id),
      fullPath: (one: Project) => one.path,
      repository: (one: Project) => ({ rootRef: one.rootRef }),
      ciCdSettings: (one: Project) => (one.mergeTrains === null ? null : { mergeTrainsEnabled: one.mergeTrains }),
      userPermissions: (one: Project) => (one.createPipeline === null ? null : { createPipeline: one.createPipeline }),
      issues: (one: Project, args, me) =>
        tooLong(one, args)
          ? Symbol.for("slow")
          : issuesBy(
              site.issues.filter((issue) => project(issue.project) === one),
              args,
              me,
            ),
      labels: (one: Project, args) => labelsOf([one, ...(args.includeAncestorGroups ? ancestors(one.path) : [])], args),
      mergeRequest: (one: Project, { iid }) => mrOf(one.path, Number(iid)) ?? null,
      issue: (one: Project, { iid }) => issueOf(one.path, Number(iid)) ?? null,
      workItems: (one: Project, args, me) =>
        issuesBy(
          site.issues.filter((issue) => project(issue.project) === one),
          args,
          me,
        ),
    },
    Group: {
      issues: (one: Group, args, me) =>
        tooLong(one, args)
          ? Symbol.for("slow")
          : issuesBy(
              site.issues.filter((issue) => (args.includeSubgroups ? within(issue.project, one.path) : same(issue.project.split("/").slice(0, -1).join("/"), one.path))),
              args,
              me,
            ),
      labels: (one: Group, args) =>
        labelsOf([one, ...(args.includeAncestorGroups ? ancestors(one.path) : []), ...(args.includeDescendantGroups ? site.groups.filter((other) => within(other.path, one.path)) : [])], args),
    },
    Pipeline: {
      id: (one: Pipeline) => gid("Ci::Pipeline", one.id),
      userPermissions: (one: Pipeline) => ({ updatePipeline: one.mine }),
      jobs: (one: Pipeline, { statuses, retried }) =>
        (one.jobs ?? []).filter((each) => (!statuses || (statuses as string[]).includes(each.status)) && (retried === undefined || each.retried === retried)),
    },
    CiJob: { id: (one: Job) => gid("Ci::Build", one.id) },
    Note: { id: (one: Note) => gid("Note", one.id), url: (one: Note) => `${site.origin}/note_${one.id}` },
  };

  // ---- Answering a query ----

  interface Run {
    me: string | null;
    errors: { message: string; path?: (string | number)[] }[];
    slow: boolean;
  }
  const broken = (run: Run, value: unknown, path: (string | number)[], parent?: unknown, field?: Field) => {
    const found = site.breaks.find((one) =>
      one.rest
        ? false
        : field
          ? one.field === field.name && (one.of === undefined || one.of === parent) && Object.entries(one.args ?? {}).every(([key, at]) => field.args[key] === at)
          : one.of !== undefined && one.of === value && one.field === undefined,
    );
    if (!found) return false;
    if (!found.quiet) run.errors.push({ message: found.hidden ? HIDDEN : "Request timed out", ...(found.pathless ? {} : { path }) });
    return true;
  };
  const shape = (run: Run, value: unknown, type: string, field: Field, path: (string | number)[]): unknown => {
    if (value === null || value === undefined) return null;
    if (value === Symbol.for("slow")) return ((run.slow = true), null);
    if (broken(run, value, path)) return null;
    if (Array.isArray(value)) {
      const { first, last } = field.args;
      const list = first !== undefined ? value.slice(0, Number(first)) : last !== undefined ? value.slice(-Number(last)) : value;
      const item = (one: unknown, selections: Selection[], at: (string | number)[]) => (broken(run, one, at) ? null : selections.length ? object(run, one, type, selections, at) : one);
      const nodes = field.selections.find((one): one is Field => "name" in one && one.name === "nodes");
      if (!nodes) return list.map((one, n) => item(one, field.selections, [...path, n]));
      const connection: Record<string, unknown> = {};
      for (const one of field.selections as Field[])
        connection[one.alias] =
          one.name === "nodes" ? list.map((each, n) => item(each, one.selections, [...path, one.alias, n])) : { hasPreviousPage: list.length < value.length && last !== undefined };
      return connection;
    }
    return field.selections.length ? object(run, value, type, field.selections, path) : value;
  };
  const object = (run: Run, record: unknown, type: string, selections: Selection[], path: (string | number)[]): Record<string, unknown> => {
    // An issue asked as a work item is one; what a to-do is about is what it is.
    const kind = (record as { kind?: string }).kind;
    const own = kind && type !== "WorkItem" ? kind : type;
    // What's asked twice under one name is asked once, with all that's asked of it.
    const asked = new Map<string, Field>();
    for (const one of selections.flatMap((each) => ("on" in each ? (each.on === own ? each.selections : []) : [each])) as Field[]) {
      const before = asked.get(one.alias);
      asked.set(one.alias, before ? { ...before, selections: [...before.selections, ...one.selections] } : one);
    }
    const out: Record<string, unknown> = {};
    for (const one of asked.values()) {
      if (one.name === "__typename") {
        out[one.alias] = own;
        continue;
      }
      const at = [...path, one.alias];
      const resolve = RESOLVE[own]?.[one.name];
      const value = resolve ? resolve(record as never, one.args, run.me) : (record as Record<string, unknown>)[one.name];
      out[one.alias] = broken(run, value, at, record, one) ? null : shape(run, value ?? null, childType(own, one.name), one, at);
    }
    return out;
  };

  // What an older GitLab refuses of a query, in graphql-ruby's words.
  function refused(operation: Operation): string[] {
    const errors = operation.unused.map((name) => `Variable $${name} is declared by anonymous query but not used`);
    for (const { type, field } of fieldsOf(operation.selections)) {
      if (site.lacks.includes(`${type}.${field.name}`)) errors.push(`Field '${field.name}' doesn't exist on type '${type}'`);
      for (const argument of Object.keys(field.args)) if (site.lacks.includes(`${type}.${field.name}(${argument})`)) errors.push(`Field '${field.name}' doesn't accept argument '${argument}'`);
      const states = field.args.reviewStates as string[] | undefined;
      if (states?.some((state) => !site.reviewStates.includes(state)))
        errors.push(`Argument 'reviewStates' on Field '${field.name}' has an invalid value ([${states.join(", ")}]). Expected type '[MergeRequestReviewState!]'.`);
    }
    return errors;
  }

  // ---- Writes ----

  const signedOut = () => !site.me;
  const readOnly = () => !!site.scopes && site.scopes.includes("read_api") && !site.scopes.includes("api");
  const json = (body: unknown, code = 0): CliAnswer => ({ code, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "" });
  const restOf = (one: MergeRequest) => ({
    iid: one.iid,
    state: one.state,
    draft: one.draft,
    sha: one.diffHeadSha,
    detailed_merge_status: one.detailedMergeStatus?.toLowerCase(),
    merge_error: one.mergeError,
    rebase_in_progress: one.rebaseInProgress,
    diverged_commits_count: one.divergedFromTargetBranch ? 3 : 0,
    merge_when_pipeline_succeeds: one.autoMergeEnabled,
    merge_user: one.mergeUser && { username: one.mergeUser.username },
    closed_by: one.closedBy && { username: one.closedBy.username, avatar_url: one.closedBy.avatarUrl },
  });
  const turn = (one: MergeRequest | Issue, event: string) => {
    const state = event === "close" ? "closed" : "opened";
    Object.assign(one, { state, updatedAt: now(), closedAt: state === "closed" ? now() : null, closedBy: state === "closed" ? user(site.me!) : null });
    if (one.kind === "MergeRequest") one.stateEvents.push({ state: event === "close" ? "closed" : "reopened", created_at: now(), user: { username: site.me! } });
  };

  // A REST write, done as GitLab would.
  function write(method: string, rest: string, body: Record<string, unknown>): CliAnswer {
    const [, of, kind, number, part] = /^projects\/([^/]+)\/(merge_requests|issues)\/(\d+)(?:\/(\w+))?$/.exec(rest) ?? [];
    const place = of && (/^\d+$/.test(of) ? site.projects.find(({ id }) => id === Number(of)) : placeOf(decodeURIComponent(of)));
    const found = place ? (kind === "issues" ? issueOf(place.path, Number(number)) : mrOf(place.path, Number(number))) : undefined;
    if (!found) return refusal(404, "404 Not found");
    if (part === "notes" && method === "POST") return json((found.notes.push(note(site.me, body.body as string, { createdAt: now() })), found.notes.at(-1)));
    if (!part && method === "PUT" && body.state_event) return (turn(found, body.state_event as string), json(found.kind === "MergeRequest" ? restOf(found) : { state: found.state }));
    if (found.kind !== "MergeRequest") return refusal(404, "404 Not found");
    settle(found);
    if (part === "rebase" && method === "PUT") {
      Object.assign(found, { rebaseInProgress: true, rebasedAt: Date.now() + site.rebaseMs });
      return json({ rebase_in_progress: true });
    }
    if (part === "cancel_merge_when_pipeline_succeeds" && method === "POST") return ((found.autoMergeEnabled = false), json(restOf(found)));
    if (part === "merge" && method === "PUT") {
      if (found.state !== "opened") return refusal(405, "405 Method Not Allowed");
      if (body.sha !== undefined && body.sha !== found.diffHeadSha) return refusal(409, `SHA does not match HEAD of source branch: ${found.diffHeadSha}`);
      const running = !!found.headPipeline && RUNNING.has(found.headPipeline.status);
      if ((body.auto_merge || body.merge_when_pipeline_succeeds) && running && found.availableAutoMergeStrategies.length) return ((found.autoMergeEnabled = true), json(restOf(found)));
      if (found.draft || found.detailedMergeStatus !== "MERGEABLE") return refusal(405, "405 Method Not Allowed");
      Object.assign(found, { state: "merged", mergedAt: now(), updatedAt: now(), mergeUser: user(site.me!) });
      return json(restOf(found));
    }
    return refusal(404, "404 Not found");
  }

  // A mutation's fields, each done as GitLab would, answered with what's asked of its payload.
  function mutate(run: Run, operation: Operation): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    for (const field of operation.selections as Field[]) {
      const input = field.args.input as Record<string, unknown>;
      const one = input.projectPath ? mrOf(input.projectPath as string, Number(input.iid)) : undefined;
      const errors: string[] = [];
      let payload: Record<string, unknown> = { errors };
      const names = (input.reviewerUsernames ?? input.assigneeUsernames) as string[] | undefined;
      if (field.name === "mergeRequestSetDraft" && one) {
        one.draft = !!input.draft;
        if (one.draft) one.detailedMergeStatus = "DRAFT_STATUS";
        else if (one.detailedMergeStatus === "DRAFT_STATUS") one.detailedMergeStatus = "MERGEABLE";
        payload = { errors, mergeRequest: one };
      } else if (field.name === "mergeRequestSetReviewers" && one && names) {
        const members = project(one.project).members.map(({ username }) => username);
        const listed = (name: string) => one.reviewers.some((each) => same(each.user.username, name));
        if (input.operationMode === "REMOVE") one.reviewers = one.reviewers.filter((each) => !names.some((name) => same(name, each.user.username)));
        else for (const name of names.filter((each) => members.some((member) => same(member, each)) && !listed(each))) one.reviewers.push(asked(name, "UNREVIEWED", now()));
        payload = { errors, mergeRequest: one };
      } else if (field.name === "mergeRequestReviewerRereview" && one) {
        const again = one.reviewers.find((each) => each.user.id === idOf(input.userId));
        if (again) Object.assign(again, { reviewState: "UNREVIEWED", updatedAt: now() });
        else errors.push("Reviewer not found");
      } else if (field.name === "issueSetAssignees" && names) {
        const issue = issueOf(String(input.projectPath), Number(input.iid));
        if (!issue) {
          data[field.alias] = null;
          run.errors.push({ message: HIDDEN, path: [field.alias] });
          continue;
        }
        const others = issue.assignees.filter(({ username }) => !names.some((name) => same(name, username)));
        if (input.operationMode === "REMOVE") issue.assignees = others;
        else if (!(project(issue.project).oneAssignee && others.length)) issue.assignees = [...(input.operationMode === "APPEND" ? others : []), ...names.map((name) => user(name))];
        payload = { errors, issue };
      } else if (field.name === "pipelineRetry") {
        const head = site.mrs.find((each) => (each.headPipeline as Pipeline | null)?.id === idOf(input.id))?.headPipeline as Pipeline | undefined;
        if (!head) errors.push("Pipeline not found");
        else {
          const again = head.jobs.filter(({ status, retried }) => !retried && (status === "FAILED" || status === "CANCELED"));
          for (const each of again) each.retried = true;
          head.jobs.push(...again.map(({ name, allowFailure, webPath }) => job(name, "PENDING", { allowFailure, webPath })));
          head.status = "RUNNING";
          payload = { errors, pipeline: head };
        }
      } else if (field.name === "awardEmojiAdd" || field.name === "awardEmojiRemove") {
        const id = idOf(input.awardableId);
        const on = /\/Note\//.test(String(input.awardableId))
          ? [...site.mrs, ...site.issues].flatMap(({ notes }) => notes).find((each) => each.id === id)
          : [...site.mrs, ...site.issues].find((each) => each.id === id && String(input.awardableId).includes(each.kind));
        const award = on?.awardEmoji.find((each) => each.name === input.name && same(each.user.username, site.me));
        if (!on) errors.push("Awardable not found");
        else if (field.name === "awardEmojiAdd") {
          if (award) errors.push("Name has already been taken");
          else on.awardEmoji.push({ user: user(site.me!), name: String(input.name) });
        } else if (!award) errors.push(`User has not awarded emoji of type ${String(input.name)} on the awardable`);
        else on.awardEmoji = on.awardEmoji.filter((each) => each !== award);
      } else {
        data[field.alias] = null;
        run.errors.push({ message: HIDDEN, path: [field.alias] });
        continue;
      }
      data[field.alias] = object(run, payload, field.name, field.selections, [field.alias]);
    }
    return data;
  }

  // ---- glab ----

  // What glab answers to `args`, at once.
  function answering(args: string[], input = ""): CliAnswer {
    if (args[0] === "config") return json(`${site.configured}\n`);
    if (site.broken instanceof Error) throw site.broken;
    if (site.broken) return site.broken;
    const at = args.indexOf("--hostname");
    const asked = at < 0 ? null : args[at + 1];
    if (args[0] === "auth") {
      if (site.limited) return { code: 1, stdout: "", stderr: site.limited };
      // As this GitLab has it, unless said otherwise.
      const own: AuthStatus[] = asked === host && site.me ? [{ host, state: "success", user: site.me, token_source: "keyring", api_endpoint: `https://${host}/api/v4/` }] : [];
      const found = site.signIns?.filter((one) => one.host === asked) ?? own;
      if (!found.length) return json({ error: { message: "not authenticated with glab; run `glab auth login` to authenticate" } }, 1);
      return json({ hosts: found }, found.every(({ state }) => state === "success") ? 0 : 1);
    }
    if (args[0] !== "api" || !asked) throw new Error(`Not asked of a host: ${args.join(" ")}`);
    if (asked !== site.host) return { code: 1, stdout: "", stderr: `glab: dial tcp: lookup ${asked}: no such host` };
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    const graphql = args[1] === "graphql";
    const body = input ? (JSON.parse(input) as Record<string, unknown>) : {};
    const operation = graphql ? parse(String(body.query), (body.variables ?? {}) as Record<string, unknown>) : undefined;
    const request: Request = { method: operation?.mutation ? "POST" : method, path: graphql ? "graphql" : args.at(-1)!, query: operation };
    site.requests.push(request);
    if (site.limited) return { code: 1, stdout: "", stderr: site.limited };
    if (site.down) return site.down;
    const writes = request.method !== "GET";
    const refused = writes ? site.refuses?.(request) : undefined;
    if (refused) return refused;
    const me = site.account ? site.account(request) : site.me;
    if (writes && !me) return refusal(401, "401 Unauthorized");
    if (writes && readOnly())
      return operation
        ? json({ errors: [{ message: HIDDEN }] }, 1)
        : {
            code: 1,
            stdout: JSON.stringify({ error: "insufficient_scope", error_description: "The request requires higher privileges than provided by the access token." }),
            stderr: "glab: insufficient_scope (HTTP 403)",
          };
    if (operation) return query(operation, me);
    return rest(method, request.path, body);
  }

  function query(operation: Operation, me: string | null): CliAnswer {
    const errors = refused(operation);
    if (errors.length) return json({ errors: errors.map((message) => ({ message })) }, 1);
    const run: Run = { me, errors: [], slow: false };
    const data = operation.mutation ? mutate(run, operation) : object(run, {}, "Query", operation.selections, []);
    if (run.slow) return json({ errors: [{ message: "Request timed out. Please try a less complex query or a smaller set of records." }] }, 1);
    return json({ data, ...(run.errors.length ? { errors: run.errors } : {}) });
  }

  function rest(method: string, asked: string, body: Record<string, unknown>): CliAnswer {
    const [rest, search = ""] = asked.split("?");
    const params = new URLSearchParams(search);
    if (method !== "GET") return write(method, rest, body);
    if (signedOut()) return refusal(401, "401 Unauthorized");
    if (rest === "personal_access_tokens/self") return site.scopes ? json({ scopes: site.scopes }) : refusal(404, "404 Not Found");
    if (rest === "groups") return json(site.groups.filter(({ member }) => member && Number(params.get("min_access_level") ?? 0) <= 30).map(({ path: full_path }) => ({ full_path })));
    const place = /^(groups|projects)\/([^/]+)$/.exec(rest);
    if (place) {
      const name = decodeURIComponent(place[2]);
      const found = place[1] === "groups" ? site.groups.find((one) => same(one.path, name)) : placeOf(name);
      return found ? json(place[1] === "groups" ? { full_path: found.path } : { path_with_namespace: found.path }) : refusal(404, "404 Not Found");
    }
    const trace = /^projects\/(.+)\/jobs\/(\d+)\/trace$/.exec(rest);
    if (trace) {
      const found = site.mrs.flatMap(({ headPipeline }) => (headPipeline as Pipeline | null)?.jobs ?? []).find(({ id }) => id === Number(trace[2]));
      return found?.trace !== undefined ? json(found.trace) : refusal(404, "404 Not Found");
    }
    const members = /^projects\/([^/]+)\/members\/all$/.exec(rest);
    if (members) {
      const found = placeOf(decodeURIComponent(members[1]));
      return found ? json(found.members.map((one) => ({ ...one, avatar_url: null }))) : refusal(404, "404 Not Found");
    }
    const one = /^projects\/([^/]+)\/merge_requests\/(\d+)(?:\/(\w+))?$/.exec(rest);
    const at = one && (/^\d+$/.test(one[1]) ? site.projects.find(({ id }) => id === Number(one[1])) : placeOf(decodeURIComponent(one[1])));
    const found = at ? mrOf(at.path, Number(one[2])) : undefined;
    if (!found) return refusal(404, "404 Not Found");
    if (site.breaks.some(({ of, field }) => of === found && !field)) return refusal(500, "500 Internal Server Error");
    settle(found);
    if (!one![3]) return json(restOf(found));
    if (one![3] === "resource_state_events") return json(found.stateEvents);
    if (one![3] === "versions") return json(found.versions);
    return refusal(404, "404 Not Found");
  }

  const run: RunGlab = async (args, { input, timeoutMs }) => {
    if (site.missing) throw new NoGlab();
    if (site.takesMs && args[0] !== "config") {
      await new Promise((resolve) => setTimeout(resolve, Math.min(site.takesMs, timeoutMs)));
      if (site.takesMs > timeoutMs) throw new NoAnswer("GitLab", timeoutMs);
    }
    return answering(args, input);
  };

  const writes = () => site.requests.filter(({ method }) => method !== "GET");
  return Object.assign(site, { run, answering, project, group, mr, issue, todo, pipeline, writes, webUrl });
}
export type GitLab = ReturnType<typeof gitLab>;
