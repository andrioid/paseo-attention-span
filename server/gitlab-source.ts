import { GITHUB_HOST } from "../shared/identity";
import type { CliStatus, HostCli } from "../shared/setup";
import { glabError, NoGlab, parsed, type RunGlab } from "./glab";
import type { EndedChange, Person } from "./model";
import type { SavedHost, Source } from "./source";

// GitLab's hosts, as glab is signed in to them, each a source, listed and not read yet.

// Settings, the checklist and the list of hosts wait on it, and a host that hangs would hold it up for good.
const STATUS_TIMEOUT_MS = 10_000;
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

const refused = (host: string) => async (): Promise<never> => {
  throw new Error(`Attention Span can't do that on ${host} yet.`);
};

function gitLabSource(run: RunGlab, host: string): Source {
  const no = refused(host);
  return {
    host,
    provider: "gitlab",
    supports: [],
    cli: cli(host),
    settleMs: SETTLE_MS,
    live: no,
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
  let hosts: string[] = [];
  const source = (host: string) => sources.get(host) ?? sources.set(host, gitLabSource(run, host)).get(host)!;
  return async (saved) => {
    const known = saved.flatMap(({ host, provider }) => (provider === "gitlab" ? [host] : []));
    let found: string[];
    try {
      // `glab api` takes no port with a host's name, and github.com is never GitLab's.
      const signedIn = (await authStatus(run, ["--all"])).filter(({ host, state }) => state === "success" && /^[\w.-]+$/.test(host) && host.toLowerCase() !== GITHUB_HOST);
      found = signedIn.map(({ host }) => host.toLowerCase());
    } catch (error) {
      if (!(error instanceof NoGlab) && known.every((host) => hosts.includes(host))) throw error;
      found = hosts;
    }
    hosts = [...new Set([...found, ...known])];
    return hosts.map(source);
  };
}
