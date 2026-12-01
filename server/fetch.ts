import type { GithubColor } from "../shared/attention";
import { type AttentionConfig, nextUpField } from "../shared/config";
import { itemKey } from "../shared/identity";
import { named, sameName } from "../shared/names";
import type { IssueField } from "../shared/setup";
import type { graphql, GraphqlFailure, graphqlResult } from "./gh";
import { issueBoardIds } from "./github-adapter";
import type { AssignmentSubject, Details, HistoryResult, LinkedIssue, LiveResult, MergeStateStatus, PullRequestNode, ReferencedIssue, ReopenSubject } from "./github-types";
import { weigh } from "./left-out";
import { searchWithProjects } from "./projects";
import {
  ASSIGNMENT_BATCH,
  assignmentsQuery,
  type CheckContext,
  detailsQuery,
  HISTORY_SEARCHES,
  issueFieldsQuery,
  MERGE_STATE_BATCH,
  mergeStateQuery,
  mergeUnclaimed,
  missingProjectScope,
  type OrgFields,
  prKey,
  PROJECTS_PROBE,
  projectStatusesQuery,
  type ProjectStatusesResult,
  REFERENCED_BATCH,
  referencedIssuesQuery,
  reopenQuery,
  requiredChecks,
  type SearchName,
  searchQuery,
  searchVariables,
  type UnclaimedSearch,
} from "./queries";
import { type IssueRef, mergedToLookUp, toLookUp } from "./references";
import { OtherAccount, type Partly } from "./source";

// What the service asks GitHub, one request shape each [GH-01]. Previews answer from made-up data instead (fixture.ts).

export interface Gh {
  graphql: typeof graphql;
  graphqlResult: typeof graphqlResult;
}

export type ProbeResult = Awaited<ReturnType<typeof graphqlResult<{ viewer: { projectsV2: unknown } | null }>>> | Error;

// What a refresh learns about reading projects [NXT-12]: whether to, what went wrong, and a search that had to go without.
export interface ProjectsReport {
  on: boolean;
  problems: string[];
  failed(message: string): void;
}

export interface GitHub {
  // The account gh is signed in as, for My repos [NXT-04].
  login(): Promise<string>;
  // Whether the gh login may read projects [NXT-12].
  probeProjects(): Promise<ProbeResult>;
  // `partly` hears what it goes on without, or in spite of.
  live(config: AttentionConfig, now: Date, unclaimed: UnclaimedSearch[], projects: ProjectsReport, partly?: Partly): Promise<{ data: LiveResult; details: Details }>;
  // Who has these PRs and issues, and which of these PRs reopened, by node id [HIS-07]: null when it's gone or hidden, left
  // out when the lookup failed. A batch per request [GH-01].
  hands(ids: string[], missed?: (id: string) => void): Promise<Map<string, AssignmentSubject | null>>;
  reopenings(ids: string[], missed?: (id: string) => void): Promise<Map<string, ReopenSubject | null>>;
  // From the oldest week's Monday in the device's `timeZone` [HIS-01].
  history(config: AttentionConfig, now: Date, timeZone: string, partly?: Partly): Promise<HistoryResult>;
  // The issues Wrap up asks to close, looked up again on the live refresh: closed since, or a PR opened for them [ATT-24].
  issues(refs: IssueRef[], partly?: Partly): Promise<Record<string, ReferencedIssue>>;
  // The single-select fields of these orgs, merged by name [NXT-04].
  issueFields(owners: string[]): Promise<IssueField[]>;
}

// Anything a refresh waits on, without a shorter limit of its own, so a stuck gh fails it and a later one can start.
const ANSWER_TIMEOUT_MS = 60_000;
// A lookup GitHub answers with nothing and no error, this many refreshes in a row, is taken as gone. Counted in memory: a
// restart only starts the count over.
const SILENT_TIMES = 3;
// The check waits this long at most, as the refresh waits on it.
const PROBE_TIMEOUT_MS = 10_000;
// A search with projects, or a batch of boards' statuses, waits this long at most before the refresh goes on without them.
const PROJECTS_SEARCH_TIMEOUT_MS = 20_000;
const BOARDS_PER_REQUEST = 50;
// Batches of boards asked at once, so many boards don't burst requests [GH-01].
const BOARD_BATCHES_AT_ONCE = 2;

// Problems in GitHub's own words, for the log, once for as long as they stay the same: an error's id and time don't count.
const logged = new Map<string, string>();
function log(what: string, problems: string[]): void {
  const same = problems.map((problem) => problem.replace(/`[^`]*`|\d{2,}/g, "")).sort().join();
  if (problems.length && same !== logged.get(what)) console.error(`${what}:`, problems.join("; "));
  if (problems.length) logged.set(what, same);
  else logged.delete(what);
}
// What's only hidden from me isn't one.
const logErrors = (what: string, failures: GraphqlFailure[]) => log(`GitHub answered ${what} with errors`, failures.filter(({ type }) => type !== "FORBIDDEN").map((failure) => JSON.stringify(failure)));

// A search's answer. One with something left out that I'd act on fails the refresh, so the last list stays [FRESH-01].
function found<T extends object>(gh: Gh, names: readonly SearchName[], variables: Record<string, string>, partly: Partly, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T> {
  const judge = (failures: GraphqlFailure[], data: T) => {
    const { missing, beside, unread } = weigh(data, failures);
    logErrors(names.length === 1 ? variables[names[0]] : names.join(", "), failures);
    if (missing.length) throw new Error(missing.join(" "));
    for (const pr of unread) (pr as PullRequestNode).unread = true;
    beside.forEach((said) => partly(...said));
  };
  return gh.graphql<T>(searchQuery(names, true), variables, { judge, timeoutMs });
}

// The time requests have together, counting only while any of them runs.
export function timeFor(ms: number) {
  let [left, running, since] = [ms, 0, 0];
  return {
    left: () => left - (running ? Date.now() - since : 0),
    async spend<T>(work: () => Promise<T>): Promise<T> {
      if (!running++) since = Date.now();
      try {
        return await work();
      } finally {
        if (!--running) left -= Date.now() - since;
      }
    },
  };
}
type Time = ReturnType<typeof timeFor>;

export function gitHub(gh: Gh): GitHub {
  // What a live refresh's lookups have left, before and after its answer.
  let time = timeFor(ANSWER_TIMEOUT_MS);
  const silent = new Map<string, number>();
  const silence = (id: string): boolean => {
    const times = (silent.get(id) ?? 0) + 1;
    silent.set(id, times);
    return times >= SILENT_TIMES && silent.delete(id);
  };
  // Each kind of lookup by id, and what it heard nothing of.
  const byId = async <N>(kind: string, ids: string[], query: (batch: string[]) => string, missed: ((id: string) => void) | undefined, what: string) => {
    const found = await lookupBatches<string, N>(oneAccount(gh, account), ids, "a", query, { size: ASSIGNMENT_BATCH, time, missed: (id) => (silent.delete(kind + id), missed?.(id)), gone: (id) => silence(kind + id), what });
    for (const id of found.keys()) silent.delete(kind + id);
    return found;
  };
  // Whose the last live answer is, for the lookups after it [PRIV-01].
  let account: string | undefined;
  return {
    login: async () => (await gh.graphql<{ viewer: { login: string } }>("{ viewer { login } }", {}, { timeoutMs: ANSWER_TIMEOUT_MS })).viewer.login,
    // Given PROBE_TIMEOUT_MS, so a stuck gh can't hold up the refresh waiting on it.
    probeProjects: () => gh.graphqlResult<{ viewer: { projectsV2: unknown } | null }>(PROJECTS_PROBE, {}, { timeoutMs: PROBE_TIMEOUT_MS }).catch((error: Error) => error),
    live: async (config, now, unclaimed, projects, partly = () => {}) => {
      time = timeFor(ANSWER_TIMEOUT_MS);
      const live = await searchLive(oneAccount(gh), config, now, unclaimed, projects, partly, time);
      account = live.data.viewer.login;
      return live;
    },
    hands: (ids, missed) => byId("hands ", ids, assignmentsQuery, missed, "Couldn't look up who changed my work"),
    reopenings: (ids, missed) => byId("reopened ", ids, reopenQuery, missed, "Couldn't check whether a closed PR reopened"),
    history: (config, now, timeZone, partly = () => {}) => searchHistory(oneAccount(gh), config, now, timeZone, partly),
    issueFields: (owners) => issueFields(gh, owners),
    issues: (refs, partly = () => {}) => lookUpIssues(oneAccount(gh, account), refs, partly, time),
  };
}

// gh for one refresh: every answer that says whose it is must be `login`'s, else the first one's, or it fails [PRIV-01].
function oneAccount(gh: Gh, login?: string): Gh {
  const check = <T>(data: T): T => {
    const by = (data as { viewer?: { login?: string } } | null)?.viewer?.login;
    login ??= by;
    if (by && !sameName(by, login)) throw new OtherAccount("gh changed accounts during the refresh.");
    return data;
  };
  return {
    graphql: async (...ask) => check(await gh.graphql(...ask)),
    graphqlResult: async (...ask) => {
      const answer = await gh.graphqlResult(...ask);
      check(answer.data);
      return answer;
    },
  } as Gh;
}

// One request per search, in parallel. The details request starts once the searches it needs are back [GH-01].
export async function searchLive(gh: Gh, config: AttentionConfig, now: Date, unclaimed: UnclaimedSearch[], projects: ProjectsReport, partly: Partly, time: Time): Promise<{ data: LiveResult; details: Details }> {
  const all = searchVariables(config, now);
  // Next up's searches read projects too, when they can [NXT-12]. Projects are extra, so they can never cost the search:
  // whatever goes wrong with them (the scope gone since the check, an org's SSO, no results at all), the search runs again
  // without them and Settings says why. Boards the token can't see come back empty and are left out.
  const pickable = async <K extends "assigned" | "unclaimed">(name: K, query: string): Promise<Pick<LiveResult, K>> => {
    const began = Date.now();
    const plain = () => found<Pick<LiveResult, K>>(gh, [name], { [name]: query }, partly, Math.max(1, ANSWER_TIMEOUT_MS - (Date.now() - began)));
    if (!projects.on) return plain();
    // An error about its boards costs the boards, unless GitHub leaves out the whole issue with them.
    const onBoards = (failure: GraphqlFailure) => !!failure.path?.includes("projectItems");
    // Else it's asked without them only this time.
    let aboutBoards = false;
    const whole = (result: Pick<LiveResult, K>, failures: GraphqlFailure[]) => {
      if (!result[name]) return false;
      const { missing, beside } = weigh(result, failures.filter((failure) => !onBoards(failure)));
      const lost = failures.some((failure) => onBoards(failure) && !result[name].nodes[Number(failure.path![2])]);
      aboutBoards = lost && missing.length === 0;
      if (lost || missing.length) return false;
      beside.forEach((said) => partly(...said));
      return true;
    };
    // Bounded, so a stuck request falls back rather than hold up the refresh.
    const withProjects = () => gh.graphqlResult<Pick<LiveResult, K>>(searchQuery([name], true, { projects: true }), { [name]: query }, { timeoutMs: PROJECTS_SEARCH_TIMEOUT_MS });
    const { data, failure, partly: boards } = await searchWithProjects(withProjects, plain, whole);
    const problems = [boards ?? [], failure ?? []].flat();
    projects.problems.push(...problems);
    log(`Searching ${query} with projects`, problems);
    if (failure && (aboutBoards || missingProjectScope(failure))) projects.failed(failure);
    return data;
  };
  const search = (name: keyof typeof all): Promise<Partial<LiveResult>> =>
    name === "assigned" ? pickable(name, all[name]) : found<Partial<LiveResult>>(gh, [name], { [name]: all[name] }, partly);
  // One per Next up source [NXT-09].
  const searchUnclaimed = async (): Promise<Partial<LiveResult>> => {
    const results = await Promise.all(unclaimed.map(async ({ source, query }) => ({ source, nodes: (await pickable("unclaimed", query)).unclaimed.nodes })));
    return { unclaimed: { nodes: mergeUnclaimed(results) } };
  };
  const merge = (parts: Partial<LiveResult>[]) => Object.assign({}, ...parts) as LiveResult;
  const forDetails = Promise.all([search("mine"), search("reviews"), search("assigned"), searchUnclaimed()]);
  const others = Promise.all([search("mentions"), search("involved"), search("asked"), search("opened"), search("ended"), search("closedIssues")]);
  const afterThem = forDetails.then((parts) => details(gh, config, merge(parts), projects, partly, time));
  const [first, rest, read] = await Promise.all([forDetails, others, afterThem]);
  return { data: merge([...first, ...rest]), details: read };
}

function variables(config: AttentionConfig, names: readonly Exclude<SearchName, "unclaimed">[], now: Date, timeZone: string): Record<string, string> {
  const all = searchVariables(config, now, timeZone);
  return Object.fromEntries(names.map((name) => [name, all[name]]));
}

// Behind counts [UPS-07], required checks [PRS-14], issue field option order [NXT-02] and colors [NXT-10], and the Status
// options of the boards Next up's issues are on [NXT-03].
async function details(gh: Gh, config: AttentionConfig, data: Pick<LiveResult, "mine" | "reviews" | "assigned" | "unclaimed">, { on, problems }: ProjectsReport, partly: Partly, time: Time): Promise<Details> {
  const prs = data.mine.nodes.filter((pr) => pr?.headRefName && !pr.isCrossRepository);
  // Priority's colors tint its pill, so its options are asked for even when the config orders it.
  const effort = nextUpField(config, "effort");
  const needsOptions = !!nextUpField(config, "priority") || (!!effort && !effort.order);
  const issues = [...data.unclaimed.nodes, ...data.assigned.nodes];
  const orgs = needsOptions ? [...new Set(issues.map((issue) => issue?.repository?.nameWithOwner.split("/")[0]).filter(Boolean))] : [];
  // Others' PRs too: one asking for my review can sit atop my stack and say which issue it closes [ATT-03].
  const refs = toLookUp([...data.mine.nodes, ...data.reviews.nodes].filter((pr) => pr?.repository));
  const mergeState = mergeStates(gh, data.mine.nodes.filter((pr) => pr?.repository), partly, time);
  const statuses = on ? projectStatuses(gh, issueBoardIds(issues), problems, time) : Promise.resolve({});
  const { query, compares } = detailsQuery(prs, orgs as string[], refs);
  let failures: GraphqlFailure[] = [];
  const judge = (all: GraphqlFailure[]) => logErrors("my pull requests' details", (failures = all).filter(({ type }) => type !== "NOT_FOUND"));
  const asked = prs.length === 0 && orgs.length === 0 && refs.length === 0 ? {} : gh.graphql<Record<string, DetailsField>>(query, {}, { judge, timeoutMs: ANSWER_TIMEOUT_MS });
  const unchecked = new Set(prs.filter((pr) => !pr.commits?.nodes[0]?.commit.statusCheckRollup).map(prKey));
  const [result, states, boards] = await Promise.all([asked, mergeState, statuses]);
  return { ...readDetails(result, orgs as string[], compares, { failures, partly, refs, unchecked }), mergeState: states, projectStatuses: boards };
}

type DetailsField = {
  ref?: { compare: { behindBy: number } | null } | null;
  issueFields?: { nodes: { name?: string; options?: { name: string; color?: GithubColor }[] }[] };
  issueOrPullRequest?: (LinkedIssue & { state?: string }) | null;
  pullRequest?: { commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: CheckContext[] } } | null } }[] } } | null;
} | null;

// The details request's answer, by alias: `compares` maps a PR's aliases to its key, and org fields come back as o0, o1,
// … in the order `orgs` were asked for. Nothing it couldn't read fails the refresh: only how far a PR is behind could make
// its card wrong, so that's unknown then. A branch, repository or org that's hidden from me or not there isn't a failure.
export function readDetails(
  result: Record<string, DetailsField>,
  orgs: string[],
  compares: Record<string, string>,
  { failures = [], partly = () => {}, refs = [], unchecked = new Set() }: { failures?: GraphqlFailure[]; partly?: Partly; refs?: IssueRef[]; unchecked?: Set<string> } = {},
): Omit<Details, "mergeState" | "projectStatuses"> {
  const failed = failures.filter(({ type }) => type !== "FORBIDDEN" && type !== "NOT_FOUND");
  // A PR without checks has none to be required (`unchecked`).
  const isRead: Record<string, (value: DetailsField, alias: string) => boolean> = {
    c: (value) => typeof value?.ref?.compare?.behindBy === "number",
    r: (value, alias) => unchecked.has(compares[alias]) || !!value?.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes.every(Boolean),
    i: (value) => !!value?.issueOrPullRequest,
    o: (value) => !!value?.issueFields,
  };
  // By each field's own error, or any that doesn't say whose it is.
  const unread = Object.keys(result).filter((alias) => isRead[alias.replace(/\d+$/, "")]?.(result[alias], alias) === false && failed.some(({ path }) => !path || path[0] === alias));
  // Hidden from me, unless that's only whether a check is required: unknown too, and not said.
  const hidden = Object.keys(result).filter((alias) => isRead[alias.replace(/\d+$/, "")]?.(result[alias], alias) === false && failures.some(({ type, path }) => type === "FORBIDDEN" && path?.[0] === alias && !path.includes("isRequired")));
  const say = (kind: string, sentence: (names: string) => string, name: (alias: string, index: number) => string, settled = false) => {
    const of = unread.filter((alias) => alias[0] === kind);
    if (of.length) partly(sentence(named(of.map((alias) => name(alias, Number(alias.slice(1)))))), settled);
  };
  say("c", (names) => `Couldn't tell how far it's behind: ${names}.`, (alias) => compares[alias]);
  say("r", (names) => `Couldn't tell which checks are required: ${names}.`, (alias) => compares[alias]);
  say("i", (names) => `Couldn't look up ${names}.`, (_alias, index) => itemKey(refs[index].repo, refs[index].number), true);
  say("o", (names) => `Couldn't read the issue fields of ${names}.`, (_alias, index) => orgs[index], true);
  if (failed.length && unread.length === 0) partly("GitHub reported a problem with your pull requests' details.", true);
  const found: Omit<Details, "mergeState" | "projectStatuses"> = { behind: {}, fieldOptions: {}, fieldColors: {}, issues: {}, checks: {} };
  for (const [alias, value] of Object.entries(result)) {
    const org = /^o\d+$/.test(alias) ? orgs[Number(alias.slice(1))].toLowerCase() : null;
    const behindBy = value?.ref?.compare?.behindBy;
    if (alias[0] === "c" && [...unread, ...hidden].includes(alias)) found.behind[compares[alias]] = null;
    if (alias[0] === "r" && hidden.includes(alias)) found.checks[compares[alias]] = null;
    if (typeof behindBy === "number") found.behind[compares[alias]] = behindBy;
    const contexts = value?.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes;
    // One GitHub won't say is required leaves that unknown of all, so every check counts.
    if (contexts?.every(Boolean)) found.checks[compares[alias]] = requiredChecks(contexts);
    for (const field of value?.issueFields?.nodes ?? []) {
      if (!org || !field.name || !field.options) continue;
      (found.fieldOptions[org] ??= {})[field.name] = field.options.map((o) => o.name);
      (found.fieldColors[org] ??= {})[field.name] = Object.fromEntries(field.options.flatMap((o) => (o.color ? [[o.name, o.color]] : [])));
    }
    const issue = value?.issueOrPullRequest; // empty for a PR
    if (issue?.state === "OPEN") found.issues[prKey(issue)] = { number: issue.number, title: issue.title, url: issue.url, repository: issue.repository };
  }
  return found;
}

// Each board's Status options, once per board [NXT-03, GH-01]. A board that can't be read lists no statuses; the whole
// request failing costs only the filter's statuses, never the refresh.
// Bounded in time, so it can't hold up the refresh, in size, a batch of boards per request, and in how many go at once.
export async function projectStatuses(gh: Gh, ids: string[], problems: string[], time?: Time): Promise<Details["projectStatuses"]> {
  const found = await lookupBatches<string, NonNullable<ProjectStatusesResult[string]>>(gh, ids, "b", projectStatusesQuery, {
    size: BOARDS_PER_REQUEST,
    atOnce: BOARD_BATCHES_AT_ONCE,
    timeoutMs: PROJECTS_SEARCH_TIMEOUT_MS,
    time,
    what: "Reading boards",
    problem: (message) => problems.push(message),
  });
  return Object.fromEntries([...found].flatMap(([id, board]) => (board?.field?.options ? [[id, board.field.options]] : [])));
}

// History's searches, then whether the issues my merged PRs close are still open, so Wrap up can offer to close one
// whose work is done [HIS-01, ATT-24]. A lookup that fails only leaves those out until the next fetch.
async function searchHistory(gh: Gh, config: AttentionConfig, now: Date, timeZone: string, partly: Partly): Promise<HistoryResult> {
  const data = await found<HistoryResult>(gh, HISTORY_SEARCHES, variables(config, HISTORY_SEARCHES, now, timeZone), partly);
  // Search answers {} for what isn't a PR or issue.
  const refs = mergedToLookUp(data.merged.nodes.filter((pr) => pr?.repository), data.closed.nodes.filter((issue) => issue?.repository));
  if (refs.length === 0) return data;
  return { ...data, referenced: await lookUpIssues(gh, refs, partly) };
}

// Issues by reference, a batch per request: whether each is open, and the open PRs GitHub links to it [ATT-24, GH-01].
// What a failed request asked about is left out, so it's taken as unknown, never as closed or free.
async function lookUpIssues(gh: Gh, refs: IssueRef[], partly: Partly, time?: Time): Promise<Record<string, ReferencedIssue>> {
  if (refs.length === 0) return {};
  const missed: IssueRef[] = [];
  const found = await lookupBatches<IssueRef, { issueOrPullRequest: Partial<ReferencedIssue> | null }>(gh, refs, "i", referencedIssuesQuery, {
    size: REFERENCED_BATCH,
    time,
    missed: (ref) => missed.push(ref),
    what: "Couldn't check the issues my merged PRs close",
  });
  if (missed.length) partly(`Couldn't tell whether it's still open: ${named(missed.map(({ repo, number }) => itemKey(repo, number)))}.`);
  return Object.fromEntries([...found].flatMap(([, node]) => (node?.issueOrPullRequest?.repository ? [[prKey(node.issueOrPullRequest as ReferencedIssue), node.issueOrPullRequest as ReferencedIssue]] : [])));
}

// My PRs' merge state, a few per request in parallel, as GitHub only works it out for a few at a time; search's answer
// for more is BLOCKED for all [PRS-13]. A request that fails leaves its PRs to search's answer.
async function mergeStates(gh: Gh, prs: PullRequestNode[], partly: Partly, time: Time): Promise<Details["mergeState"]> {
  const missed: PullRequestNode[] = [];
  const found = await lookupBatches<PullRequestNode, { pullRequest: { mergeStateStatus?: MergeStateStatus } | null }>(gh, prs, "m", mergeStateQuery, {
    size: MERGE_STATE_BATCH,
    atOnce: Infinity,
    time,
    missed: (pr) => missed.push(pr),
    what: "Couldn't check whether my PRs can merge",
  });
  if (missed.length) partly(`Couldn't tell whether it can merge: ${named(missed.map(prKey))}.`);
  return Object.fromEntries([...found].flatMap(([pr, node]) => (node?.pullRequest?.mergeStateStatus ? [[prKey(pr), node.pullRequest.mergeStateStatus]] : [])));
}

// Nodes asked for `size` to a request, `atOnce` requests at a time, each aliased `prefix` and its index in the batch
// [GH-01]. Answers each item's node, or null when GitHub says it can't find it, as that one is gone for good. An item whose
// request, or own field, failed, or that has no answer, is left out, to be asked again next refresh. `problem` hears what went wrong, which is logged as `what`, and `missed` each one left out
// but what's hidden from me or answered with nothing; `gone` decides when that means it's gone. All within `time`.
export async function lookupBatches<T, N>(
  gh: Gh,
  items: T[],
  prefix: string,
  query: (batch: T[]) => string,
  { size, atOnce = 1, timeoutMs = ANSWER_TIMEOUT_MS, time = timeFor(ANSWER_TIMEOUT_MS), what, problem, missed, gone: isGone }: { size: number; atOnce?: number; timeoutMs?: number; time?: Time; what?: string; problem?: (message: string) => void; missed?: (item: T) => void; gone?: (item: T) => boolean },
): Promise<Map<T, N | null>> {
  const batches = Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
  const heard: string[] = [];
  const hear = (message: string) => (heard.push(message), problem?.(message));
  const read = async (batch: T[]): Promise<[T, N | null][]> => {
    try {
      const within = Math.min(timeoutMs, time.left());
      if (within <= 0) throw new Error("No time left to ask.");
      const { data, errors, failures } = await gh.graphqlResult<Record<string, N | null>>(query(batch), {}, { timeoutMs: within });
      if (errors.length) hear(errors.join("; "));
      return batch.flatMap((item, index) => {
        const alias = `${prefix}${index}`;
        const node = data?.[alias] ?? null;
        // An error that doesn't say which failed may be any's.
        const failed = failures.some(({ path, type }) => !path || (path[0] === alias && type !== "NOT_FOUND"));
        const gone = failures.some(({ path, type }) => path?.length === 1 && path[0] === alias && type === "NOT_FOUND");
        const own = failures.filter(({ path }) => path?.[0] === alias);
        const silent = !failed && node === null && own.length === 0;
        if (!failed && (node !== null || gone || (silent && isGone?.(item)))) return [[item, node]];
        if (!silent && !own.some(({ type }) => type === "FORBIDDEN")) missed?.(item);
        return [];
      });
    } catch (error) {
      if (error instanceof OtherAccount) throw error;
      hear((error as Error).message);
      if (missed) batch.forEach(missed);
      return [];
    }
  };
  const found: [T, N | null][] = [];
  await time.spend(async () => {
    for (let at = 0; at < batches.length; at += atOnce) for (const answer of await Promise.all(batches.slice(at, at + atOnce).map(read))) found.push(...answer);
  });
  if (what) log(what, heard);
  return new Map(found);
}

// The fields settings offers for Next up, merged by name across orgs [NXT-04]. No orgs, no request.
async function issueFields(gh: Gh, owners: string[]): Promise<IssueField[]> {
  if (owners.length === 0) return [];
  return mergeIssueFields(owners, await gh.graphql<Record<string, OrgFields>>(issueFieldsQuery(owners)));
}

// Each org's fields as o0, o1, … in the order of `owners`, merged by name, case aside; a field without options isn't one.
export function mergeIssueFields(owners: string[], result: Record<string, OrgFields>): IssueField[] {
  const merged = new Map<string, IssueField>();
  owners.forEach((org, index) => {
    for (const field of result[`o${index}`]?.issueFields?.nodes ?? []) {
      if (!field.name || !field.options) continue;
      const known = merged.get(field.name.toLowerCase());
      if (known) known.orgs.push(org);
      else merged.set(field.name.toLowerCase(), { name: field.name, options: field.options.map((option) => option.name), orgs: [org] });
    }
  });
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

