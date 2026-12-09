import { reviewAgain, type Target } from "../../shared/attention";
import { repoPlace } from "../../shared/identity";
import { keySet, named, sameName } from "../../shared/names";
import type { CliStatus, HostCli } from "../../shared/setup";
import { type Check, change, closedOn, type Comment, conversation, type Details, ended, HOST, isMe, type Me, merged, type PullRequest, type Status, type Task, type User } from "./adapter";
import { bitbucketActions } from "./actions";
import { asking, type AskBkt, NoBkt, notFound, type RunBkt, signedOut } from "./bkt";
import { failedStatus } from "../cli";
import { log } from "../log";
import type { Change, LiveData } from "../model";
import { clip } from "../prompt-text";
import type { LastReview, SessionContext } from "../session-context";
import { type Adapter, type LiveAsk, type Partly, type Source, Waiting } from "../source";
import { historySince } from "../time-zone";

// Bitbucket Cloud through bkt: the pull requests that need me, from a few lists and what's read of each that changed
// (adapter.ts makes them models). It has changes only, as Bitbucket has no issues any more.

const DAY_MS = 86_400_000;
const TAPPED_MS = 10_000;
// A list or a pull request's comments may take a while on a big repository.
const READ_MS = 30_000;
// bkt calls at once: each is a process and a connection.
const AT_ONCE = 6;
const PAGE = 50;
// Bitbucket has no list of what asks for my review across a workspace, so each repository is asked: those I chose, my Paseo
// projects' and my pull requests' every time, and of each workspace's recently active ones a few more in turn, so all are
// within an hour or so [GH-01].
const TURN = 4;
// Of 30 days, at most this many pages of a workspace's repositories.
const RECENT_DAYS = 30;
const RECENT_PAGES = 4;
const RECENT_MS = 60 * 60_000;
const REPOSITORIES = 30;
// Bitbucket's own checks before merging cost it something, so they're asked of a few at a time, and kept a while.
const CHECKS = 5;
const CHECKS_MS = 10 * 60_000;
// Its lists show a change within a second or two.
const SETTLE_MS = 3_000;

const FIELDS = [
  "id",
  "title",
  "description",
  "draft",
  "state",
  "created_on",
  "updated_on",
  "comment_count",
  "task_count",
  "author",
  "source.branch.name",
  "source.commit.hash",
  "source.repository.full_name",
  "destination.branch.name",
  "destination.commit.hash",
  "destination.repository.full_name",
  "destination.repository.uuid",
  "links.html.href",
  "participants",
  "reviewers",
  "closed_by",
  "closed_on",
]
  .map((field) => `values.${field}`)
  .concat("next")
  .join(",");

const cli: HostCli = {
  name: "bkt",
  title: "Bitbucket CLI",
  site: "Bitbucket",
  signIn: "bkt auth login https://bitbucket.org --kind cloud --web",
  install: "https://github.com/avivsinai/bitbucket-cli",
};

// `run` at most `size` at once, the rest waiting their turn.
function limited<T>(size: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (run: () => Promise<T>): Promise<T> => {
    if (running < size) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

interface Listed<T> {
  values?: T[];
  next?: string;
}

// What was read of a pull request, kept while none of what Bitbucket changes on it changed: a comment moves only the count of
// them, resolving one only the time, a task both; a push the time and the head.
interface Kept {
  key: string;
  details: Pick<Details, "comments" | "tasks" | "pushes" | "cut">;
}

function bitbucketSource(unlimited: AskBkt, now: () => number): Source {
  // Every call waits its turn, however it's nested, so no more than AT_ONCE run [GH-01].
  const gate = limited<unknown>(AT_ONCE);
  const ask: AskBkt = <T>(...args: Parameters<AskBkt>) => gate(() => unlimited<T>(...args)) as Promise<T>;
  const kept = new Map<string, Kept>();
  const checksKept = new Map<string, { key: string; at: number; checks: Check[] }>();
  // Each of mine's builds as last read: one whose builds can't be read keeps them, as a failing one isn't ready.
  const buildsKept = new Map<string, Status[]>();
  const recent = new Map<string, { at: number; repositories: string[]; more?: boolean }>();
  // Each repository's last answer on what asks for my review, until it's asked again: those not asked this time, or that
  // couldn't be, keep theirs, as nothing says it went.
  const lastAsked = new Map<string, { at: number; values: PullRequest[] }>();
  let turn = 0;
  let account: string | null = null;
  // Whose all that is: another account's once someone else is signed in.
  let keptFor: string | null = null;
  const forget = () => {
    for (const map of [kept, checksKept, buildsKept, recent, lastAsked]) map.clear();
    turn = 0;
  };

  const repository = (pr: PullRequest) => pr.destination.repository.full_name;
  const idOf = (pr: PullRequest) => `${repository(pr)}#${pr.id}`.toLowerCase();
  const path = (repo: string) => `/repositories/${repo}`;
  const signedIn = () => ask<User>("/user", { params: { fields: "uuid,account_id,display_name" }, timeoutMs: TAPPED_MS });

  // Every page of a list, up to `pages`; whether there was more.
  async function all<T>(url: string, params: Record<string, string>, pages = 4): Promise<{ values: T[]; more: boolean }> {
    const values: T[] = [];
    for (let page = 1; page <= pages; page++) {
      const found = await ask<Listed<T>>(url, { params: { ...params, pagelen: String(PAGE), page: String(page) }, timeoutMs: READ_MS });
      values.push(...(found.values ?? []));
      if (!found.next) return { values, more: false };
    }
    return { values, more: true };
  }

  // Those chosen and those of repositories chosen; with none, every one I'm in.
  async function workspaces(chosen: string[], repositories: string[]): Promise<string[]> {
    const named = [...new Map([...chosen, ...repositories.map((repo) => repo.split("/")[0])].map((space) => [space.toLowerCase(), space])).values()];
    if (named.length) return named;
    return (await all<{ workspace: { slug: string } }>("/user/workspaces", { fields: "values.workspace.slug,next" })).values.map(({ workspace }) => workspace.slug);
  }

  // Of a workspace, the repositories updated in the last 30 days, newest first, asked again after an hour. One that can't be
  // asked keeps its last answer.
  async function recentlyActive(workspace: string, since: string, partly: Partly): Promise<string[]> {
    const known = recent.get(workspace);
    const cut = () => partly(`Only ${workspace}'s ${RECENT_PAGES * PAGE} most recently active repositories on Bitbucket are asked what asks for your review.`, true);
    if (known && now() - known.at < RECENT_MS) {
      if (known.more) cut();
      return known.repositories;
    }
    try {
      const found = await all<{ full_name: string }>(`/repositories/${workspace}`, { q: `updated_on > ${since.slice(0, 10)}`, sort: "-updated_on", fields: "values.full_name,next" }, RECENT_PAGES);
      if (found.more) cut();
      const repositories = found.values.map(({ full_name }) => full_name);
      recent.set(workspace, { at: now(), repositories, ...(found.more ? { more: true } : {}) });
      return repositories;
    } catch (error) {
      if (error instanceof Waiting || signedOut(error)) throw error;
      log(`${HOST} repositories of ${workspace}`, [(error as Error).message]);
      partly(`Couldn't list ${workspace}'s recently active repositories on Bitbucket, so those known before are asked.`);
      return known?.repositories ?? [];
    }
  }

  // What changes with what's read: kept until one of them moves.
  const keyOf = (pr: PullRequest) => [pr.updated_on, pr.comment_count ?? 0, pr.task_count ?? 0, pr.source.commit?.hash ?? ""].join(" ");

  const readOf = (pr: PullRequest): Promise<Details> => read(pr);

  async function read(pr: PullRequest): Promise<Kept["details"]> {
    const id = idOf(pr);
    const before = kept.get(id);
    if (before?.key === keyOf(pr)) return before.details;
    const base = `${path(repository(pr))}/pullrequests/${pr.id}`;
    const [comments, tasks, activity] = await Promise.all([
      // Newest first, so a long conversation loses its oldest, which wait on nobody.
      all<Comment>(
        `${base}/comments`,
        {
          sort: "-created_on",
          fields: "values.id,values.created_on,values.deleted,values.content.raw,values.user,values.parent.id,values.inline,values.resolution.created_on,values.links.html.href,next",
        },
        10,
      ),
      pr.task_count || before?.details.tasks?.length
        ? all<Task>(`${base}/tasks`, { fields: "values.id,values.created_on,values.state,values.content.raw,values.creator,next" })
        : { values: [], more: false },
      all<{ update?: { date: string; source?: { commit?: { hash?: string } } } }>(`${base}/activity`, {}, 4),
    ]);
    // Pushes are where the head changed, oldest first; the first is when it was opened.
    const pushes: { at: string; head: string }[] = [];
    for (const { update } of activity.values.toReversed()) {
      const head = update?.source?.commit?.hash;
      if (update && head && head !== pushes.at(-1)?.head) pushes.push({ at: new Date(update.date).toISOString(), head });
    }
    const details = { comments: comments.values.toReversed(), tasks: tasks.values, pushes, ...(comments.more || tasks.more ? { cut: true as const } : {}) };
    kept.set(id, { key: keyOf(pr), details });
    return details;
  }

  // Bitbucket's checks before merging, of one of mine that may be near it.
  async function checksOf(pr: PullRequest, statuses: Status[] | undefined): Promise<Check[] | undefined> {
    const id = idOf(pr);
    const key = [pr.source.commit?.hash, pr.destination.commit?.hash, (statuses ?? []).map(({ state }) => state).join()].join(" ");
    const before = checksKept.get(id);
    if (before?.key === key && now() - before.at < CHECKS_MS) return before.checks;
    const found = await ask<Listed<Check>>(`${path(repository(pr))}/pullrequests/${pr.id}/mergeability/checks`, { timeoutMs: READ_MS });
    checksKept.set(id, { key, at: now(), checks: found.values ?? [] });
    return found.values ?? [];
  }

  async function live({ config, now: at, projectRepos, partly }: LiveAsk): Promise<{ data: LiveData }> {
    const me = await signedIn();
    if (!me.uuid || !me.account_id) throw new Error("Bitbucket didn't say who bkt is signed in as.");
    if (keptFor !== me.uuid) forget();
    keptFor = me.uuid;
    const who: Me = { uuid: me.uuid, account_id: me.account_id };
    const since = new Date(at.getTime() - config.mentionDays * DAY_MS).toISOString();
    const chosen = { workspaces: keySet(config.orgs), repositories: keySet(config.repos) };
    const covered = (repo: string) => (!config.orgs.length && !config.repos.length) || chosen.repositories.has(repo.toLowerCase()) || chosen.workspaces.has(repo.split("/")[0].toLowerCase());
    const spaces = await workspaces(config.orgs, config.repos);

    // Mine, open and lately ended, in each workspace.
    const lists = await Promise.all(
      spaces.map((space) =>
        all<PullRequest>(`/workspaces/${space}/pullrequests/${me.uuid}`, {
          q: `(state = "OPEN" OR ((state = "MERGED" OR state = "DECLINED") AND updated_on > ${since.slice(0, 19)}))`,
          fields: FIELDS,
        }),
      ),
    );
    if (lists.some(({ more }) => more)) partly("Only your first 200 pull requests of a workspace on Bitbucket were read.");
    const ofMine = lists.flatMap(({ values }) => values).filter((pr) => covered(repository(pr)));
    const open = ofMine.filter(({ state }) => state === "OPEN");

    // Where my review may be asked for: some every time, the recently active in turn; what each said last stays until it's
    // asked again, while it's one of them.
    const known = [...config.repos, ...projectRepos.filter((repo) => repoPlace(repo).host === HOST).map((repo) => repoPlace(repo).path), ...open.map(repository)];
    const activeSince = new Date(at.getTime() - RECENT_DAYS * DAY_MS).toISOString();
    const active = (await Promise.all(spaces.map((space) => recentlyActive(space, activeSince, partly)))).flat();
    const unique = (repos: string[]) => [...new Map(repos.filter(covered).map((repo) => [repo.toLowerCase(), repo])).values()];
    // Past what's asked every time, the rest of those known take their turn with the recently active.
    const always = unique(known).slice(0, REPOSITORIES - TURN);
    // And those whose last answer asked for my review, until they answer that nothing does, active or not.
    const asking = [...lastAsked].flatMap(([, { values }]) => (values.length ? [repository(values[0])] : []));
    const others = unique([...known, ...active, ...asking]).filter((repo) => !always.some((one) => sameName(one, repo)));
    const inTurn = others.length ? Array.from({ length: Math.min(TURN, others.length) }, (_, at) => others[(turn + at) % others.length]) : [];
    turn += TURN;
    const asked = unique([...always, ...inTurn]);
    const watched = new Set(unique([...known, ...others]).map((repo) => repo.toLowerCase()));
    for (const repo of lastAsked.keys()) if (!watched.has(repo)) lastAsked.delete(repo);
    const unasked: string[] = [];
    let cut = false;
    await Promise.all(
      asked.map((repo) =>
        all<PullRequest>(`${path(repo)}/pullrequests`, { q: `state = "OPEN" AND reviewers.uuid = "${me.uuid}"`, fields: FIELDS }, 2).then(
          (found) => void ((cut ||= found.more), lastAsked.set(repo.toLowerCase(), { at: now(), values: found.values })),
          (error: Error) => {
            if (error instanceof Waiting || signedOut(error)) throw error;
            log(`${HOST} reviews in ${repo}`, [error.message]);
            // One that's gone or hidden asks nothing of me.
            if (notFound(error)) lastAsked.delete(repo.toLowerCase());
            else unasked.push(repo);
          },
        ),
      ),
    );
    if (unasked.length) partly(`Couldn't ask ${named(unasked)} on Bitbucket what asks for your review; what it said before is shown.`);
    if (cut) partly("Only the first 100 pull requests asking for your review in a repository on Bitbucket were read.");
    const theirs = [...new Map([...lastAsked.values()].flatMap(({ values }) => values).map((pr) => [ref(pr).toLowerCase(), pr])).values()].filter((pr) => !isMe(pr.author, who));

    // What's read of each, my builds on every refresh, as they move nothing else.
    const unread: string[] = [];
    const missed = (pr: PullRequest) => (error: Error) => {
      if (error instanceof Waiting || signedOut(error)) throw error;
      unread.push(`${repository(pr)}#${pr.id}`);
      log(`${HOST} ${repository(pr)}#${pr.id}`, [error.message]);
      return undefined;
    };
    const [mineRead, theirsRead] = await Promise.all([
      Promise.all(
        open.map(async (pr) => {
          const [details, statuses] = await Promise.all([
            read(pr).catch(missed(pr)),
            all<Status>(`${path(repository(pr))}/pullrequests/${pr.id}/statuses`, { fields: "values.key,values.name,values.state,values.url,next" }).then(
              ({ values }) => (buildsKept.set(idOf(pr), values), values),
              (error: Error) => (missed(pr)(error), buildsKept.get(idOf(pr))),
            ),
          ]);
          const found: Details = { ...details, statuses };
          return { pr, details: found };
        }),
      ),
      Promise.all(theirs.map(async (pr) => ({ pr, details: ((await read(pr).catch(missed(pr))) ?? {}) as Details }))),
    ]);
    for (const id of buildsKept.keys()) if (!open.some((pr) => idOf(pr) === id)) buildsKept.delete(id);
    // Bitbucket's checks, of mine that are out of draft and approved or with nobody asked, a few a refresh.
    const near = mineRead.filter(({ pr }) => !pr.draft && (!(pr.reviewers ?? []).length || (pr.participants ?? []).some(({ state }) => state === "approved"))).slice(0, CHECKS);
    await Promise.all(near.map(async (one) => void (one.details.checks = await checksOf(one.pr, one.details.statuses).catch(() => undefined))));
    if (unread.length) partly(`Couldn't read all of ${named(unread)} on Bitbucket.`);
    const long = [...mineRead, ...theirsRead].filter(({ details }) => details.cut).map(({ pr }) => `${repository(pr)}#${pr.id}`);
    if (long.length) partly(`Only the last 500 comments of ${named(long)} on Bitbucket were read.`);

    // Theirs need me while I owe a review: not decided yet, or asked again since.
    const changes = (reads: { pr: PullRequest; details: Details }[]) => reads.map(({ pr, details }) => change(pr, details, who));
    const reviews = changes(theirsRead).filter((pr: Change) => {
      const mine = theirs.find((one) => sameName(ref(one), pr.key))?.participants?.find(({ user }) => isMe(user, who));
      return !mine?.state || !!pr.askedAgain;
    });
    // What isn't read of a conversation isn't said to be quiet.
    const talks = [...mineRead, ...theirsRead].filter(({ details }) => details.comments).map(({ pr, details }) => conversation(pr, details, who));
    const viewer = { host: HOST, login: me.account_id, kind: "person" as const, ...(me.display_name ? { name: me.display_name } : {}) };
    account = me.account_id;
    return {
      data: {
        viewer,
        mine: changes(mineRead),
        reviews,
        mentions: talks,
        involved: talks.filter(({ key }) => mineRead.some(({ pr }) => sameName(ref(pr), key))),
        assigned: [],
        unclaimed: [],
        ended: ofMine.filter((pr) => pr.state !== "OPEN" && closedOn(pr) >= since).map(ended),
        endedIssues: [],
        issues: {},
        boardStatuses: {},
      },
    };
  }

  return {
    ...bitbucketActions(ask, () => account),
    host: HOST,
    provider: "bitbucket",
    cli,
    settleMs: SETTLE_MS,
    covers: true,
    cardsOf: (login) => void (account = login),
    live,

    // Mine that merged in History's weeks. Pull requests can't be listed by who reviewed them, so Reviewed has none from here.
    async history(config, at, timeZone, partly: Partly) {
      const since = historySince(at, config.historyWeeks, timeZone);
      const me = await signedIn();
      const spaces = await workspaces(config.orgs, config.repos);
      const lists = await Promise.all(
        spaces.map((space) => all<PullRequest>(`/workspaces/${space}/pullrequests/${me.uuid}`, { q: `state = "MERGED" AND updated_on > ${since.slice(0, 19)}`, fields: FIELDS })),
      );
      if (lists.some(({ more }) => more)) partly("Only your first 200 merged pull requests of a workspace on Bitbucket were read.", true);
      const covered = (repo: string) =>
        (!config.orgs.length && !config.repos.length) || config.repos.some((one) => sameName(one, repo)) || config.orgs.some((one) => sameName(one, repo.split("/")[0]));
      return {
        viewer: { host: HOST, login: me.account_id ?? "", kind: "person" },
        merged: lists
          .flatMap(({ values }) => values)
          .filter((pr) => covered(repository(pr)) && closedOn(pr) >= since)
          .map(merged),
        reviewed: [],
        closed: [],
        referenced: {},
      };
    },

    async itemDetails({ repo, number }) {
      const { path: full } = repoPlace(repo);
      const stat = await all<{ lines_added?: number; lines_removed?: number }>(`${path(full)}/pullrequests/${number}/diffstat`, { fields: "values.lines_added,values.lines_removed,next" });
      const sum = (pick: (one: { lines_added?: number; lines_removed?: number }) => number | undefined) => stat.values.reduce((total, one) => total + (pick(one) ?? 0), 0);
      return { linked: [], failing: [], size: { additions: sum(({ lines_added }) => lines_added), deletions: sum(({ lines_removed }) => lines_removed), files: stat.values.length } };
    },
    defaultBranch: async (repo) => {
      const found = await ask<{ mainbranch?: { name?: string } }>(path(repoPlace(repo).path), { params: { fields: "mainbranch.name" }, timeoutMs: TAPPED_MS });
      return found.mainbranch?.name ?? null;
    },

    async sessionContext(kind, target): Promise<SessionContext> {
      const { path: full } = repoPlace(target.repo);
      const where = `It's on Bitbucket, in the repository ${full}. \`bkt pr view ${target.number} --repo ${full.split("/")[1]} --workspace ${full.split("/")[0]}\` reads it.`;
      const context = { provider: "bitbucket", url: target.url } as const;
      if (kind === "rebase" || kind === "refresh") return { ...context, first: [where], branches: (target.stack ?? []).filter((pr) => !pr.review) };
      const base = `${path(full)}/pullrequests/${target.number}`;
      try {
        const pr = await ask<PullRequest>(base, { timeoutMs: READ_MS });
        const builds = async (): Promise<SessionContext["checks"]> => {
          const { values } = await all<Status>(`${base}/statuses`, { fields: "values.key,values.name,values.state,values.url,next" });
          const failed = values.filter(({ state }) => state === "FAILED" || state === "STOPPED");
          return failed.length
            ? { heading: "Failing builds (their logs aren't read here; open the links)", failed: failed.map(({ name, key, url }) => ({ name: name ?? key, url })), logs: [] }
            : "No failing builds on its last commit.";
        };
        if (kind === "fix") return { ...context, first: [where], checks: await builds() };
        const details = await readOf(pr);
        const me = await signedIn();
        const whoAmI = { uuid: me.uuid ?? "", account_id: me.account_id ?? "" };
        const said = change(pr, details, whoAmI);
        // Each of a stack's asking again, by its own review.
        const again = await Promise.all(
          (kind === "review" ? reviewAgain(target) : []).map(async ({ number }) => {
            const one = number === pr.id ? pr : await ask<PullRequest>(`${path(full)}/pullrequests/${number}`, { timeoutMs: READ_MS });
            const read = number === pr.id ? details : await readOf(one);
            return { ...lastReview(one, read, change(one, read, whoAmI), whoAmI, me.display_name ?? "you", target), ...((target.stack ?? []).length > 1 ? { number } : {}) };
          }),
        );
        const cut = details.cut ? [`Only the last 500 comments were read; the rest are at ${target.url}.`] : [];
        const name = (user: { name?: string; login: string } | null) => (user ? (user.name ?? user.login) : null);
        const remark = (message: Change["comments"][number]) => ({ by: name(message.author), body: message.body ?? "" });
        const open = said.threads.filter(({ resolved }) => !resolved);
        return {
          ...context,
          first: [where],
          talk: { description: clip(pr.description ?? "", 65_536), comments: said.comments.slice(-5).map(remark), more: said.comments.length > 5 || !!details.cut, total: said.comments.length },
          ...((target.stack ?? []).length > 1 ? { stack: (target.stack ?? []).map((one) => ({ ...one, ...(one.review ? { asks: `${target.url.replace(/\/\d+$/, "")}/${one.number}` } : {}) })) } : {}),
          ...(again.length ? { again } : {}),
          // Fix my PR has all of it, for the agent to find what needs fixing [SES-01].
          ...(kind === "fixPr" ? { checks: await builds() } : {}),
          ...(kind === "address" || kind === "fixPr"
            ? {
                feedback: {
                  reviews: said.reviews.filter(({ state }) => state === "changes_requested").map(({ by }) => ({ by: name(by), state: "changes requested" })),
                  threads: open.map((thread) => ({ place: thread.messages[0]?.url ?? "a task", resolved: false, remarks: thread.messages.map(remark), more: 0 })),
                  moreThreads: !!details.cut,
                  unread: cut,
                },
              }
            : {}),
        };
      } catch (error) {
        if (error instanceof Waiting) throw error;
        return {
          ...context,
          first: [where, `Bitbucket couldn't be read from here while this prompt was made. If \`bkt\` doesn't work for you either, say so and ask me for what you need from ${target.url}.`],
        };
      }
    },

    async myOrgs() {
      return (await workspaces([], [])).sort((a, b) => a.localeCompare(b));
    },
    // A workspace, or a repository as "workspace/name", by its path or address, under the name Bitbucket has for it [SRC-02].
    async checkCoverage(kind, input) {
      const name = input
        .trim()
        .replace(/^https?:\/\/bitbucket\.org\//i, "")
        .replace(/\/(?:src|pull-requests|branches)(?:\/.*)?$/, "")
        .replace(/\/+$/, "");
      const workspace = kind === "org";
      if (!(workspace ? /^[\w.-]+$/ : /^[\w.-]+\/[\w.-]+$/).test(name)) return { name: null, error: workspace ? "Use the workspace's name, like acme" : "Use the repository's path, like acme/shop" };
      try {
        const found = await ask<{ slug?: string; full_name?: string }>(workspace ? `/workspaces/${name}` : path(name), { params: { fields: workspace ? "slug" : "full_name" }, timeoutMs: TAPPED_MS });
        return { name: (workspace ? found.slug : found.full_name) ?? name, error: null };
      } catch (error) {
        if (!notFound(error)) throw error;
        return { name: null, error: `${name} wasn't found on Bitbucket, or bkt's account can't see it` };
      }
    },

    async cliStatus(): Promise<CliStatus> {
      try {
        const me = await signedIn();
        return { found: true, login: me.account_id ?? null, ...(me.display_name ? { name: me.display_name } : {}), error: me.account_id ? null : "Bitbucket didn't say who bkt is signed in as." };
      } catch (error) {
        return failedStatus(error, NoBkt, account);
      }
    },
  };
}

// Where I left off on one asking for my review again [REV-02]: my decision, what I wrote, and the head pushed before I looked,
// which Bitbucket's activity log dates.
function lastReview(pr: PullRequest, details: Details, said: Change, me: Me, name: string, target: Target): LastReview {
  const mine = (pr.participants ?? []).find(({ user }) => isMe(user, me));
  const at = mine?.participated_on ?? target.stack?.find(({ number }) => number === pr.id)?.reviewed?.at ?? null;
  const did = mine?.state === "changes_requested" ? "you asked for changes" : mine?.state === "approved" ? "you approved it" : "you commented";
  const byMe = (message: Change["comments"][number]) => message.author?.login === me.account_id;
  const remark = (message: Change["comments"][number]) => ({ by: message.author ? (message.author.name ?? message.author.login) : null, body: message.body ?? "" });
  return {
    url: target.url,
    me: name,
    did: at ? `${did}, last on ${at}` : did,
    reviewed: at ? details.pushes?.findLast((push) => push.at <= at)?.head : undefined,
    gone: "Bitbucket's log has no push from before your last review",
    head: said.headCommit,
    base: said.base,
    reviews: [],
    comments: said.comments.filter(byMe).map(remark),
    threads: said.threads
      .filter(({ messages }) => messages.some(byMe))
      .map((thread) => ({ place: thread.messages[0]?.url ?? "a task", resolved: thread.resolved, remarks: thread.messages.map(remark), more: 0 })),
    unread: [],
  };
}

const ref = (pr: PullRequest): string => `${HOST}/${pr.destination.repository.full_name}#${pr.id}`;

// Bitbucket Cloud, once bkt is signed in to it, and once it was listed, to say it's signed out.
export function bitbucketCloud(run: RunBkt, now: () => number = Date.now): Adapter {
  const ask = asking(run, now);
  const source = bitbucketSource(ask, now);
  return {
    provider: "bitbucket",
    source: () => source,
    async hosts(listed) {
      try {
        await ask("/user", { params: { fields: "uuid" }, timeoutMs: TAPPED_MS });
        return [HOST];
      } catch (error) {
        if (error instanceof NoBkt) return null;
        if (signedOut(error)) return listed.includes(HOST) ? [HOST] : [];
        if (listed.includes(HOST)) return [HOST];
        throw error;
      }
    },
  };
}
