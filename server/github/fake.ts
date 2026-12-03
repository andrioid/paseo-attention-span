import { EventEmitter } from "node:events";
import type { GithubColor } from "../../shared/attention";
import type { CliAnswer } from "../cli";
import { type Field, type Operation, parse, type Selection } from "../gitlab/fake";
import { MINUTE, START } from "../test-harness";

// A made-up GitHub and gh, for tests. It holds what a GitHub has (repositories, orgs and their teams, people, pull requests,
// issues, projects), answers `gh api graphql` by what a query asks (search by its qualifiers, filtered from what it has),
// the REST calls and gh commands Attention Span makes, and is changed by what's written to it. Only what tests use is modelled.

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const SHOP = "acme/shop";
export const SAML = "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.";
export const TIMEOUT = "Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug.";
export const SCOPE =
  "Your token has not been granted the required scopes to execute this query. The 'id' field requires one of the following scopes: ['read:project'], but your token has only been granted the: ['repo', 'read:org'] scopes.";

export interface Account {
  __typename: "User" | "Bot" | "Organization" | "Mannequin";
  login: string;
  avatarUrl: string;
}
export interface Comment {
  kind: "IssueComment" | "PullRequestReviewComment";
  id: string;
  author: string | null;
  body: string;
  createdAt: string;
  // Who reacted with what, as GitHub's contents.
  reactions: { login: string; content: string }[];
  // GitHub's rendering of it, where a test says it as GitHub renders it; otherwise the fake's own.
  html?: string;
}
export interface Thread {
  kind: "Thread";
  isResolved: boolean;
  path: string;
  line: number | null;
  comments: Comment[];
}
export interface Review {
  kind: "Review";
  author: string | null;
  state: string;
  body: string;
  submittedAt: string | null;
  commit: string | null;
}
export interface Check {
  // A check run, or a commit status.
  kind: "CheckRun" | "StatusContext";
  name: string;
  // A check run's; a status has its state.
  status: string;
  conclusion: string | null;
  state: string;
  required: boolean;
  // The workflow run a check run is of.
  run: number | null;
}
export interface Commit {
  kind: "Commit";
  oid: string;
  committedDate: string;
  checks: Check[];
}
export interface Event {
  type: "ClosedEvent" | "ReopenedEvent" | "AssignedEvent" | "UnassignedEvent" | "MergedEvent";
  createdAt: string;
  actor: string | null;
  assignee?: string | null;
}
export interface PullRequest {
  kind: "PullRequest";
  id: string;
  number: number;
  repo: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  mergedBy: string | null;
  // How it was merged, when it was.
  mergedWith: string | null;
  author: string | null;
  assignees: string[];
  labels: string[];
  baseRefName: string;
  headRefName: string;
  isCrossRepository: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  // GitHub's own word on merging, where it isn't worked out from the rest.
  mergeStateStatus?: string;
  // GitHub's review decision, where it isn't worked out from the reviews; null where the repo requires none.
  decision?: string | null;
  autoMerge: { enabledAt: string; method: string } | null;
  // The issues of its repository it closes, by number.
  closes: number[];
  reactions: { login: string; content: string }[];
  // Oldest first; the last is its head.
  commits: Commit[];
  // People by login, teams as "org/slug".
  reviewRequests: { reviewer: string }[];
  reviews: Review[];
  threads: Thread[];
  comments: Comment[];
  events: Event[];
  // Commits its head is behind its base.
  behind: number;
  size: { additions: number; deletions: number; changedFiles: number };
  // Whom GitHub suggests to review it.
  suggested: string[];
}
export interface Issue {
  kind: "Issue";
  id: string;
  number: number;
  repo: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  author: string | null;
  assignees: string[];
  labels: string[];
  type: string | null;
  // The org's issue fields: name -> option.
  fields: Record<string, string>;
  comments: Comment[];
  events: Event[];
  reactions: { login: string; content: string }[];
  // Where it is on project boards, by the board's id.
  items: { board: string; status?: string; archived?: boolean }[];
}
export interface Repo {
  kind: "Repository";
  nameWithOwner: string;
  isFork: boolean;
  archived: boolean;
  defaultBranch: string;
  squashMergeAllowed: boolean;
  mergeCommitAllowed: boolean;
  autoMergeAllowed: boolean;
  // Hidden from my token by its org's SSO.
  saml: boolean;
  // Branches gone, though a pull request still names them.
  deleted: string[];
}
export interface Org {
  kind: "Organization";
  login: string;
  members: string[];
  // Its single-select issue fields, options in its order.
  fields: { name: string; options: { name: string; color?: GithubColor }[] }[];
  // Teams by slug, with their members.
  teams: Record<string, string[]>;
  saml: boolean;
}
export interface Board {
  kind: "ProjectV2";
  id: string;
  title: string;
  closed: boolean;
  owner: string;
  statuses: { name: string; color: GithubColor }[];
  // One my token can't see, like one in an org that enforces SSO.
  hidden: boolean;
}
export interface Run {
  id: number;
  repo: string;
  attempt: number;
  log: string;
}

// What was asked: gh's arguments, and of a GraphQL request what it asks and the searches it carries.
export interface Request {
  args: string[];
  operation?: Operation;
  searches: string[];
}
// An error GitHub answers beside its data: what it leaves null, of a record (or a place beneath it, by its path in the answer
// from there), or a field wherever it's asked, with an error of `type` at that place, or `beneath` it; `pathless` says no
// place, `quiet` none at all, `kept` leaves the data be. Without either, one about the whole request, which with `whole`
// answers no data. Only in requests `asked`, if said.
export interface Break {
  of?: object;
  at?: string;
  field?: string;
  beneath?: (string | number)[];
  type?: string;
  message?: string;
  pathless?: boolean;
  quiet?: boolean;
  kept?: boolean;
  whole?: boolean;
  asked?: (request: Request) => boolean;
}

// ---- Asking ----

// Whether a request carries a search with all of these qualifiers.
export const searching = ({ searches }: Request, ...words: string[]) => searches.some((search) => words.every((word) => search.split(" ").includes(word)));
// Every field a request asks, at any depth.
function fieldsIn(selections: Selection[]): Field[] {
  return selections.flatMap((one) => ("name" in one ? [one, ...fieldsIn(one.selections)] : fieldsIn(one.selections)));
}
// Whether a GraphQL request asks for `name`.
export const asks = ({ operation }: Request, name: string) => !!operation && fieldsIn(operation.selections).some((field) => field.name === name);
// A lookup, not a search: what's asked of `kind` records by id or number.
export const looksUp = (request: Request, name: string) => !!request.operation && request.searches.length === 0 && asks(request, name);
// Whether a GraphQL request asks for these fields and no others.
export const asksOnly = ({ operation }: Request, ...names: string[]) => !!operation && fieldsIn(operation.selections).every((field) => names.includes(field.name));

// gh as a child process, answering with `answer` at once, later, or (null) never. `kill` ends one never answered.
export function child(args: string[], answer: (args: string[], input: string) => CliAnswer | Promise<CliAnswer | null> | null) {
  const made = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    killed: false,
    kill: () => void (made.killed = true),
    stdin: Object.assign(new EventEmitter(), { end: (input = "") => void reply(input) }),
  });
  const say = (said: CliAnswer | null) => {
    if (!said || made.killed) return;
    if (said.stdout) made.stdout.emit("data", Buffer.from(said.stdout));
    if (said.stderr) made.stderr.emit("data", Buffer.from(said.stderr));
    made.emit("close", said.code);
  };
  const reply = async (input: string) => {
    const said = answer(args, input);
    say(said instanceof Promise ? await said : said);
  };
  return made;
}

// ---- The site ----

const IMPLEMENTS: Record<string, string[]> = {
  User: ["Actor", "RequestedReviewer", "Node"],
  Viewer: ["User", "Actor"],
  Bot: ["Actor", "RequestedReviewer", "Node"],
  Mannequin: ["Actor", "RequestedReviewer"],
  Organization: ["Actor"],
  Team: ["RequestedReviewer"],
  IssueComment: ["Comment"],
  PullRequestReviewComment: ["Comment"],
  IssueFieldSingleSelect: ["IssueFieldCommon"],
};
const typeOf = (value: unknown): string | undefined => (value as { __typename?: string; kind?: string } | null)?.__typename ?? (value as { kind?: string } | null)?.kind;
const fits = (type: string | undefined, on: string) => !!type && (type === on || (IMPLEMENTS[type] ?? []).includes(on));
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const ownerOf = (repo: string) => repo.split("/")[0];
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "CANCELLED", "ACTION_REQUIRED"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const ITEM_TYPES: Record<string, Event["type"]> = {
  CLOSED_EVENT: "ClosedEvent",
  REOPENED_EVENT: "ReopenedEvent",
  ASSIGNED_EVENT: "AssignedEvent",
  UNASSIGNED_EVENT: "UnassignedEvent",
  MERGED_EVENT: "MergedEvent",
};
// GitHub works out merge states for at most this many pull requests a request, and says BLOCKED for all past it.
const MERGE_STATES = 5;

const pending = (check: Check) => (check.kind === "StatusContext" ? check.state === "PENDING" || check.state === "EXPECTED" : check.status !== "COMPLETED");
const failing = (check: Check) => !pending(check) && (check.kind === "StatusContext" ? FAILED.has(check.state) : !PASSED.has(check.conclusion ?? ""));
// A check, done with `conclusion`, or still running where that's null; a commit status with `status: true`.
export function check(name: string, conclusion: string | null = "SUCCESS", fields: Partial<Check> & { status?: string } = {}): Check {
  return { kind: "CheckRun", name, status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, state: conclusion ?? "PENDING", required: false, run: null, ...fields };
}

export function gitHub({ now = () => START }: { now?: () => number } = {}) {
  let ids = 0;
  const ago = (ms: number) => new Date(now() - ms).toISOString();
  const stamp = () => new Date(now()).toISOString();
  const site = {
    // Whom gh is signed in as; null where it isn't.
    me: "me" as string | null,
    // Whom a request is answered for, where that's another than `me`.
    account: null as ((request: Request) => string) | null,
    scopes: ["repo", "read:org", "read:project"],
    accounts: new Map<string, Account>(),
    repos: [] as Repo[],
    orgs: [] as Org[],
    prs: [] as PullRequest[],
    issues: [] as Issue[],
    boards: [] as Board[],
    runs: [] as Run[],
    breaks: [] as Break[],
    // Too many requests, the hourly limit or the secondary one; every request failing so; one never answered.
    limited: false,
    secondary: false,
    down: null as CliAnswer | null,
    hangs: null as ((request: Request) => boolean) | null,
    missing: false,
    // Answers later rather than at once, so requests run side by side; how many ran at once, at most.
    later: false,
    running: 0,
    most: 0,
    // gh's still waiting on an answer that never comes, until they're stopped.
    unanswered: new Set<object>(),
    requests: [] as Request[],
  };

  // ---- What it has ----

  const user = (login: string, fields: Partial<Account> = {}): Account => {
    const found = site.accounts.get(login.toLowerCase()) ?? { __typename: "User", login, avatarUrl: `https://avatars.githubusercontent.com/u/${site.accounts.size + 1}?v=4` };
    site.accounts.set(login.toLowerCase(), Object.assign(found, fields));
    return found;
  };
  const org = (login: string, fields: Partial<Org> = {}): Org => {
    const found = site.orgs.find((one) => same(one.login, login));
    if (found) return Object.assign(found, fields);
    const made: Org = { kind: "Organization", login, members: ["me", "alice", "bob", "carol", "dave"], fields: [], teams: {}, saml: false, ...fields };
    user(login, { __typename: "Organization" });
    site.orgs.push(made);
    return made;
  };
  const repo = (name: string, fields: Partial<Repo> = {}): Repo => {
    const found = site.repos.find((one) => same(one.nameWithOwner, name));
    if (found) return Object.assign(found, fields);
    const made: Repo = {
      kind: "Repository",
      nameWithOwner: name,
      isFork: false,
      archived: false,
      defaultBranch: "main",
      squashMergeAllowed: true,
      mergeCommitAllowed: false,
      autoMergeAllowed: false,
      saml: false,
      deleted: [],
      ...fields,
    };
    if (ownerOf(name) !== "me") org(ownerOf(name));
    site.repos.push(made);
    return made;
  };
  const comment = (author: string | null, body: string, when = ago(HOUR), fields: Partial<Comment> = {}): Comment => {
    if (author) user(author);
    return { kind: "IssueComment", id: `IC_${++ids}`, author, body, createdAt: when, reactions: [], ...fields };
  };
  const thread = (comments: Comment[], fields: Partial<Thread> = {}): Thread => ({
    kind: "Thread",
    isResolved: false,
    path: "src/app.ts",
    line: 1,
    comments: comments.map((one) => ({ ...one, kind: "PullRequestReviewComment" })),
    ...fields,
  });
  const review = (author: string, state: string, when = ago(HOUR), fields: Partial<Review> = {}): Review => (
    user(author),
    { kind: "Review", author, state, body: "", submittedAt: when, commit: null, ...fields }
  );
  const commit = (when = ago(DAY), checks: Check[] = [check("build")]): Commit => ({ kind: "Commit", oid: `${(++ids).toString(16).padStart(7, "0")}`, committedDate: when, checks });
  // A pull request of mine in acme/shop, opened two days ago, with a passing build, unless `fields` say otherwise.
  const pr = (number: number, fields: Partial<PullRequest> = {}): PullRequest => {
    const made: PullRequest = {
      kind: "PullRequest",
      id: `PR_${fields.repo && fields.repo !== SHOP ? `${fields.repo}_` : ""}${number}`,
      number,
      repo: SHOP,
      title: `PR ${number}`,
      body: "",
      state: "OPEN",
      isDraft: false,
      createdAt: ago(2 * DAY),
      updatedAt: ago(DAY),
      closedAt: null,
      mergedAt: null,
      mergedBy: null,
      mergedWith: null,
      author: site.me ?? "me",
      assignees: [],
      labels: [],
      baseRefName: "main",
      headRefName: `branch-${number}`,
      isCrossRepository: false,
      mergeable: "MERGEABLE",
      autoMerge: null,
      closes: [],
      reactions: [],
      commits: [commit()],
      reviewRequests: [],
      reviews: [],
      threads: [],
      comments: [],
      events: [],
      behind: 0,
      size: { additions: 10, deletions: 2, changedFiles: 1 },
      suggested: [],
      ...fields,
    };
    repo(made.repo);
    for (const login of [made.author, ...made.assignees, ...made.reviewRequests.map(({ reviewer }) => reviewer).filter((one) => !one.includes("/"))]) if (login) user(login);
    site.prs.push(made);
    return made;
  };
  // An open issue in acme/shop, someone else's, opened a day ago, unless `fields` say otherwise.
  const issue = (number: number, fields: Partial<Issue> = {}): Issue => {
    const made: Issue = {
      kind: "Issue",
      id: `I_${fields.repo && fields.repo !== SHOP ? `${fields.repo}_` : ""}${number}`,
      number,
      repo: SHOP,
      title: `Issue ${number}`,
      body: "",
      state: "OPEN",
      stateReason: null,
      createdAt: ago(DAY),
      updatedAt: ago(HOUR),
      closedAt: null,
      author: "alice",
      assignees: [],
      labels: [],
      type: null,
      fields: {},
      comments: [],
      events: [],
      reactions: [],
      items: [],
      ...fields,
    };
    repo(made.repo);
    for (const login of [made.author, ...made.assignees]) if (login) user(login);
    site.issues.push(made);
    return made;
  };
  const board = (title: string, statuses: Board["statuses"] = [], fields: Partial<Board> = {}): Board => {
    const made: Board = { kind: "ProjectV2", id: `PVT_${++ids}`, title, closed: false, owner: "acme", statuses, hidden: false, ...fields };
    site.boards.push(made);
    return made;
  };
  // A workflow run of `repo`, whose failed log says `log`.
  const run = (of = SHOP, log = "Error: expected 2, got 3"): Run => {
    const made = { id: 1000 + ++ids, repo: of, attempt: 1, log };
    site.runs.push(made);
    return made;
  };

  // What others do: merge or close something, reopen it, take it over.
  const closed = (one: PullRequest | Issue, by: string | null, { merged = false, reason = "COMPLETED", when = stamp() }: { merged?: boolean; reason?: string; when?: string } = {}) => {
    if (one.kind === "PullRequest") {
      Object.assign(one, { state: merged ? "MERGED" : "CLOSED", mergedAt: merged ? when : null, mergedBy: merged ? by : null, autoMerge: null });
      if (merged) one.events.push({ type: "MergedEvent", createdAt: when, actor: by });
    } else Object.assign(one, { state: "CLOSED", stateReason: reason });
    Object.assign(one, { closedAt: when, updatedAt: when });
    one.events.push({ type: "ClosedEvent", createdAt: when, actor: by });
    // A merge into the default branch closes what it says it closes.
    if (one.kind === "PullRequest" && merged && one.baseRefName === repo(one.repo).defaultBranch)
      for (const number of one.closes) {
        const linked = site.issues.find((each) => same(each.repo, one.repo) && each.number === number && each.state === "OPEN");
        if (linked) closed(linked, by, { when });
      }
  };
  const reopened = (one: PullRequest | Issue, by: string, when = stamp()) => {
    Object.assign(one, { state: "OPEN", closedAt: null, updatedAt: when, ...(one.kind === "Issue" ? { stateReason: "REOPENED" } : {}) });
    one.events.push({ type: "ReopenedEvent", createdAt: when, actor: by });
  };
  const assigned = (one: PullRequest | Issue, by: string | null, who: string, on = true, when = stamp()) => {
    user(who);
    one.assignees = on ? [...one.assignees.filter((login) => !same(login, who)), who] : one.assignees.filter((login) => !same(login, who));
    one.events.push({ type: on ? "AssignedEvent" : "UnassignedEvent", createdAt: when, actor: by, assignee: who });
    one.updatedAt = when;
  };

  // ---- Search ----

  const head = (one: PullRequest) => one.commits.at(-1)!;
  const words = (one: PullRequest | Issue) => [
    one.body,
    ...one.comments.map(({ body }) => body),
    ...(one.kind === "PullRequest" ? one.threads.flatMap(({ comments }) => comments.map(({ body }) => body)) : []),
  ];
  const mentions = (text: string, login: string) => new RegExp(`(^|[^\\w/@-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`, "i").test(text);
  const commenter = (one: PullRequest | Issue, login: string) => one.comments.some(({ author }) => same(author, login));
  const teamsOf = (login: string) =>
    site.orgs.flatMap((each) => Object.entries(each.teams).flatMap(([slug, members]) => (members.some((member) => same(member, login)) ? [`${each.login}/${slug}`] : [])));
  const dated = (value: string | null, condition: string) => {
    const [, op, date] = /^(>=|<=|>|<)?(.+)$/.exec(condition)!;
    if (!value) return false;
    const [a, b] = [Date.parse(value), Date.parse(date)];
    return op === ">" ? a > b : op === "<" ? a < b : op === "<=" ? a <= b : a >= b;
  };
  // Whether `one` fits a qualifier, as GitHub's search reads it; a qualifier it doesn't know matches nothing.
  const fitsQualifier = (one: PullRequest | Issue, key: string, value: string, me: string): boolean => {
    const who = value === "@me" ? me : value;
    const pull = one.kind === "PullRequest" ? one : null;
    switch (key) {
      case "is":
        return value === "pr"
          ? !!pull
          : value === "issue"
            ? !pull
            : value === "open"
              ? one.state === "OPEN"
              : value === "closed"
                ? one.state !== "OPEN"
                : value === "merged"
                  ? one.state === "MERGED"
                  : value === "draft"
                    ? !!pull?.isDraft
                    : false;
      case "author":
        return same(one.author, who);
      case "assignee":
        return one.assignees.some((login) => same(login, who));
      case "no":
        return value === "assignee" ? one.assignees.length === 0 : false;
      case "user-review-requested":
        return !!pull?.reviewRequests.some(({ reviewer }) => same(reviewer, who));
      case "review-requested":
        return !!pull?.reviewRequests.some(({ reviewer }) => same(reviewer, who) || teamsOf(who).some((team) => same(team, reviewer)));
      case "reviewed-by":
        return !!pull?.reviews.some(({ author }) => same(author, who));
      case "mentions":
        return words(one).some((text) => mentions(text, who));
      case "commenter":
        return commenter(one, who);
      case "involves":
        return same(one.author, who) || one.assignees.some((login) => same(login, who)) || words(one).some((text) => mentions(text, who)) || commenter(one, who);
      case "updated":
        return dated(one.updatedAt, value);
      case "closed":
        return dated(one.closedAt, value);
      case "merged":
        return dated(pull?.mergedAt ?? null, value);
      case "created":
        return dated(one.createdAt, value);
      case "archived":
        return repo(one.repo).archived === (value === "true");
      default:
        return false;
    }
  };
  const SCOPES = new Set(["org", "repo", "user"]);
  const SORTS: Record<string, (one: PullRequest | Issue) => string> = { "updated-desc": (one) => one.updatedAt, "created-desc": (one) => one.createdAt };
  function search(text: string, me: string): (PullRequest | Issue)[] {
    const terms = text.split(/\s+/).filter(Boolean);
    const qualifiers = terms.map((term) => {
      const [, not, key, value] = /^(-?)([\w-]+):(.+)$/.exec(term) ?? [term, "", "text", term];
      return { not: !!not, key, value };
    });
    // Org, repo and user qualifiers widen each other; the rest narrow.
    const scopes = qualifiers.filter(({ key, not }) => SCOPES.has(key) && !not);
    const sort = qualifiers.find(({ key }) => key === "sort")?.value ?? "updated-desc";
    return [...site.prs, ...site.issues]
      .filter(
        (one) =>
          (scopes.length === 0 || scopes.some(({ key, value }) => (key === "repo" ? same(one.repo, value) : same(ownerOf(one.repo), value)))) &&
          qualifiers.every(({ not, key, value }) => SCOPES.has(key) || key === "sort" || fitsQualifier(one, key, value, me) !== not),
      )
      .toSorted((a, b) => (SORTS[sort] ?? SORTS["updated-desc"])(b).localeCompare((SORTS[sort] ?? SORTS["updated-desc"])(a)));
  }

  // ---- Answering a query ----

  interface Ran {
    me: string;
    request: Request;
    errors: { message: string; type?: string; path?: (string | number)[] }[];
    // Pull requests whose merge state was asked; past MERGE_STATES, it's BLOCKED for all.
    mergeStates: number;
    crowded: boolean;
  }
  type Resolve = (parent: never, args: Record<string, unknown>, ran: Ran, path: (string | number)[]) => unknown;
  const url = (one: PullRequest | Issue) => `https://github.com/${one.repo}/${one.kind === "PullRequest" ? "pull" : "issues"}/${one.number}`;
  const account = (login: string | null) => (login ? user(login) : null);
  const reviewer = (login: string) => {
    if (!login.includes("/")) return account(login);
    const [owner, slug] = login.split("/");
    return { __typename: "Team", combinedSlug: `${owner}/${slug}`, slug, avatarUrl: `https://avatars.githubusercontent.com/t/${slug.length}?v=4` };
  };
  const repoOf = (one: { repo: string }) => repo(one.repo);
  const timeline = (one: PullRequest | Issue, { itemTypes }: Record<string, unknown>) =>
    one.events.filter(({ type }) => !itemTypes || (itemTypes as string[]).some((item) => ITEM_TYPES[item] === type)).map((event) => ({ __typename: event.type, ...event }));
  const reactionGroups = (of: { reactions: { login: string; content: string }[] }, ran: Ran) =>
    [...new Set(of.reactions.map(({ content }) => content))].map((content) => ({ content, viewerHasReacted: of.reactions.some((one) => one.content === content && same(one.login, ran.me)) }));
  const closers = (one: Issue, { includeClosedPrs }: Record<string, unknown>) =>
    site.prs.filter((each) => same(each.repo, one.repo) && each.closes.includes(one.number) && (includeClosedPrs !== false || each.state === "OPEN"));
  const latestReviews = (one: PullRequest) =>
    [...new Map(one.reviews.filter(({ state }) => state !== "PENDING").map((each) => [each.author?.toLowerCase() ?? `ghost${Math.random()}`, each])).values()].toSorted((a, b) =>
      (a.submittedAt ?? "").localeCompare(b.submittedAt ?? ""),
    );
  const decision = (one: PullRequest) => {
    if (one.decision !== undefined) return one.decision;
    const states = latestReviews(one).map(({ state }) => state);
    return states.includes("CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : states.includes("APPROVED") ? "APPROVED" : "REVIEW_REQUIRED";
  };
  const mergeState = (one: PullRequest) => {
    if (one.mergeStateStatus) return one.mergeStateStatus;
    const checks = head(one).checks;
    if (one.isDraft) return "DRAFT";
    if (one.mergeable === "CONFLICTING") return "DIRTY";
    if (checks.some((each) => each.required && (failing(each) || pending(each)))) return "BLOCKED";
    return checks.some(failing) ? "UNSTABLE" : "CLEAN";
  };
  const rollup = (of: Commit) => {
    if (of.checks.length === 0) return null;
    // A commit status that errored makes it ERROR, as GitHub says it.
    const errored = of.checks.some((each) => each.kind === "StatusContext" && each.state === "ERROR");
    const state = errored ? "ERROR" : of.checks.some(failing) ? "FAILURE" : of.checks.some(pending) ? "PENDING" : "SUCCESS";
    return { __typename: "StatusCheckRollup", state, contexts: of.checks.map((each) => ({ ...each, __typename: each.kind })) };
  };
  const notFound = (ran: Ran, path: (string | number)[], message: string) => (ran.errors.push({ type: "NOT_FOUND", message, path }), null);
  const hidden = (ran: Ran, path: (string | number)[]) => (ran.errors.push({ type: "FORBIDDEN", message: SAML, path }), null);
  const visible = (one: { repo: string } | null | undefined, ran: Ran, path: (string | number)[]) => (one && repoOf(one).saml ? hidden(ran, path) : (one ?? null));
  const record = (id: unknown) =>
    [...site.prs, ...site.issues].find((one) => one.id === id) ??
    site.boards.find((one) => one.id === id) ??
    [...site.prs, ...site.issues].flatMap((one) => [...one.comments, ...(one.kind === "PullRequest" ? one.threads.flatMap(({ comments }) => comments) : [])]).find((one) => one.id === id);

  const pulls: Record<string, Resolve> = {
    url: (one: PullRequest) => url(one),
    author: (one: PullRequest) => account(one.author),
    repository: repoOf,
    merged: (one: PullRequest) => one.state === "MERGED",
    mergedBy: (one: PullRequest) => account(one.mergedBy),
    headRefOid: (one: PullRequest) => head(one).oid,
    reviewDecision: (one: PullRequest) => decision(one),
    mergeStateStatus: (one: PullRequest, _args, ran) => (ran.mergeStates++, ran.crowded ? "BLOCKED" : mergeState(one)),
    autoMergeRequest: (one: PullRequest) => one.autoMerge && { enabledAt: one.autoMerge.enabledAt, mergeMethod: one.autoMerge.method },
    assignees: (one: PullRequest) => one.assignees.map(account),
    labels: (one: PullRequest) => one.labels.map((name) => ({ name })),
    closingIssuesReferences: (one: PullRequest) => one.closes.flatMap((number) => site.issues.find((each) => same(each.repo, one.repo) && each.number === number) ?? []),
    commits: (one: PullRequest) => one.commits.map((each) => ({ commit: each })),
    reviewRequests: (one: PullRequest) => one.reviewRequests,
    latestReviews: (one: PullRequest) => latestReviews(one),
    reviews: (one: PullRequest, { author, states }) => one.reviews.filter((each) => (!author || same(each.author, author as string)) && (!states || (states as string[]).includes(each.state))),
    reviewThreads: (one: PullRequest) => one.threads,
    comments: (one: PullRequest) => one.comments,
    timelineItems: (one: PullRequest, args) => timeline(one, args),
    additions: (one: PullRequest) => one.size.additions,
    deletions: (one: PullRequest) => one.size.deletions,
    changedFiles: (one: PullRequest) => one.size.changedFiles,
    suggestedReviewers: (one: PullRequest) => one.suggested.map((login) => ({ reviewer: account(login) })),
    bodyHTML: (one: PullRequest) => rendered(one.body),
    reactionGroups: (one: PullRequest, _args, ran) => reactionGroups(one, ran),
  };
  const RESOLVE: Record<string, Record<string, Resolve>> = {
    Query: {
      viewer: (_, _args, ran) => ({ ...user(ran.me), __typename: "Viewer", id: `U_${ran.me}` }),
      search: (_, { query }, ran, path) => search(String(query), ran.me).map((one, n) => visible(one, ran, [...path, "nodes", n])),
      node: (_, { id }, ran, path) => {
        const found = record(id);
        if (!found) return notFound(ran, path, `Could not resolve to a node with the global id of '${String(id)}'`);
        if ("hidden" in found && found.hidden) return hidden(ran, path);
        return "repo" in found ? visible(found, ran, path) : found;
      },
      repository: (_, { owner, name }, ran, path) => {
        const found = site.repos.find((one) => same(one.nameWithOwner, `${String(owner)}/${String(name)}`));
        if (!found) return notFound(ran, path, `Could not resolve to a Repository with the name '${String(owner)}/${String(name)}'.`);
        return found.saml ? hidden(ran, path) : found;
      },
      organization: (_, { login }, ran, path) => {
        const found = site.orgs.find((one) => same(one.login, String(login)));
        if (!found) return notFound(ran, path, `Could not resolve to an Organization with the login of '${String(login)}'.`);
        return found.saml ? hidden(ran, path) : found;
      },
    },
    Viewer: {
      organizations: (_, _args, ran) => site.orgs.filter((one) => one.members.some((member) => same(member, ran.me))).map((one) => user(one.login)),
      projectsV2: (_, _args, ran) => site.boards.filter((one) => same(one.owner, ran.me)),
    },
    Repository: {
      defaultBranchRef: (one: Repo) => ({ name: one.defaultBranch }),
      pullRequest: (one: Repo, { number }, ran, path) =>
        site.prs.find((each) => same(each.repo, one.nameWithOwner) && each.number === Number(number)) ??
        notFound(ran, path, `Could not resolve to a PullRequest with the number of ${String(number)}.`),
      issueOrPullRequest: (one: Repo, { number }, ran, path) =>
        [...site.prs, ...site.issues].find((each) => same(each.repo, one.nameWithOwner) && each.number === Number(number)) ??
        notFound(ran, path, `Could not resolve to an issue or pull request with the number of ${String(number)}.`),
      ref: (one: Repo, { qualifiedName }) => {
        const name = String(qualifiedName).replace(/^refs\/heads\//, "");
        const branches = [one.defaultBranch, ...site.prs.filter((each) => same(each.repo, one.nameWithOwner)).flatMap((each) => [each.baseRefName, each.headRefName])];
        return branches.includes(name) && !one.deleted.includes(name) ? { __typename: "Ref", repo: one, name } : null;
      },
    },
    Ref: {
      compare: ({ repo: of, name }: { repo: Repo; name: string }, { headRef }) => {
        if (of.deleted.includes(String(headRef))) return null;
        const found = site.prs.find((each) => same(each.repo, of.nameWithOwner) && each.baseRefName === name && each.headRefName === headRef);
        return { behindBy: found?.behind ?? 0 };
      },
    },
    PullRequest: pulls,
    Issue: {
      url: (one: Issue) => url(one),
      author: (one: Issue) => account(one.author),
      repository: repoOf,
      assignees: (one: Issue) => one.assignees.map(account),
      labels: (one: Issue) => one.labels.map((name) => ({ name })),
      issueType: (one: Issue) => one.type && { name: one.type },
      issueFieldValues: (one: Issue) =>
        Object.entries(one.fields).map(([field, name]) => ({ __typename: "IssueFieldSingleSelectValue", name, field: { __typename: "IssueFieldSingleSelect", name: field } })),
      closedByPullRequestsReferences: (one: Issue, args) => closers(one, args),
      projectItems: (one: Issue, { includeArchived }) => one.items.filter((item) => includeArchived !== false || !item.archived).map((item) => ({ __typename: "ProjectV2Item", ...item, issue: one })),
      comments: (one: Issue) => one.comments,
      timelineItems: (one: Issue, args) => timeline(one, args),
      bodyHTML: (one: Issue) => rendered(one.body),
      reactionGroups: (one: Issue, _args, ran) => reactionGroups(one, ran),
    },
    ProjectV2Item: {
      project: (item: { board: string }, _args, ran, path) => {
        const found = site.boards.find((one) => one.id === item.board)!;
        return found.hidden ? hidden(ran, path) : found;
      },
      fieldValueByName: (item: { board: string; status?: string }, { name }) => {
        const option = name === "Status" && site.boards.find((one) => one.id === item.board)!.statuses.find((one) => one.name === item.status);
        return option ? { __typename: "ProjectV2ItemFieldSingleSelectValue", ...option } : null;
      },
    },
    ProjectV2: {
      field: (one: Board, { name }) => (name === "Status" ? { __typename: "ProjectV2SingleSelectField", options: one.statuses } : null),
    },
    Organization: {
      issueFields: (one: Org) => one.fields.map((field) => ({ __typename: "IssueFieldSingleSelect", ...field })),
    },
    Commit: { statusCheckRollup: (one: Commit) => rollup(one) },
    CheckRun: {
      isRequired: (one: Check) => one.required,
      checkSuite: (one: Check) => ({ workflowRun: one.run ? { databaseId: one.run } : null }),
    },
    StatusContext: { context: (one: Check) => one.name, isRequired: (one: Check) => one.required },
    Review: { author: (one: Review) => account(one.author), commit: (one: Review) => one.commit && { oid: one.commit } },
    Thread: { comments: (one: Thread) => one.comments },
    ReviewRequest: { requestedReviewer: (one: { reviewer: string }) => reviewer(one.reviewer) },
    IssueComment: comments(),
    PullRequestReviewComment: comments(),
    ClosedEvent: events(),
    ReopenedEvent: events(),
    MergedEvent: events(),
    AssignedEvent: { ...events(), assignee: (one: Event) => account(one.assignee ?? null) },
    UnassignedEvent: { ...events(), assignee: (one: Event) => account(one.assignee ?? null) },
  };
  function comments(): Record<string, Resolve> {
    return {
      author: (one: Comment) => account(one.author),
      bodyHTML: (one: Comment) => one.html ?? rendered(one.body),
      url: (one: Comment) => `https://github.com/${SHOP}/issues/1#issuecomment-${one.id}`,
      reactionGroups: (one: Comment, _args, ran) => reactionGroups(one, ran),
    };
  }
  function events(): Record<string, Resolve> {
    return { actor: (one: Event) => account(one.actor) };
  }
  // What a value is: its own kind, or a review request's.
  const kindOf = (value: unknown, field: string): string | undefined => typeOf(value) ?? (field === "reviewRequests" ? "ReviewRequest" : undefined);

  // GitHub's rendering of a comment: paragraphs and quotes, code kept as it is, tags of accounts that exist made links.
  function rendered(body: string): string {
    const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const tags = (text: string) =>
      text
        .split(/(`[^`]*`)/)
        .map((part, n) =>
          n % 2
            ? `<code>${escape(part.slice(1, -1))}</code>`
            : escape(part).replace(/(^|[^\w/@-])@([\w-]+)(?:\/([\w-]+))?(?![\w/-])/g, (whole, before, login, slug) => {
                const team = slug && site.orgs.find((one) => same(one.login, login))?.teams[slug];
                if (team) return `${before}<a class="team-mention js-team-mention notranslate" data-hovercard-type="team" href="https://github.com/orgs/${login}/teams/${slug}">@${login}/${slug}</a>`;
                if (slug || !site.accounts.has(login.toLowerCase())) return whole;
                const kind = site.accounts.get(login.toLowerCase())!.__typename === "Organization" ? "organization" : "user";
                return `${before}<a class="user-mention notranslate" data-hovercard-type="${kind}" href="https://github.com/${login}">@${login}</a>`;
              }),
        )
        .join("");
    return body
      .split(/\n\s*\n/)
      .map((block) => {
        const quoted = block.split("\n").every((line) => line.startsWith(">"));
        const inner = `<p>${tags(block.replace(/^> ?/gm, ""))}</p>`;
        return quoted ? `<blockquote>${inner}</blockquote>` : inner;
      })
      .join("\n");
  }

  // Breaks that take what's at `path`, the value there, beneath any of `trail`'s records.
  type Trail = { of: object; rel: (string | number)[] }[];
  const broken = (ran: Ran, value: unknown, trail: Trail, path: (string | number)[], field?: string) => {
    const found = site.breaks.find(
      (one) =>
        (one.of || one.field) &&
        (!one.asked || one.asked(ran.request)) &&
        (one.field
          ? one.field === field && (!one.of || trail.some(({ of, rel }) => of === one.of && rel.length === 1))
          : one.at === undefined
            ? one.of === value
            : trail.some(({ of, rel }) => of === one.of && rel.join(".") === one.at)),
    );
    if (!found) return false;
    if (!found.quiet) ran.errors.push({ message: found.message ?? TIMEOUT, ...(found.type ? { type: found.type } : {}), ...(found.pathless ? {} : { path: [...path, ...(found.beneath ?? [])] }) });
    return !found.kept;
  };
  const shape = (ran: Ran, value: unknown, field: Field, path: (string | number)[], trail: Trail): unknown => {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) {
      const { first, last } = field.args;
      const list = first !== undefined ? value.slice(0, Number(first)) : last !== undefined ? value.slice(-Number(last)) : value;
      const item = (one: unknown, selections: Selection[], at: (string | number)[], rel: (string | number)[]) => {
        const deeper = trail.map((each) => ({ of: each.of, rel: [...each.rel, ...rel] }));
        if (broken(ran, one, deeper, at)) return null;
        return one !== null && selections.length ? object(ran, one, kindOf(one, field.name), selections, at, deeper) : one;
      };
      const asked = field.selections.filter((one): one is Field => "name" in one);
      if (!asked.some(({ name }) => ["nodes", "totalCount", "pageInfo"].includes(name))) return list.map((one, n) => item(one, field.selections, [...path, n], [n]));
      const connection: Record<string, unknown> = {};
      for (const one of asked) {
        const at = [...path, one.alias];
        const deeper = trail.map((each) => ({ of: each.of, rel: [...each.rel, one.alias] }));
        if (broken(ran, undefined, deeper, at)) connection[one.alias] = null;
        else if (one.name === "nodes") connection[one.alias] = list.map((each, n) => item(each, one.selections, [...at, n], [one.alias, n]));
        else if (one.name === "totalCount") connection[one.alias] = value.length;
        else if (one.name === "pageInfo") connection[one.alias] = { hasNextPage: first !== undefined && list.length < value.length, hasPreviousPage: last !== undefined && list.length < value.length };
      }
      return connection;
    }
    return field.selections.length ? object(ran, value, kindOf(value, field.name), field.selections, path, trail) : value;
  };
  // The fields asked of a `type`, through the fragments that fit it.
  const fieldsFor = (selections: Selection[], type: string | undefined): Field[] => selections.flatMap((one) => ("name" in one ? [one] : fits(type, one.on) ? fieldsFor(one.selections, type) : []));
  const object = (ran: Ran, value: unknown, type: string | undefined, selections: Selection[], path: (string | number)[], trail: Trail): Record<string, unknown> => {
    // A record of the fake's own starts a trail of its own.
    const own = typeof value === "object" && value && "kind" in value ? [...trail, { of: value as object, rel: [] }] : trail;
    // What's asked twice under one name is asked once, with all that's asked of it.
    const asked = new Map<string, Field>();
    for (const one of fieldsFor(selections, type)) {
      const before = asked.get(one.alias);
      asked.set(one.alias, before ? { ...before, selections: [...before.selections, ...one.selections] } : one);
    }
    const out: Record<string, unknown> = {};
    for (const one of asked.values()) {
      const at = [...path, one.alias];
      const deeper = own.map((each) => ({ of: each.of, rel: [...each.rel, one.alias] }));
      if (one.name === "__typename") {
        out[one.alias] = type;
        continue;
      }
      const resolve = type ? RESOLVE[type]?.[one.name] : undefined;
      const found = resolve ? resolve(value as never, one.args, ran, at) : (value as Record<string, unknown>)[one.name];
      if (broken(ran, found, deeper, at, one.name)) out[one.alias] = null;
      else out[one.alias] = shape(ran, found, one, at, deeper);
    }
    return out;
  };

  // What GitHub refuses of a whole query: what's never used, and what needs a scope the token lacks.
  function refused(operation: Operation): { message: string; type?: string }[] {
    const errors: { message: string; type?: string }[] = [
      ...operation.unused.map((name) => ({ message: `Variable $${name} is declared by anonymous query but not used` })),
      ...operation.unusedFragments.map((name) => ({ message: `Fragment ${name} was defined, but not used` })),
    ];
    const fragments = (selections: Selection[]): string[] => selections.flatMap((one) => ("name" in one ? fragments(one.selections) : [one.on, ...fragments(one.selections)]));
    const projects = fieldsIn(operation.selections).some(({ name }) => ["projectsV2", "projectItems"].includes(name)) || fragments(operation.selections).includes("ProjectV2");
    if (projects && !site.scopes.some((scope) => scope === "read:project" || scope === "project")) errors.push({ type: "INSUFFICIENT_SCOPES", message: SCOPE });
    return errors;
  }

  function query(request: Request, operation: Operation, me: string): CliAnswer {
    const errors = refused(operation);
    if (errors.length) return json({ errors }, 1);
    const ran = (crowded: boolean): { data: Record<string, unknown>; run: Ran } => {
      const run: Ran = { me, request, errors: [], mergeStates: 0, crowded };
      const data = operation.mutation ? mutate(run, operation) : object(run, {}, "Query", operation.selections, [], []);
      return { data, run };
    };
    // Mutations are done once; a query asking too many merge states is answered again, as GitHub answers it.
    let { data, run } = ran(false);
    if (!operation.mutation && run.mergeStates > MERGE_STATES) ({ data, run } = ran(true));
    const about = site.breaks.filter((one) => !one.of && !one.field && (!one.asked || one.asked(request)));
    for (const one of about) run.errors.push({ message: one.message ?? TIMEOUT, ...(one.type ? { type: one.type } : {}), ...(one.beneath ? { path: one.beneath } : {}) });
    if (about.some(({ whole }) => whole)) return json({ data: null, errors: run.errors }, 1);
    return json({ data, ...(run.errors.length ? { errors: run.errors } : {}) }, run.errors.length ? 1 : 0);
  }

  // ---- Writes ----

  const pullById = (id: unknown) => site.prs.find((one) => one.id === id);
  // A mutation's fields, each done as GitHub would, or refused with its words.
  function mutate(ran: Ran, operation: Operation): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    const me = ran.me;
    for (const field of operation.selections as Field[]) {
      const input = field.args.input as Record<string, unknown>;
      const refuse = (message: string, type = "UNPROCESSABLE") => {
        data[field.alias] = null;
        ran.errors.push({ type, message, path: [field.alias] });
      };
      const one = pullById(input.pullRequestId);
      const moved = one && input.expectedHeadOid !== undefined && input.expectedHeadOid !== null && input.expectedHeadOid !== head(one).oid;
      if (field.name === "addReaction" || field.name === "removeReaction" || field.name === "addComment") {
        const subject = record(input.subjectId) as PullRequest | Issue | Comment | undefined;
        if (!subject || !("body" in subject)) {
          refuse(`Could not resolve to a node with the global id of '${String(input.subjectId)}'`, "NOT_FOUND");
          continue;
        }
        if (field.name === "addComment") (subject as PullRequest | Issue).comments.push(comment(me, String(input.body), stamp()));
        else {
          const reactions = (subject as Comment).reactions ?? [];
          const others = reactions.filter((each) => !(same(each.login, me) && each.content === input.content));
          (subject as Comment).reactions = field.name === "addReaction" ? [...others, { login: me, content: String(input.content) }] : others;
        }
      } else if (!one) {
        refuse(`Could not resolve to PullRequest node with the global id of '${String(input.pullRequestId)}'.`, "NOT_FOUND");
        continue;
      } else if (field.name === "mergePullRequest") {
        const method = String(input.mergeMethod);
        const allowed = { SQUASH: repoOf(one).squashMergeAllowed, MERGE: repoOf(one).mergeCommitAllowed, REBASE: true }[method];
        if (one.state !== "OPEN") refuse("Pull Request is not mergeable");
        else if (moved) refuse("Head branch was modified. Review and try the merge again.");
        else if (!allowed) refuse(`${method === "MERGE" ? "Merge commits" : "Squash merges"} are not allowed on this repository.`);
        else if (one.isDraft || one.mergeable === "CONFLICTING" || ["BLOCKED", "DIRTY", "DRAFT"].includes(mergeState(one))) refuse("Pull Request is not mergeable");
        else {
          one.mergedWith = method;
          closed(one, me, { merged: true });
        }
      } else if (field.name === "updatePullRequestBranch") {
        if (moved) refuse("Expected head oid didn't match the pull request's head.");
        else Object.assign(one, { behind: 0, commits: [...one.commits, commit(stamp(), [])], updatedAt: stamp() });
      } else if (field.name === "closePullRequest") closed(one, me);
      else if (field.name === "markPullRequestReadyForReview") one.isDraft = false;
      else if (field.name === "convertPullRequestToDraft") one.isDraft = true;
      else if (field.name === "enablePullRequestAutoMerge") {
        if (!repoOf(one).autoMergeAllowed) refuse("Auto merge is not allowed for this repository");
        else if (moved) refuse("Head branch was modified. Review and try again.");
        else one.autoMerge = { enabledAt: stamp(), method: String(input.mergeMethod) };
      } else if (field.name === "disablePullRequestAutoMerge") one.autoMerge = null;
      else {
        refuse(`Field '${field.name}' doesn't exist on type 'Mutation'`, "undefinedField");
        continue;
      }
      if (!(field.alias in data)) data[field.alias] = { clientMutationId: null };
    }
    return data;
  }

  // ---- gh ----

  const json = (body: unknown, code = 0): CliAnswer => ({ code, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: code ? `gh: ${errorsOf(body)}\n` : "" });
  const errorsOf = (body: unknown) => ((body as { errors?: { message: string }[] })?.errors ?? []).map(({ message }) => message).join("\n") || "error";
  const refusal = (status: number, message: string): CliAnswer => ({ code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP ${status})\n` });
  const option = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  // What `--jq` picks: a field, or fields joined by a space.
  const jq = (value: Record<string, unknown>, expression: string | undefined) =>
    expression === undefined
      ? JSON.stringify(value)
      : `${expression
          .split(" + ")
          .map((part) => (part.startsWith('"') ? JSON.parse(part) : String(value[part.slice(1)])))
          .join("")}\n`;
  const numbered = (args: string[]) => {
    const [repoName, number] = [option(args, "--repo")!, Number(args[2])];
    const kind = args[0] === "pr" ? site.prs : args[0] === "issue" ? [...site.issues, ...site.prs] : [];
    return kind.find((one) => same(one.repo, repoName) && one.number === number);
  };

  // What gh answers to `args`, at once; null where it never answers.
  function answering(args: string[], input = ""): CliAnswer | null {
    const graphql = args[0] === "api" && args[1] === "graphql";
    const body = graphql && input ? (JSON.parse(input) as { query: string; variables?: Record<string, unknown> }) : undefined;
    const operation = body ? parse(body.query, body.variables ?? {}) : undefined;
    const searches = operation ? fieldsIn(operation.selections).flatMap((field) => (field.name === "search" ? [String(field.args.query)] : [])) : [];
    const request: Request = { args, operation, searches };
    site.requests.push(request);
    if (site.hangs?.(request)) return null;
    if (!site.me) return { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login\n" };
    if (site.limited)
      return graphql
        ? { code: 1, stdout: JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }] }), stderr: "gh: API rate limit exceeded for user ID 1.\n" }
        : refusal(403, "API rate limit exceeded for user ID 1.");
    if (site.secondary) return refusal(403, "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.");
    if (site.down) return site.down;
    const me = site.account?.(request) ?? site.me;
    if (operation) return query(request, operation, me);
    if (args[0] === "api") return rest(args, input, me);
    return command(args, me);
  }

  function rest(args: string[], input: string, me: string): CliAnswer {
    const method = option(args, "--method") ?? "GET";
    const path = args.find((arg, n) => n > 0 && !arg.startsWith("-") && args[n - 1] !== "--method" && args[n - 1] !== "--jq" && args[n - 1] !== "--input")!;
    const [route, search = ""] = path.split("?");
    const picked = option(args, "--jq");
    if (route === "user") return json(jq({ login: me }, picked));
    const someone = /^users\/([^/]+)$/.exec(route);
    if (someone) {
      const found = site.accounts.get(someone[1].toLowerCase());
      return found ? json(jq({ login: found.login, type: found.__typename }, picked)) : refusal(404, "Not Found");
    }
    const place = /^repos\/([^/]+\/[^/]+)(?:\/(.+))?$/.exec(route);
    const found = place && site.repos.find((one) => same(one.nameWithOwner, place[1]));
    if (!place || !found) return refusal(404, "Not Found");
    const part = place[2];
    if (!part) return json(jq({ full_name: found.nameWithOwner }, picked));
    if (part === "teams") {
      if (!site.scopes.includes("read:org")) return refusal(404, "Not Found");
      const teams = Object.keys(org(ownerOf(found.nameWithOwner)).teams);
      return json(teams.slice(0, Number(new URLSearchParams(search).get("per_page") ?? 30)).map((slug) => ({ slug })));
    }
    const runAt = /^actions\/runs\/(\d+)$/.exec(part);
    if (runAt) {
      const one = site.runs.find(({ id }) => id === Number(runAt[1]));
      return one ? json(jq({ run_attempt: one.attempt }, picked)) : refusal(404, "Not Found");
    }
    const requested = /^pulls\/(\d+)\/requested_reviewers$/.exec(part);
    const pull = requested && site.prs.find((one) => same(one.repo, found.nameWithOwner) && one.number === Number(requested[1]));
    if (requested && pull && (method === "POST" || method === "DELETE")) {
      const asked = JSON.parse(input) as { reviewers: string[]; team_reviewers: string[] };
      const owner = ownerOf(found.nameWithOwner);
      const who = [...asked.reviewers, ...asked.team_reviewers.map((slug) => `${owner}/${slug}`)];
      if (method === "POST") {
        const strangers = asked.reviewers.filter((login) => !org(owner).members.some((member) => same(member, login)));
        if (strangers.length || asked.team_reviewers.some((slug) => !org(owner).teams[slug]))
          return refusal(422, "Reviews may only be requested from collaborators. One or more of the users or teams you specified is not a collaborator of the acme/shop repository.");
        pull.reviewRequests.push(...who.filter((login) => !pull.reviewRequests.some(({ reviewer: one }) => same(one, login))).map((login) => ({ reviewer: login })));
      } else pull.reviewRequests = pull.reviewRequests.filter(({ reviewer: one }) => !who.some((login) => same(login, one)));
      return json({ number: pull.number });
    }
    return refusal(404, "Not Found");
  }

  // gh's own commands, as far as Attention Span uses them.
  function command(args: string[], me: string): CliAnswer {
    const fields = option(args, "--json")?.split(",");
    const pick = (value: Record<string, unknown>) => json(Object.fromEntries(fields!.map((name) => [name, value[name]])));
    if (args[0] === "repo" && args[1] === "view") {
      const found = site.repos.find((one) => same(one.nameWithOwner, args[2]));
      return found
        ? pick({ defaultBranchRef: { name: found.defaultBranch } })
        : { code: 1, stdout: "", stderr: `GraphQL: Could not resolve to a Repository with the name '${args[2]}'. (repository)\n` };
    }
    if (args[0] === "run") {
      const one = site.runs.find(({ id }) => id === Number(args[2]));
      if (!one) return { code: 1, stdout: "", stderr: `HTTP 404: Not Found\n` };
      if (args[1] === "view") return { code: 0, stdout: one.log, stderr: "" };
      one.attempt += 1;
      // Its failed jobs with --failed, else all of them.
      const again = (each: Check) => each.run === one.id && (failing(each) || !args.includes("--failed"));
      for (const pull of site.prs) for (const each of head(pull).checks) if (again(each)) Object.assign(each, { status: "QUEUED", conclusion: null });
      return { code: 0, stdout: "", stderr: "" };
    }
    const one = numbered(args);
    if (!one) return { code: 1, stdout: "", stderr: `GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}. (repository.issueOrPullRequest)\n` };
    if (args[1] === "view") return pick({ body: one.body, comments: one.comments.map(({ author, body }) => ({ author: { login: author }, body })) });
    if (args[0] === "pr" && args[1] === "checks") {
      const checks = head(one as PullRequest).checks;
      const bucket = (each: Check) => (pending(each) ? "pending" : failing(each) ? "fail" : each.conclusion === "SKIPPED" ? "skipping" : "pass");
      const link = (each: Check) => (each.run ? `https://github.com/${one.repo}/actions/runs/${each.run}/job/1` : `https://ci.example/${each.name}`);
      const code = checks.some((each) => bucket(each) === "fail") ? 1 : checks.some((each) => bucket(each) === "pending") ? 8 : 0;
      return { ...json(checks.map((each) => ({ name: each.name, bucket: bucket(each), link: link(each) }))), code };
    }
    if (args[0] !== "issue") return { code: 1, stdout: "", stderr: `unknown command ${args.join(" ")}\n` };
    if (args[1] === "edit") {
      const add = option(args, "--add-assignee");
      const remove = option(args, "--remove-assignee");
      if (add) assigned(one, me, add === "@me" ? me : add);
      if (remove) assigned(one, me, remove === "@me" ? me : remove, false);
      return { code: 0, stdout: `${url(one)}\n`, stderr: "" };
    }
    if (args[1] === "close") {
      if (one.state !== "OPEN") return { code: 0, stdout: "", stderr: `! Issue ${one.repo}#${one.number} (${one.title}) is already closed\n` };
      const said = option(args, "--comment");
      if (said) one.comments.push(comment(me, said, stamp()));
      closed(one, me, { reason: option(args, "--reason") === "not planned" ? "NOT_PLANNED" : "COMPLETED" });
      return { code: 0, stdout: "", stderr: `✓ Closed issue ${one.repo}#${one.number} (${one.title})\n` };
    }
    if (args[1] === "reopen") {
      reopened(one, me);
      return { code: 0, stdout: "", stderr: `✓ Reopened issue ${one.repo}#${one.number} (${one.title})\n` };
    }
    return { code: 1, stdout: "", stderr: `unknown command ${args.join(" ")}\n` };
  }

  // gh as `spawn` starts it.
  const spawn = (args: string[]) => {
    if (site.missing) {
      const made = child(args, () => null);
      queueMicrotask(() => made.emit("error", Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" })));
      return made;
    }
    const made = child(args, (asked, input) => {
      const said = (answer: CliAnswer | null) => (answer === null && site.unanswered.add(made), answer);
      if (!site.later) return said(answering(asked, input));
      site.most = Math.max(site.most, ++site.running);
      return new Promise((resolve) =>
        setImmediate(() => {
          site.running--;
          resolve(said(answering(asked, input)));
        }),
      );
    });
    const kill = made.kill;
    made.kill = () => (site.unanswered.delete(made), kill());
    return made;
  };

  for (const login of ["me", "alice", "bob", "carol", "dave"]) user(login);
  user("reviewbot", { __typename: "Bot" });
  repo(SHOP);
  return Object.assign(site, { user, org, repo, pr, issue, comment, thread, review, commit, board, run, closed, reopened, assigned, answering, spawn, head, ago, url });
}
export type GitHub = ReturnType<typeof gitHub>;
