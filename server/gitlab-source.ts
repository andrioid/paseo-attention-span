import { GITHUB_HOST, repoPlace } from "../shared/identity";
import { sameName } from "../shared/names";
import type { CliStatus, HostCli } from "../shared/setup";
import { type AssignedIssue, asksMe, assigned, change, type Context, conversation, ended, type EndedMergeRequest, involved, type IssueThread, listed, type MergeRequest, type MergeRequestThread, type Nodes, person, type User } from "./gitlab-adapter";
import { LISTS, OPTIONAL } from "./gitlab-queries";
import { gitLabQuery, glabError, NoGlab, parsed, type RunGlab } from "./glab";
import type { EndedChange, Person } from "./model";
import type { LiveAsk, LiveFound, SavedHost, Source } from "./source";

// GitLab's hosts, as glab is signed in to them, each a source: its requests (gitlab-queries.ts) made into models (gitlab-adapter.ts).

// Settings, the checklist and the list of hosts wait on it, and a host that hangs would hold it up for good.
const STATUS_TIMEOUT_MS = 10_000;
// A list of fifty busy merge requests took 18 s.
const QUERY_TIMEOUT_MS = 60_000;
// Who closed a merge request is asked of at most this many a refresh, and of each once.
const CLOSERS = 10;
// GitLab's lists come from its database, unlike GitHub's search.
const SETTLE_MS = 5_000;

const signIn = (host: string) => `glab auth login --hostname ${host}`;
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

// Fails when glab can't tell; signed in to none is an answer.
async function authStatus(run: RunGlab, which: string[]): Promise<AuthStatus[]> {
  const answer = await run(["auth", "status", ...which, "--output", "json"], { timeoutMs: STATUS_TIMEOUT_MS });
  const body = parsed<{ hosts?: AuthStatus[]; error?: { message?: string } }>(answer.stdout);
  if (Array.isArray(body?.hosts)) return body.hosts;
  const message = body?.error?.message;
  if (message && /authenticated/.test(message)) return [];
  throw new Error(message ?? glabError(answer));
}

// glab keeps tokens in the system's keyring where there is one, which a daemon started without my session can't open.
const keyringHint = (host: string) => `If glab works in your terminal, its token is in a keyring the daemon can't reach; ${signIn(host)} --insecure-storage keeps it in glab's own config file instead.`;

export async function cliStatus(run: RunGlab, host: string): Promise<CliStatus> {
  try {
    const [status] = await authStatus(run, ["--hostname", host]);
    if (status?.state === "success" && status.user) return { found: true, login: status.user, error: null, ...((await readsOnly(run, host, status)) ? { warning: "Its token can read but not write." } : {}) };
    const error = status?.error ?? `it isn't signed in to ${host}`;
    return { found: true, login: null, error: !status || status.token_source === "none" ? `${error}. ${keyringHint(host)}` : error };
  } catch (error) {
    return { found: !(error instanceof NoGlab), login: null, error: (error as Error).message };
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
const present = <T>(found: (T | null)[]): T[] => found.filter((one) => one !== null);

// One refresh: a request per list, in parallel, however much is on them. `login` is who I was when last asked, for my assigned
// issues, which GitLab wants by name.
function gitLabLive(run: RunGlab, host: string, login: () => string | null): Source["live"] {
  const missing = new Set<string>();
  // Merge request id and when it closed -> who closed it; undefined where GitLab doesn't know.
  const closers = new Map<string, Person | undefined>();

  // One list and whose answer it is.
  async function list<T>(name: keyof typeof LISTS, variables: Record<string, unknown> = {}): Promise<{ me: { username: string; webUrl: string }; list: T }> {
    const asked = gitLabQuery<{ currentUser: { username: string; webUrl: string } | null; list: T | null }>(run, host, LISTS[name], variables, { optional: OPTIONAL, missing, timeoutMs: QUERY_TIMEOUT_MS });
    const signedOut = () => new Error(`Signed out of ${host}. Run ${signIn(host)} on the machine that runs Paseo.`);
    const { currentUser: me, list } = await asked.catch((error: Error) => {
      throw /\b401\b|invalid token/i.test(error.message) ? signedOut() : error;
    });
    // Without a token GitLab answers as to anyone.
    if (!me) throw signedOut();
    if (!list) throw new Error(`${host} left out a list.`);
    return { me, list };
  }

  const closing = ({ id, closedAt }: EndedChange) => `${id} ${closedAt}`;
  async function withCloser(mr: EndedChange, ask: boolean, at: Context): Promise<EndedChange> {
    const id = closing(mr);
    if (!closers.has(id)) {
      if (!ask) return mr;
      const project = encodeURIComponent(repoPlace(mr.repo).path);
      const answer = await run(["api", "--hostname", host, `projects/${project}/merge_requests/${mr.number}`], { timeoutMs: QUERY_TIMEOUT_MS }).catch(() => null);
      const found = answer?.code === 0 ? parsed<{ closed_by?: { username: string; avatar_url?: string } | null }>(answer.stdout) : null;
      if (!found) return mr; // asked again next time
      closers.set(id, person(found.closed_by && { username: found.closed_by.username, avatarUrl: found.closed_by.avatar_url }, at) ?? undefined);
    }
    const by = closers.get(id);
    return by ? { ...mr, by } : mr;
  }

  return async ({ now, config, login: last }: LiveAsk): Promise<LiveFound> => {
    const since = new Date(now.getTime() - config.mentionDays * DAY_MS).toISOString();
    const known = last ?? login();
    const issues = (me: string) => list<Nodes<AssignedIssue>>("assigned", { logins: [me] });
    const [mine, reviews, over, todos, first] = await Promise.all([
      list<{ mine: Nodes<MergeRequest> | null }>("mine"),
      list<{ reviews: Nodes<MergeRequest> | null }>("reviews"),
      list<{ merged: Nodes<EndedMergeRequest> | null; closed: Nodes<EndedMergeRequest> | null }>("ended", { since }),
      list<{ todos: Nodes<{ createdAt: string; target: MergeRequestThread | IssueThread | { __typename?: undefined } | null }> | null }>("todos"),
      known ? issues(known) : null,
    ]);
    const { me } = mine;
    // Signed in as someone else since, or not known before.
    const own = first && sameName(known, me.username) ? first : await issues(me.username);
    if ([reviews, over, todos, own].some((answer) => !sameName(answer.me.username, me.username))) throw new Error(`Another account signed in to ${host} meanwhile.`);
    const lists = [mine.list.mine, reviews.list.reviews, over.list.merged, over.list.closed, todos.list.todos];
    if (lists.some((found) => !found)) throw new Error(`${host} left out a list.`);

    const at: Context = { host, me: me.username, origin: new URL(me.webUrl).origin };
    const merged = present(listed(over.list.merged).map((mr) => ended(mr, true, at))).filter(({ closedAt }) => closedAt >= since);
    const closed = present(listed(over.list.closed).map((mr) => ended(mr, false, at))).filter(({ closedAt }) => closedAt >= since);
    const asking = closed.filter((mr) => !closers.has(closing(mr))).slice(0, CLOSERS);
    const closedBy = await Promise.all(closed.map((mr) => withCloser(mr, asking.includes(mr), at)));

    const ofMine = listed(mine.list.mine);
    const asksForMe = listed(reviews.list.reviews).filter((mr) => asksMe(mr, at));
    // A to-do only says where to look, and it's the discussions there that say whether I'm waited for [MEN-01]. What the lists
    // have is looked at anyway.
    const candidates = listed(todos.list.todos).flatMap(({ createdAt, target }) => (createdAt >= since && target && "id" in target && target.state === "opened" ? [target] : []));
    const looked = new Map([...candidates, ...ofMine, ...asksForMe].filter(({ updatedAt }) => updatedAt >= since).map((node) => [node.id, node]));
    return {
      data: {
        viewer: person(me as User, at)!,
        mine: present(ofMine.map((mr) => change(mr, at))),
        reviews: present(asksForMe.map((mr) => change(mr, at))),
        mentions: present([...looked.values()].map((node) => conversation(node, at))),
        involved: present(ofMine.map((mr) => conversation(mr, at))).map(involved),
        assigned: listed(own.list).map((issue) => assigned(issue, at)),
        unclaimed: [],
        ended: [...merged, ...closedBy],
        endedIssues: [],
        issues: {},
        boardStatuses: {},
      },
    };
  };
}

const refused = (host: string) => async (): Promise<never> => {
  throw new Error(`Attention Span can't do that on ${host} yet.`);
};

// `login` is the account glab said it's signed in with when last asked.
function gitLabSource(run: RunGlab, host: string, login: () => string | null): Source {
  const no = refused(host);
  return {
    host,
    provider: "gitlab",
    supports: [],
    cli: cli(host),
    settleMs: SETTLE_MS,
    live: gitLabLive(run, host, login),
    // Nothing is known of these yet.
    hands: async () => new Map(),
    reopenings: async () => new Map(),
    history: async () => ({ merged: [], reviewed: [], closed: [], referenced: {} }),
    issues: async () => ({}),
    itemDetails: async () => ({ linked: [], failing: [] }),
    defaultBranch: async () => null,
    sessionContext: async () => "",
    cliStatus: () => cliStatus(run, host),
    myOrgs: async () => [],
    checkCoverage: no,
    reviewerChoices: no,
    updateBranch: no,
    merge: no,
    close: no,
    claim: no,
    unclaim: no,
    closeIssue: no,
    reopenIssue: no,
    setReady: no,
    setAutoMerge: no,
    react: no,
    requestReviewers: no,
    rerunFailed: no,
  };
}

// The hosts glab is signed in to, and those it was, `saved`, which stay listed to say they're signed out. `glab auth status`
// asks one host after another, so one that hangs fails the whole check, and those listed or saved stay.
export function gitLabHosts(run: RunGlab): (saved: SavedHost[]) => Promise<Source[]> {
  const sources = new Map<string, Source>();
  const logins = new Map<string, string>();
  let hosts: string[] = [];
  const source = (host: string) => sources.get(host) ?? sources.set(host, gitLabSource(run, host, () => logins.get(host) ?? null)).get(host)!;
  return async (saved) => {
    const known = saved.flatMap(({ host, provider }) => (provider === "gitlab" ? [host] : []));
    let found: string[];
    try {
      // `glab api` takes no port with a host's name, and github.com is never GitLab's.
      const signedIn = (await authStatus(run, ["--all"])).filter(({ host, state }) => state === "success" && /^[\w.-]+$/.test(host) && host.toLowerCase() !== GITHUB_HOST);
      for (const { host, user } of signedIn) if (user) logins.set(host.toLowerCase(), user);
      found = signedIn.map(({ host }) => host.toLowerCase());
    } catch (error) {
      if (!(error instanceof NoGlab) && known.every((host) => hosts.includes(host))) throw error;
      found = hosts;
    }
    hosts = [...new Set([...found, ...known])];
    return hosts.map(source);
  };
}
