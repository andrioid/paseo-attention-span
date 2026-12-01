import { sameName } from "../shared/names";
import type { Context, MergeRequest } from "./gitlab-adapter";
import { lacking, LISTS, ME, OPTIONAL, SCHEMA, type Schema } from "./gitlab-queries";
import { isHidden, nameOfList, weigh } from "./gitlab-left-out";
import { type GitLabError, gitLabQuery, parsed, type RunGlab } from "./glab";
import { log } from "./log";
import { OtherAccount, type Partly, Waiting } from "./source";

// One host's GitLab, asked as glab's account there. Everything here only reads; what's done there is in gitlab-actions.ts.

// A list of fifty busy merge requests took 18 s.
const QUERY_TIMEOUT_MS = 60_000;
// What a tap waits for, a sheet or a session's context, took well under 2 s.
const TAPPED_TIMEOUT_MS = 10_000;
// What's looked up one by one is asked in at most this many requests at a time; the rest waits for the next time [GH-01].
const BATCHES = 5;
// And all of a live refresh in this many: what's left of them once the lists are read is for the rest [GH-01].
const REFRESH = 15;

export const signIn = (host: string) => `glab auth login --hostname ${host}`;

export interface Me {
  username: string;
  webUrl: string;
}

export interface Ask {
  host: string;
  // One of LISTS and whose answer it is; fails without something I'd act on, or signed out, and `partly` hears what else it went without.
  list<T, More = unknown>(name: keyof typeof LISTS, partly: Partly, variables?: Record<string, unknown>): Promise<{ me: Me; list: T } & More>;
  // Each item's answer, asked by alias, `size` to a request: null where it's gone or hidden, left out where it couldn't be
  // looked up, which `failed` says of those that were asked. `reserve` requests are left for others, and `again` when it's sent again.
  each<T, Node>(items: T[], size: number, query: (item: T, missing: ReadonlySet<string>) => string, reserve?: number, again?: number): Promise<{ found: Map<T, Node | null>; me: Me | null; failed: T[] }>;
  // One thing of the REST API, or its text; null when it can't be read, which `failed` hears unless it's hidden or gone.
  rest<T>(path: string, failed?: () => void): Promise<T | null>;
  text(path: string, failed?: () => void): Promise<string | null>;
  // How many more requests a refresh may make.
  spare(): number;
  // The same for one refresh, with its own number of requests and account.
  refresh(): Ask;
  // Who the answers have to be for: a refresh's own, once its lists said; for what's tapped, whose the cards are.
  account: string | null;
  // The same for what a tap waits for, which gives up sooner.
  tapped: Ask;
}

export const otherAccount = (host: string, done = false) => new OtherAccount(`Another account signed in to ${host} meanwhile.`, done);

export const contextOf = (host: string, me: Me): Context => ({ host, me: me.username, origin: new URL(me.webUrl).origin });

const unread = (errors: GitLabError[]) => errors.filter((error) => !isHidden(error));
// What fails a refresh, however little it was asked for.
export const fatal = (error: unknown): boolean => error instanceof OtherAccount || error instanceof Waiting || error instanceof SignedOut;
export class SignedOut extends Error {}

export function gitLabAsk(run: RunGlab, host: string): Ask {
  const known: Known = { missing: new Set(), account: null, learned: null };
  return asking(run, host, known, QUERY_TIMEOUT_MS, asking(run, host, known, TAPPED_TIMEOUT_MS));
}

interface Known {
  missing: Set<string>;
  account: string | null;
  // What it lacks, found out once.
  learned: Promise<unknown> | null;
}

// `known` is of the host, for all that's asked there, and `turn` of one refresh, whose account may be another than the last one's
// [PRIV-01].
function asking(run: RunGlab, host: string, known: Known, timeoutMs: number, tapped?: Ask, turn?: { left: number; account: string | null }): Ask {
  const signedOut = () => new SignedOut(`Signed out of ${host}. Run ${signIn(host)} on the machine that runs Paseo.`);
  // Where that can't be told, each query is refused what it lacks and sent again.
  const learn = async () => {
    take(1);
    const { stdout } = await run(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query: SCHEMA }), timeoutMs: TAPPED_TIMEOUT_MS });
    for (const field of lacking(parsed<{ data?: Schema }>(stdout)?.data ?? {})) known.missing.add(field);
  };
  // Sent again only while more than `reserve` requests are left.
  const query = async <T>(build: (missing: ReadonlySet<string>) => string, variables: Record<string, unknown> = {}, reserve = 0) => {
    if (turn) await (known.learned ??= learn().catch((error) => {
      known.learned = null;
      if (fatal(error)) throw error;
    }));
    const may = () => ask.spare() > reserve && (take(1), true);
    const options = { optional: OPTIONAL, missing: known.missing, timeoutMs, may };
    const answer = await gitLabQuery<{ currentUser: Me | null } & T>(run, host, build, variables, options).catch((error: Error) => {
      throw /\b401\b|invalid token/i.test(error.message) ? signedOut() : error;
    });
    // Without a token GitLab answers as to anyone.
    if (!answer.data.currentUser) throw signedOut();
    return answer;
  };
  const take = (requests: number) => void (turn && (turn.left -= requests));
  const text = async (path: string, failed?: () => void) => {
    take(1);
    const answer = await run(["api", "--hostname", host, path], { timeoutMs }).catch((error: unknown) => {
      if (fatal(error)) throw error;
      return null;
    });
    if (answer?.code !== 0 && !/\b40[34]\b/.test(`${answer?.stderr} ${answer?.stdout}`)) failed?.();
    return answer?.code === 0 ? answer.stdout : null;
  };

  const ask: Ask = {
    host,
    get account() {
      return (turn ?? known).account;
    },
    set account(login) {
      (turn ?? known).account = login;
    },
    get tapped() {
      return tapped ?? ask;
    },
    text,
    rest: async <T>(path: string, failed?: () => void) => parsed<T>((await text(path, failed)) ?? ""),
    spare: () => turn?.left ?? Infinity,
    refresh: () => asking(run, host, known, timeoutMs, tapped, { left: REFRESH, account: null }),
    async list<T, More>(name: keyof typeof LISTS, partly: Partly, variables: Record<string, unknown> = {}) {
      take(1);
      const { data, errors } = await query<{ list: T | null }>(LISTS[name], variables);
      // What an error left null is no fact: an item would be gone, or its failing checks none.
      const weighed = weigh(data, name, errors, host);
      log(`${host} answered ${name} with errors`, unread(errors).map((error) => JSON.stringify(error)));
      if (weighed.missing.length) throw new Error(weighed.missing.join(" "));
      if (!data.list) throw new Error(`GitLab left out ${nameOfList(name)}.`);
      for (const mr of weighed.unread) (mr as MergeRequest).unread = true;
      weighed.beside.forEach((said) => partly(...said));
      return { ...data, me: data.currentUser, list: data.list } as unknown as { me: Me; list: T } & More;
    },
    async each<T, Node>(items: T[], size: number, build: (item: T, missing: ReadonlySet<string>) => string, reserve = 0, again = reserve) {
      const found = new Map<T, Node | null>();
      const left: T[] = [];
      let me: Me | null = null;
      const batches = Math.max(0, Math.min(Math.ceil(items.length / size), BATCHES, ask.spare() - reserve));
      take(batches);
      for (let at = 0; at < Math.min(items.length, size * batches); at += size) {
        const batch = items.slice(at, at + size);
        const { data, errors } = await query<Record<string, Node | null>>((lacks) => `query { ${ME}\n${batch.map((item, index) => `a${index}: ${build(item, lacks)}`).join("\n")}\n}`, {}, again);
        // What's null to another account says nothing.
        const account: string | undefined = ask.account ?? me?.username;
        me = data.currentUser as Me;
        if (account && !sameName(me.username, account)) throw otherAccount(host);
        const failed = unread(errors);
        log(`${host} couldn't answer some of what was asked`, failed.map(({ message }) => message));
        batch.forEach((item, index) => {
          const alias = `a${index}`;
          if (alias in data && !failed.some(({ path }) => !path || path[0] === alias)) found.set(item, (data as Record<string, Node | null>)[alias]);
          else left.push(item);
        });
      }
      return { found, me, failed: left };
    },
  };
  return ask;
}
