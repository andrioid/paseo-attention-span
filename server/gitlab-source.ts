import { GITHUB_HOST, repoPlace } from "../shared/identity";
import { named, sameName } from "../shared/names";
import type { CliStatus, HostCli } from "../shared/setup";
import {
  type AssignedIssue,
  asksMe,
  assigned,
  change,
  type ClosedWorkItem,
  type Context,
  conversation,
  ended,
  endedIssue,
  type EndedMergeRequest,
  involved,
  type IssueThread,
  listed,
  type MergeRequest,
  type MergeRequestThread,
  type Nodes,
  person,
  scopesRanked,
} from "./gitlab-adapter";
import { gitLabActions } from "./gitlab-actions";
import { type Ask, contextOf, gitLabAsk, otherAccount, signIn } from "./gitlab-ask";
import { gitLabContext, gitLabDefaultBranch, gitLabDetails } from "./gitlab-context";
import { gitLabCoverage, labelScopes } from "./gitlab-coverage";
import { closers as closersOf, gitLabHistory, lookUpHands, lookUpIssues, lookUpReopenings, present, refsOf, stillOpen } from "./gitlab-lookups";
import { covering, type LastRead, unclaimedIssues, unclaimedPlaces } from "./gitlab-unclaimed";
import { NoAnswer } from "./cli";
import { glabError, NoGlab, parsed, patient, type RunGlab } from "./glab";
import type { EndedChange, Person } from "./model";
import { type Adapter, type LiveAsk, type LiveFound, type Source, Waiting } from "./source";

// GitLab on the host glab is for, gitlab.com or a self-managed one: its requests (gitlab-queries.ts) made into models (gitlab-adapter.ts).

// Settings and the checklist wait on it, and a host that hangs would hold it up for good.
const STATUS_TIMEOUT_MS = 10_000;
// Who closed a merge request is asked of at most this many a refresh, and of each once. One that couldn't be read is asked
// again after half an hour, then twice as long each time, up to a day.
const CLOSERS = 10;
// Requests a refresh keeps for what changed hands, reopened or is asked about closing.
const KEPT = 3;
const closerWaitMs = (failures: number) => Math.min(30 * 60_000 * 2 ** (failures - 1), DAY_MS);
// GitLab's lists come from its database, unlike GitHub's search.
const SETTLE_MS = 5_000;

const cli = (host: string): HostCli => ({ name: "glab", title: "GitLab CLI", site: host === "gitlab.com" ? "GitLab" : host, signIn: signIn(host), install: "https://gitlab.com/gitlab-org/cli" });

// A host in `glab auth status`, checked by glab with a request to it.
interface AuthStatus {
  host: string;
  // "success" or "error".
  state: string;
  user?: string;
  error?: string;
  // "none" without a token, or with one glab can't get at.
  token_source?: string;
  api_endpoint?: string;
}

// Asks of that host only. Fails when glab can't tell; never having signed in there is an answer.
async function authStatus(run: RunGlab, host: string): Promise<AuthStatus | undefined> {
  const answer = await run(["auth", "status", "--hostname", host, "--output", "json"], { timeoutMs: STATUS_TIMEOUT_MS });
  const body = parsed<{ hosts?: AuthStatus[]; error?: { message?: string } }>(answer.stdout);
  if (Array.isArray(body?.hosts)) return body.hosts[0];
  const message = body?.error?.message;
  if (message && /authenticated/.test(message)) return undefined;
  throw new Error(message ?? (answer.code ? glabError(answer) : "glab auth status didn't answer in JSON"));
}

// No token, or one that's turned away.
const signedOut = ({ token_source, error }: AuthStatus) => token_source === "none" || /\b401\b|unauthorized|invalid token/i.test(error ?? "");

// A timeout in glab's own words.
const LATE = /time(?:d )?out|deadline exceeded/i;

// glab keeps tokens in the system's keyring where there is one, which a daemon started without my session can't open.
const KEYRING_HINT = "If glab works in your terminal, its token seems to be in a keyring the daemon can't reach.";

async function cliStatus(run: RunGlab, host: string, known: string | null, asked = authStatus(run, host)): Promise<CliStatus> {
  try {
    const status = await asked;
    if (status?.state === "success" && status.user)
      return { found: true, login: status.user, error: null, ...((await readsOnly(run, host, status)) ? { warning: "Its token can read but not write." } : {}) };
    const error = status?.error ?? `it isn't signed in to ${host}`;
    if (status && LATE.test(error)) return { found: true, login: null, error, unanswered: true };
    return { found: true, login: null, error: !status || status.token_source === "none" ? `${error}. ${KEYRING_HINT}` : error };
  } catch (error) {
    if (error instanceof Waiting && known) return { found: true, login: known, error: null };
    return { found: !(error instanceof NoGlab), login: null, error: (error as Error).message, ...(error instanceof NoAnswer ? { unanswered: true } : {}) };
  }
}

// Whether the token may read and not write, which GitLab says of a token asking about itself: an access token at one place, a
// sign-in through the browser at the other. Neither answers with the token. Not said where its scopes aren't known, as a
// fine-grained token's aren't.
async function readsOnly(run: RunGlab, host: string, { api_endpoint = `https://${host}/api/v4/` }: AuthStatus): Promise<boolean> {
  const scopesAt = async (endpoint: string) => {
    const answer = await run(["api", "--hostname", host, endpoint], { timeoutMs: STATUS_TIMEOUT_MS }).catch(() => null);
    const scopes = answer?.code === 0 ? parsed<{ scopes?: unknown }>(answer.stdout)?.scopes : null;
    return Array.isArray(scopes) ? scopes : null;
  };
  const [token, signedIn] = await Promise.all([scopesAt("personal_access_tokens/self"), scopesAt(api_endpoint.replace(/api\/v4\/?$/, "oauth/token/info"))]);
  const scopes = token ?? signedIn ?? [];
  return scopes.includes("read_api") && !scopes.includes("api");
}

const DAY_MS = 86_400_000;

// One refresh: a request per list and a few for where Next up looks, in parallel, however much is on them. `login` is who I was when last asked, for my assigned
// issues, which GitLab wants by name.
function gitLabLive(login: () => string | null): (ask: Ask, asked: LiveAsk) => Promise<LiveFound> {
  const lastRead: LastRead = new Map();
  // Merge request id and when it closed -> who closed it; undefined where GitLab doesn't know.
  const closers = new Map<string, Person | undefined>();
  // Those that couldn't be read: how often, and when each is due again.
  const unread = new Map<string, { failures: number; dueAt: number; hidden: boolean }>();

  const closing = ({ id, closedAt }: EndedChange) => `${id} ${closedAt}`;
  async function withCloser(ask: Ask, mr: EndedChange, now: Date | null, at: Context): Promise<EndedChange> {
    const id = closing(mr);
    if (!closers.has(id)) {
      if (!now) return mr;
      const project = encodeURIComponent(repoPlace(mr.repo).path);
      let hidden = true;
      const found = await ask.rest<{ closed_by?: { username: string; avatar_url?: string } | null }>(`projects/${project}/merge_requests/${mr.number}`, () => void (hidden = false));
      if (!found) {
        const failures = (unread.get(id)?.failures ?? 0) + 1;
        unread.set(id, { failures, dueAt: now.getTime() + closerWaitMs(failures), hidden });
        return mr;
      }
      unread.delete(id);
      // Empty is GitLab not knowing, rather than an account that's gone, whose work it gives to a Ghost User: so nobody's said to
      // have, me or anyone else.
      closers.set(id, person(found.closed_by && { username: found.closed_by.username, avatarUrl: found.closed_by.avatar_url }, at) ?? undefined);
    }
    const by = closers.get(id);
    return by ? { ...mr, by } : mr;
  }

  return async (ask, { now, config, projectRepos, login: last, partly }) => {
    const { host, list } = ask;
    const since = new Date(now.getTime() - config.mentionDays * DAY_MS).toISOString();
    const known = last ?? login();
    const issues = (me: string) => list<Nodes<AssignedIssue>, { closedIssues?: { workItems: Nodes<ClosedWorkItem> | null } | null }>("assigned", partly, { logins: [me], since });
    const { from, places } = unclaimedPlaces(config, projectRepos);
    const covered = covering(config);
    const [mine, reviews, over, todos, first, unclaimed] = await Promise.all([
      list<{ mine: Nodes<MergeRequest> | null }>("mine", partly),
      list<{ reviews: Nodes<MergeRequest> | null }>("reviews", partly),
      list<{ merged: Nodes<EndedMergeRequest> | null; closed: Nodes<EndedMergeRequest> | null }>("ended", partly, { since }),
      list<{ todos: Nodes<{ createdAt: string; target: MergeRequestThread | IssueThread | { __typename?: undefined } | null }> | null }>("todos", partly),
      known ? issues(known) : null,
      unclaimedIssues(ask, places, lastRead, partly),
    ]);
    const { me } = mine;
    // Signed in as someone else since, or not known before.
    const own = first && sameName(known, me.username) ? first : await issues(me.username);
    if ([reviews, over, todos, own, unclaimed].some((answer) => answer.me && !sameName(answer.me.username, me.username))) throw otherAccount(host);
    const lists = [mine.list.mine, reviews.list.reviews, over.list.merged, over.list.closed, todos.list.todos];
    if (lists.some((found) => !found)) throw new Error("GitLab left out a list.");

    ask.account = me.username;
    const at = contextOf(host, me);
    const merged = present(listed(over.list.merged).map((mr) => ended(mr, true, at))).filter((mr) => mr.closedAt >= since && covered(mr));
    const closed = present(listed(over.list.closed).map((mr) => ended(mr, false, at))).filter((mr) => mr.closedAt >= since && covered(mr));
    // Never asked first, then those due longest, so those that can't be read hold up no other.
    const due = (mr: EndedChange) => unread.get(closing(mr))?.dueAt ?? 0;
    const asking = closed
      .filter((mr) => !closers.has(closing(mr)) && due(mr) <= now.getTime())
      .sort((a, b) => due(a) - due(b))
      .slice(0, Math.max(0, Math.min(CLOSERS, ask.spare() - KEPT - 1)));
    const closedBy = await Promise.all(closed.map((mr) => withCloser(ask, mr, asking.includes(mr) ? now : null, at)));
    const unsaid = closed.filter((mr) => unread.get(closing(mr))?.hidden === false).map(({ key }) => key);
    // A note of it never needs me.
    if (unsaid.length) partly(`Couldn't tell who closed ${named(unsaid)}.`, true);

    const ofMine = listed(mine.list.mine);
    const asksForMe = listed(reviews.list.reviews).filter((mr) => asksMe(mr, at));
    // A to-do only says where to look, and it's the discussions there that say whether I'm waited for [MEN-01]. What the lists
    // have is looked at anyway.
    const candidates = listed(todos.list.todos).flatMap(({ createdAt, target }) => (createdAt >= since && target && "id" in target && target.state === "opened" ? [target] : []));
    const looked = new Map([...candidates, ...ofMine, ...asksForMe].filter(({ updatedAt }) => updatedAt >= since).map((node) => [node.id, node]));
    const of = (found: MergeRequest[]) => present(found.map((mr) => change(mr, at))).filter(covered);
    const changes = { mine: of(ofMine), reviews: of(asksForMe) };
    // What descriptions close that GitLab doesn't link, as in a stack's upper ones.
    const all = [...changes.mine, ...changes.reviews];
    const linked = new Set(all.flatMap(({ linkedIssues }) => linkedIssues.map(({ key }) => key)));
    const described = new Set(all.flatMap((of) => of.closing).filter((key) => !linked.has(key)));
    const mineToDo = listed(own.list)
      .map((issue) => assigned(issue, at))
      .filter(covered);
    // With what's open to close each issue to pick up [NXT-10]. What isn't read of them isn't said.
    const taken = new Set(mineToDo.map(({ key }) => key));
    const pickable = scopesRanked([...mineToDo, ...unclaimed.issues(me).filter(({ key }) => !taken.has(key))]);
    const found = await lookUpIssues(ask, refsOf([...described, ...pickable.map(({ key }) => key)]), (names) => partly(`Couldn't look up ${names}.`, true), KEPT);
    const withChanges = pickable.map((issue) => ({ ...issue, openChanges: found[issue.key]?.openChanges ?? [] }));
    return {
      data: {
        viewer: person(me, at)!,
        ...changes,
        mentions: present([...looked.values()].map((node) => conversation(node, at))).filter(covered),
        involved: present(ofMine.map((mr) => conversation(mr, at)))
          .filter(covered)
          .map(involved),
        assigned: withChanges.slice(0, mineToDo.length),
        unclaimed: withChanges.slice(mineToDo.length),
        ended: [...merged, ...closedBy],
        endedIssues: present(closersOf(own.closedIssues).map((item) => endedIssue(item, at))).filter(covered),
        issues: Object.fromEntries(Object.entries(found).filter(([key, { open }]) => open && described.has(key))),
        boardStatuses: {},
      },
      unclaimedFrom: from,
    };
  };
}

// `login` is the account glab said it's signed in with when last asked, and `looked` its answer then.
function gitLabSource(run: RunGlab, host: string, login: () => string | null, looked: () => Promise<AuthStatus | undefined> | undefined): Source {
  const ask = gitLabAsk(run, host);
  const live = gitLabLive(login);
  // Asked to wait, glab can't check its sign-in, which says nothing of it.
  const status = (again = true) => cliStatus(run, host, login(), again ? undefined : looked());
  // The last live refresh's, which its lookups are part of.
  let turn = ask;
  return {
    ...gitLabCoverage(run, host),
    ...gitLabActions(run, ask.tapped, status),
    host,
    provider: "gitlab",
    cli: cli(host),
    settleMs: SETTLE_MS,
    followsUpdates: true,
    covers: true,
    cardsOf: (login) => void (ask.account = login),
    live: (asked) => live((turn = ask.refresh()), asked),
    hands: (ids, missed) => lookUpHands(turn, ids, missed),
    reopenings: (ids, missed) => lookUpReopenings(turn, ids, missed),
    history: gitLabHistory(ask, () => ask.account ?? login()),
    issues: (refs, partly) => lookUpIssues(turn, refs, stillOpen(partly)),
    issueFields: ({ config, projectRepos }) => labelScopes(ask.tapped, unclaimedPlaces(config, projectRepos).places),
    itemDetails: (subject, target, checks) => gitLabDetails(ask.tapped, subject, target, checks),
    defaultBranch: (repo) => gitLabDefaultBranch(ask.tapped, repo),
    sessionContext: (kind, target) => gitLabContext(ask.tapped, kind, target),
    cliStatus: (justLooked) => status(!justLooked),
  };
}

// glab's own host, like gh's one login: its default, or GITLAB_HOST. It's printed as it was set, which may be as an address. Null
// where it can't be asked: `glab api` takes no port with a host's name, and github.com is never GitLab's.
async function glabHost(run: RunGlab): Promise<string | null> {
  const answer = await run(["config", "get", "host"], { timeoutMs: STATUS_TIMEOUT_MS });
  if (answer.code !== 0) throw new Error(glabError(answer));
  const host = answer.stdout
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  return /^[\w.-]+$/.test(host) && host !== GITHUB_HOST ? host : null;
}

// The one GitLab there is: glab's host, while it's signed in there, and once it was, to say it's signed out.
export function gitLabHost(glab: RunGlab, now: () => number = Date.now): Adapter {
  const run = patient(glab, now);
  const sources = new Map<string, Source>();
  const logins = new Map<string, string>();
  const looked = new Map<string, Promise<AuthStatus | undefined>>();
  return {
    provider: "gitlab",
    source: (host) =>
      sources.get(host) ??
      sources
        .set(
          host,
          gitLabSource(
            run,
            host,
            () => logins.get(host) ?? null,
            () => looked.get(host),
          ),
        )
        .get(host)!,
    async hosts(listed) {
      looked.clear();
      try {
        const host = await glabHost(run);
        if (!host) return [];
        const known = listed.includes(host);
        const asked = authStatus(run, host);
        looked.set(host, asked);
        const status = await asked.catch((error: Error) => {
          if (known) return undefined;
          throw error;
        });
        // Short of being signed out, why it couldn't be reached is worth saying of one that was never listed.
        if (!known && status?.state === "error" && !signedOut(status)) throw new Error(status.error ?? `${host} couldn't be reached`);
        if (status?.user) logins.set(host, status.user);
        return known || status?.state === "success" ? [host] : [];
      } catch (error) {
        if (error instanceof NoGlab) return null;
        throw error;
      }
    },
  };
}
