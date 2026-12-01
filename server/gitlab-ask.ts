import { sameName } from "../shared/names";
import type { Context } from "./gitlab-adapter";
import { LISTS, ME, OPTIONAL } from "./gitlab-queries";
import { type GitLabError, gitLabQuery, parsed, type RunGlab } from "./glab";

// One host's GitLab, asked as glab's account there. Everything here only reads; what's done there is in gitlab-actions.ts.

// A list of fifty busy merge requests took 18 s.
const QUERY_TIMEOUT_MS = 60_000;
// What a tap waits for, a sheet or a session's context, took well under 2 s.
const TAPPED_TIMEOUT_MS = 10_000;
// What's looked up one by one is asked in at most this many requests at a time; the rest waits for the next time [GH-01].
const BATCHES = 5;

export const signIn = (host: string) => `glab auth login --hostname ${host}`;

export interface Me {
  username: string;
  webUrl: string;
}

export interface Ask {
  host: string;
  // One of LISTS and whose answer it is; fails without all of it, or signed out.
  list<T, More = unknown>(name: keyof typeof LISTS, variables?: Record<string, unknown>): Promise<{ me: Me; list: T } & More>;
  // Each item's answer, asked by alias, `size` to a request: null where it's gone or hidden, left out where it couldn't be
  // looked up.
  each<T, Node>(items: T[], size: number, query: (item: T, missing: ReadonlySet<string>) => string): Promise<{ found: Map<T, Node | null>; me: Me | null }>;
  // One thing of the REST API, or its text; null when it can't be read.
  rest<T>(path: string): Promise<T | null>;
  text(path: string): Promise<string | null>;
  // The account lookups are for, once a list said.
  account: string | null;
  // The same for what a tap waits for, which gives up sooner.
  tapped: Ask;
}

export const contextOf = (host: string, me: Me): Context => ({ host, me: me.username, origin: new URL(me.webUrl).origin });

// GitLab's word for both, where it doesn't just answer null.
const HIDDEN = /does not exist or you don't have permission/;
const unread = (errors: GitLabError[]) => errors.filter(({ message }) => !HIDDEN.test(message));

export function gitLabAsk(run: RunGlab, host: string): Ask {
  const known = { missing: new Set<string>(), account: null };
  return asking(run, host, known, QUERY_TIMEOUT_MS, asking(run, host, known, TAPPED_TIMEOUT_MS));
}

// `known` is what the host's lists said, for all that's asked there.
function asking(run: RunGlab, host: string, known: { missing: Set<string>; account: string | null }, timeoutMs: number, tapped?: Ask): Ask {
  const options = { optional: OPTIONAL, missing: known.missing, timeoutMs };
  const signedOut = () => new Error(`Signed out of ${host}. Run ${signIn(host)} on the machine that runs Paseo.`);
  const query = async <T>(build: (missing: ReadonlySet<string>) => string, variables: Record<string, unknown> = {}) => {
    const answer = await gitLabQuery<{ currentUser: Me | null } & T>(run, host, build, variables, options).catch((error: Error) => {
      throw /\b401\b|invalid token/i.test(error.message) ? signedOut() : error;
    });
    // Without a token GitLab answers as to anyone.
    if (!answer.data.currentUser) throw signedOut();
    return answer;
  };
  const text = async (path: string) => {
    const answer = await run(["api", "--hostname", host, path], { timeoutMs }).catch(() => null);
    return answer?.code === 0 ? answer.stdout : null;
  };

  const ask: Ask = {
    host,
    get account() {
      return known.account;
    },
    set account(login) {
      known.account = login;
    },
    get tapped() {
      return tapped ?? ask;
    },
    text,
    rest: async <T>(path: string) => parsed<T>((await text(path)) ?? ""),
    async list<T, More>(name: keyof typeof LISTS, variables: Record<string, unknown> = {}) {
      const { data, errors } = await query<{ list: T | null }>(LISTS[name], variables);
      // What an error left null is no fact: an item would be gone, or its failing checks none.
      const [failed] = unread(errors);
      if (failed) throw new Error(`Part of a list couldn't be read: ${failed.message}`);
      if (!data.list) throw new Error(`${host} left out a list.`);
      return { ...data, me: data.currentUser, list: data.list } as unknown as { me: Me; list: T } & More;
    },
    async each<T, Node>(items: T[], size: number, build: (item: T, missing: ReadonlySet<string>) => string) {
      const found = new Map<T, Node | null>();
      let me: Me | null = null;
      for (let at = 0; at < Math.min(items.length, size * BATCHES); at += size) {
        const batch = items.slice(at, at + size);
        const { data, errors } = await query<Record<string, Node | null>>((lacks) => `query { ${ME}\n${batch.map((item, index) => `a${index}: ${build(item, lacks)}`).join("\n")}\n}`);
        me = data.currentUser as Me;
        // What's null to another account says nothing.
        if (ask.account && !sameName(me.username, ask.account)) throw new Error(`Another account signed in to ${host} meanwhile.`);
        const failed = unread(errors);
        if (failed.length) console.error(`${host} couldn't answer some of what was asked:`, failed[0].message);
        batch.forEach((item, index) => {
          const alias = `a${index}`;
          if (alias in data && !failed.some(({ path }) => !path || path[0] === alias)) found.set(item, (data as Record<string, Node | null>)[alias]);
        });
      }
      return { found, me };
    },
  };
  return ask;
}
