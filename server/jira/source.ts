import { GITHUB_HOST, repoPlace } from "../../shared/identity";
import { named, sameName } from "../../shared/names";
import type { CliStatus, HostCli } from "../../shared/setup";
import { type Adf, markdown, opening } from "./adf";
import { failedStatus } from "../cli";
import { closedIssue, FIELDS, iso, issue, type JiraUser, type Priority, PROJECT_KEY, statuses, type WorkItem } from "./adapter";
import { log } from "../log";
import type { Person } from "../model";
import type { SessionContext } from "../session-context";
import { type Adapter, OtherAccount, otherAccount, type Source, Waiting } from "../source";
import { historySince } from "../time-zone";
import { asking, type AskTwg, NoTwg, notFound, type RunTwg, signedOut, type TwgAnswer } from "./twg";

// Jira on the site twg's login is for: its issues to pick up and those I finished, read with a few commands (twg.ts) and made into
// models (adapter.ts). It has no changes, and nothing of it needs me.

// A command takes about a second, most of it twg starting.
const TIMEOUT_MS = 30_000;
// What a tap, Settings and the checklist wait for.
const TAPPED_MS = 10_000;
// Projects found at a time, to pick from as one is added.
const FOUND = 20;
const WRITE_MS = 30_000;
const DAY_MS = 86_400_000;
const PRIORITIES_MS = 3_600_000;
// A search shows a change within about 2 s.
const SETTLE_MS = 5_000;
const LIMIT = 100;
// Of what's assigned to me, and what I finished; more than that is said. Of the unclaimed, the first page is what's suggested.
const PAGES = 3;
const COMMENTS = 5;
const DESCRIPTION = 2_000;

const cli = (site: string): HostCli => ({
  name: "twg",
  title: "Atlassian CLI",
  site: `Jira at ${site}`,
  signIn: "twg login",
  install: "https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/",
});

interface Profile {
  id: string;
  name: string;
  site: string;
  userId: string;
}
interface Profiles {
  profiles?: Profile[];
  defaults?: Record<string, string>;
  activeEnvironment?: string;
}

// The login twg uses by default; null when it's signed in nowhere. It reads twg's own list, and sends nothing.
async function signedIn(ask: AskTwg): Promise<Profile | null> {
  const { data } = await ask<Profiles>(["auth", "profile", "list"], TAPPED_MS);
  const chosen = data.defaults?.[data.activeEnvironment ?? "prod"];
  const profile = data.profiles?.find(({ id }) => id === chosen) ?? (data.profiles?.length === 1 ? data.profiles[0] : undefined);
  return profile?.site && profile.userId ? { ...profile, site: profile.site.toLowerCase() } : null;
}

const isSite = (site: string) => /^[\w-]+(\.[\w-]+)+$/.test(site) && site !== GITHUB_HOST;

// The issues in these projects, whose keys alone reach the query.
const inProjects = (keys: string[]) => `project in (${keys.map((key) => `"${key}"`).join(", ")})`;
const OPEN = "statusCategory != Done";
const RANKED = "ORDER BY priority DESC, created ASC";

function jiraSource(ask: AskTwg, host: string): Source {
  let priorities: { list: Priority[]; at: number } | null = null;
  // Whose cards show.
  let account: string | null = null;

  async function login(): Promise<Profile> {
    const profile = await signedIn(ask);
    if (!profile) throw new Error(`twg isn't signed in to ${host}.`);
    if (profile.site !== host) throw new Error(`twg is signed in to ${profile.site} now.`);
    return profile;
  }

  // Asks as that login and on this site, whatever twg's default becomes meanwhile; an answer from another site fails.
  const as = ({ name }: Profile) => {
    async function command<T>(args: string[], timeoutMs = TIMEOUT_MS): Promise<TwgAnswer<T>> {
      const answer = await ask<T>(["--profile", name, "--site", host, ...args], timeoutMs);
      if (answer.site && answer.site !== host) throw otherAccount(host);
      return answer;
    }
    async function search(jql: string, after?: string): Promise<{ items: WorkItem[]; more?: string }> {
      const { data, more } = await command<{ issues?: WorkItem[] }>([
        "jira",
        "workitem",
        "query",
        "--jql",
        jql,
        "--limit",
        String(LIMIT),
        "--fields",
        FIELDS.join(","),
        ...(after ? ["--after", after] : []),
      ]);
      if (!Array.isArray(data.issues)) throw new Error("twg left out the list of issues.");
      return { items: data.issues, more };
    }
    // Every page, up to a few; whether that was all.
    async function pages(jql: string): Promise<{ items: WorkItem[]; cut: boolean }> {
      const items: WorkItem[] = [];
      let after: string | undefined;
      for (let page = 0; page < PAGES; page++) {
        const { items: found, more } = await search(jql, after);
        items.push(...found);
        after = more;
        if (!after) break;
      }
      return { items, cut: !!after };
    }
    return { command, search, pages };
  };

  // The login can be another's by the end, under the same name.
  async function still(me: Profile, done = false): Promise<void> {
    if ((await login()).userId !== me.userId) throw otherAccount(host, done);
  }
  const viewerOf = ({ userId }: Profile): Person => ({ host, login: userId, kind: "person" });

  // Highest first. Without them issues rank by age alone.
  async function priorityList(command: ReturnType<typeof as>["command"], now: number, partly: (sentence: string, settled?: boolean) => void): Promise<Priority[]> {
    if (priorities && now - priorities.at < PRIORITIES_MS) return priorities.list;
    try {
      const { data } = await command<Priority[]>(["jira", "workitem", "priorities", "query"]);
      priorities = { list: Array.isArray(data) ? data : [], at: now };
    } catch (error) {
      if (error instanceof OtherAccount || error instanceof Waiting || signedOut(error)) throw error;
      log(`${host}'s priorities`, [(error as Error).message]);
      partly("Couldn't read Jira's priorities.", true);
    }
    return priorities?.list ?? [];
  }

  // Jira answers a search of a project that isn't there, or that I can't see, with nothing, so it's asked which there are.
  async function unseen(command: ReturnType<typeof as>["command"], keys: string[], partly: (sentence: string, settled?: boolean) => void): Promise<void> {
    const { data } = await command<{ projects?: { key: string }[]; isLast?: boolean }>(["jira", "space", "query"]);
    const seen = data.projects ?? [];
    if (!seen.length) return partly("twg's account sees no projects there.");
    const left = keys.filter((key) => !seen.some((project) => sameName(project.key, key)));
    const gone = data.isLast === false ? await Promise.all(left.map(async (key) => ((await exists(command, key)) ? [] : [key]))).then((lists) => lists.flat()) : left;
    if (gone.length) partly(`${named(gone)} can't be seen by twg's account, so nothing from there is shown.`, true);
  }
  async function exists(command: ReturnType<typeof as>["command"], key: string): Promise<string | null> {
    try {
      const { data } = await command<{ key: string }[]>(["jira", "space", "get", key], TAPPED_MS);
      return data[0]?.key ?? null;
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
  }

  const nameOf = (repo: string, number: number): string => {
    const { path } = repoPlace(repo);
    if (repoPlace(repo).host !== host || !PROJECT_KEY.test(path) || !Number.isSafeInteger(number)) throw new Error(`${repo}-${number} isn't an issue on ${host}.`);
    return `${path}-${number}`;
  };

  async function assign(repo: string, number: number, on: boolean): Promise<void> {
    const name = nameOf(repo, number);
    const me = await login();
    if (account && !sameName(account, me.userId)) throw otherAccount(host);
    const { command } = as(me);
    // It has one assignee: whoever took it since the card was made keeps it.
    const { data: found } = await command<WorkItem[]>(["jira", "workitem", "get", name, "--fields", "assignee"], TAPPED_MS);
    const has = found[0]?.assignee;
    if (has && !sameName(has.accountId, me.userId)) throw new Error(`${name} is assigned to ${has.displayName ?? "someone else"} now.`);
    if (!!has === on) return;
    // As close to the change as can be: twg takes no account, so one that's signed in between would make it.
    await still(me);
    const { data } = await command<{ success?: boolean; results?: { success?: boolean }[] }>(["jira", "workitem", "update", "--id", name, "--assignee", on ? me.userId : "none"], WRITE_MS);
    await still(me, true);
    if (!data.results?.length || !data.results.every(({ success }) => success)) throw new Error(`Jira didn't ${on ? "assign" : "unassign"} ${name}.`);
  }

  interface Talk extends WorkItem {
    description?: Adf | string | null;
    comments?: { author?: JiraUser; body?: Adf | string; created?: string }[];
  }
  async function read(name: string, comments: boolean): Promise<Talk | undefined> {
    const { data } = await as(await login()).command<Talk[]>(["jira", "workitem", "get", name, ...(comments ? ["--comments"] : []), "--fields", "summary,description"], TAPPED_MS);
    return data[0];
  }

  return {
    host,
    provider: "jira",
    cli: cli(host),
    settleMs: SETTLE_MS,
    covers: true,
    cardsOf: (login) => void (account = login),
    claim: ({ repo, number }) => assign(repo, number, true),
    unclaim: ({ repo, number }) => assign(repo, number, false),

    async live({ config, now, partly }) {
      const me = await login();
      const { command, search, pages } = as(me);
      const keys = config.nextUp.repos.filter((key) => PROJECT_KEY.test(key));
      // First alone, as it may renew the login, which several at once could trip over.
      const assigned = await pages(`assignee = currentUser() AND ${OPEN} ${RANKED}`);
      if (assigned.cut) partly(`Only the first ${PAGES * LIMIT} Jira issues assigned to you were read.`);
      const [unclaimed, ranks] = await Promise.all([
        keys.length ? search(`${inProjects(keys)} AND assignee is EMPTY AND ${OPEN} AND hierarchyLevel < 1 ${RANKED}`) : { items: [] },
        priorityList(command, now.getTime(), partly),
        unseen(command, keys, partly),
      ]);
      if (assigned.items.some(({ assignee }) => assignee && !sameName(assignee.accountId, me.userId))) throw otherAccount(host);
      await still(me);
      const issues = (items: WorkItem[]) => items.flatMap((item) => issue(item, host, ranks) ?? []);
      const none = { mine: [], reviews: [], mentions: [], involved: [], ended: [], endedIssues: [], issues: {} };
      return {
        data: { ...none, viewer: viewerOf(me), assigned: issues(assigned.items), unclaimed: issues(unclaimed.items), boardStatuses: statuses([...assigned.items, ...unclaimed.items]) },
        unclaimedFrom: keys.length ? "config" : "none",
      };
    },

    // Jira reads a day by my time zone there, so one more is asked for.
    async history(config, now, timeZone, partly) {
      const since = historySince(now, config.historyWeeks, timeZone);
      const day = new Date(Date.parse(since) - DAY_MS).toISOString().slice(0, 10);
      const me = await login();
      const done = await as(me).pages(`assignee = currentUser() AND statusCategory = Done AND statusCategoryChangedDate >= "${day}" ORDER BY statusCategoryChangedDate DESC`);
      if (done.cut) partly(`Only the last ${PAGES * LIMIT} issues you finished on Jira were read.`, true);
      await still(me);
      return { viewer: viewerOf(me), merged: [], reviewed: [], referenced: {}, closed: done.items.flatMap((item) => closedIssue(item, host) ?? []).filter(({ closedAt }) => closedAt >= since) };
    },

    async itemDetails({ repo, number }) {
      const text = opening((await read(nameOf(repo, number), false))?.description, DESCRIPTION);
      return { linked: [], failing: [], ...(text ? { description: text } : {}) };
    },
    // Its code is in another host's repository, which says [SES-07].
    defaultBranch: async () => null,
    async sessionContext(_kind, { repo, number, url }): Promise<SessionContext> {
      const name = nameOf(repo, number);
      const where = `It's on Jira at ${host}. \`twg jira workitem get ${name} --comments\` reads it. Don't change it there: no comments, assignments or transitions.`;
      const context = { provider: "jira", url } as const;
      const found = await read(name, true).catch(() => undefined);
      if (!found)
        return { ...context, first: [where, `Jira couldn't be read from here while this prompt was made. If \`twg\` doesn't work for you either, say so and ask me for what you need from ${url}.`] };
      const comments = [...(found.comments ?? [])].sort((a, b) => (iso(a.created) ?? "").localeCompare(iso(b.created) ?? ""));
      return {
        ...context,
        first: [where],
        talk: {
          description: markdown(found.description),
          comments: comments.slice(-COMMENTS).map(({ author, body }) => ({ by: author?.displayName ?? null, body: markdown(body) })),
          more: comments.length > COMMENTS,
          total: comments.length,
        },
      };
    },

    async checkCoverage(kind, input) {
      const key = /(?:\/projects\/|\/browse\/)([A-Za-z][A-Za-z0-9_]*)/.exec(input)?.[1] ?? input.trim();
      if (kind !== "repo" || !PROJECT_KEY.test(key)) return { name: null, error: "Use the project's key, like OPS" };
      const found = await exists(as(await login()).command, key.toUpperCase());
      return found ? { name: found, error: null } : { name: null, error: `${key.toUpperCase()} wasn't found on ${host}, or twg's account can't see it` };
    },

    // Only those I can browse, as those are the ones whose issues show.
    async findProjects(query) {
      const words = query.trim() ? ["--query", query.trim()] : [];
      const { data } = await as(await login()).command<{ projects?: { key: string; name?: string }[] }>(
        ["jira", "space", "query", ...words, "--action", "browse", "--limit", String(FOUND)],
        TAPPED_MS,
      );
      return (data.projects ?? []).map(({ key, name }) => ({ key, name: name ?? key }));
    },

    async cliStatus(): Promise<CliStatus> {
      try {
        const me = await login();
        const { data } = await as(me).command<{ accountId?: string; name?: string }>(["whoami"], TAPPED_MS);
        return { found: true, login: data.accountId ?? me.userId, ...(data.name ? { name: data.name } : {}), error: null };
      } catch (error) {
        return failedStatus(error, NoTwg, account);
      }
    },
  };
}

// The one Jira there is: the site of twg's login, once that has Jira, and once it was listed, to say it's signed out.
export function jiraSite(run: RunTwg, now: () => number = Date.now): Adapter {
  const ask = asking(run, now);
  const sources = new Map<string, Source>();
  const source = (host: string) => sources.get(host) ?? sources.set(host, jiraSource(ask, host)).get(host)!;
  let last: string | undefined;
  return {
    provider: "jira",
    source,
    async hosts(listed) {
      try {
        const profile = await signedIn(ask);
        // Of those listed before, the one it was on.
        if (!profile) return [last ?? listed.at(-1)].filter((host) => host !== undefined);
        if (!isSite(profile.site)) return [];
        if (!listed.includes(profile.site)) {
          // A login may be for a site without Jira, or signed out of, which is no news.
          try {
            await ask(["--profile", profile.name, "--site", profile.site, "jira", "space", "query"], TAPPED_MS);
          } catch (error) {
            if (signedOut(error) || (error as { status?: number }).status === 403 || notFound(error)) return [];
            throw error;
          }
        }
        return [(last = profile.site)];
      } catch (error) {
        if (error instanceof NoTwg) return null;
        throw error;
      }
    },
  };
}
