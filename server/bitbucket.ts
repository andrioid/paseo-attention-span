import type { AttentionConfig } from "../shared/config";
import { bitbucketRepoOf } from "../shared/config";
import { type BktApi, activeWorkspace, bktApi, runBkt } from "./bkt";
import { type BbComment, type BbPr, type BbStatus, type BbUser, type BitbucketData, type BitbucketHistory, bbPrKey } from "./bitbucket-types";

// Reads Bitbucket Cloud through bkt, GET only [SRC-03, SAFE-02], and lightly [BB-01]: one request lists my PRs in a workspace,
// one asks each repo for review requests, and comments are read only for a PR that changed since the last refresh.

const PR_FIELD_LIST = [
  "id",
  "title",
  "draft",
  "created_on",
  "updated_on",
  "comment_count",
  "task_count",
  "author.display_name",
  "author.uuid",
  "author.account_id",
  "author.links.avatar.href",
  "source.branch.name",
  "source.commit.hash",
  "destination.branch.name",
  "destination.repository.full_name",
  "links.html.href",
  "participants.role",
  "participants.approved",
  "participants.state",
  "participants.participated_on",
  "participants.user.display_name",
  "participants.user.uuid",
  "participants.user.account_id",
  "participants.user.links.avatar.href",
];
const fieldsOf = (fields: string[]) =>
  fields
    .map((field) => `values.${field}`)
    .concat("next")
    .join(",");
const PR_FIELDS = fieldsOf(PR_FIELD_LIST);
// History's also say when and by whom each was merged [BB-02, HIS-05].
const HISTORY_FIELDS = fieldsOf([...PR_FIELD_LIST, "closed_on", "closed_by.display_name", "closed_by.uuid", "closed_by.account_id"]);

const iso = (time: string | null | undefined): string => (time ? new Date(time).toISOString() : (time as string));
// Bitbucket's microsecond times with an offset, as the ISO strings the rest of Attention Span compares.
function normalize(pr: BbPr): BbPr {
  return {
    ...pr,
    created_on: iso(pr.created_on),
    updated_on: iso(pr.updated_on),
    ...(pr.closed_on ? { closed_on: iso(pr.closed_on) } : {}),
    participants: (pr.participants ?? []).map((p) => ({ ...p, participated_on: p.participated_on ? iso(p.participated_on) : null })),
  };
}

// Also what session context asks for, so both know who wrote each comment [SES-04, REV-02].
export const COMMENT_FIELDS = [
  "id",
  "created_on",
  "deleted",
  "content.raw",
  "parent.id",
  "inline.path",
  "inline.to",
  "inline.from",
  "resolution.created_on",
  "user.display_name",
  "user.uuid",
  "user.account_id",
  "user.links.avatar.href",
  "links.html.href",
]
  .map((field) => `values.${field}`)
  .concat("next")
  .join(",");

// Repos asked for review requests besides the configured and my Paseo projects': the workspace's most recently active.
const RECENT_REPOS = 30;
// Which repos were recently active changes slowly, so it's asked at most this often [BB-01].
const RECENT_REPOS_MS = 60 * 60_000;
const MAX_REPOS = 60;
// bkt calls running at once. Each costs a process and a connection, so a refresh's time is mostly its rounds of calls.
const CONCURRENCY = 8;
// Resolving a thread may not change the PR's `updated_on` or comment count, so a PR with an open inline thread has its
// comments read again at most this often anyway.
const OPEN_THREADS_MS = 10 * 60_000;

// What was read about a PR last time, so one that didn't change isn't read again.
interface Remembered {
  updatedOn: string;
  commentCount: number;
  comments: BbComment[];
  // The latest commit's date: on mine, whether I pushed after a decision [PRS-02, PRS-16]; on others', whether they pushed
  // after mine [REV-02].
  commitAt?: string;
  // The head commit when last read, and when a refresh first saw it change: a commit's date is its author date, which an
  // amend or rebase keeps, so a force-push is told by its hash changing [PRS-02, PRS-16, REV-02].
  head?: string;
  pushedAt?: string;
  readAt: number;
}

export class BitbucketReader {
  // Who bkt is signed in as, per bkt context, so changing the context asks again.
  private me: { context: string | undefined; user: BbUser } | null = null;
  private remembered = new Map<string, Remembered>();
  private recent = new Map<string, { at: number; repos: string[] }>();

  // `projectRepos` are my Paseo projects' project keys, "remote:bitbucket.org/ws/slug".
  // Nothing waits on more than it needs: review requests in the repos already known are asked while my PRs and the recent
  // repos are listed, and each PR's comments and statuses are read as soon as it's found [BB-01].
  async read(config: AttentionConfig["bitbucket"], now: Date, mentionDays: number, projectKeys: string[], bkt: BktApi = bktApi(config.context)): Promise<BitbucketData> {
    const api = limited(bkt, CONCURRENCY);
    const me = await this.signedIn(api, config.context);
    const workspaces = config.workspaces.length ? config.workspaces : await this.contextWorkspaces(config.context);
    if (workspaces.length === 0) throw new Error("No Bitbucket workspace: choose one in Settings, or give bkt's context a workspace.");
    const inWorkspaces = (repo: string) => workspaces.some((workspace) => repo.toLowerCase().startsWith(`${workspace.toLowerCase()}/`)) || config.repos.includes(repo);

    const comments: BitbucketData["comments"] = {};
    const commits: BitbucketData["commits"] = {};
    const statuses: BitbucketData["statuses"] = {};
    const readPr = async (pr: BbPr) => {
      const read = await this.read1(api, pr, now);
      comments[bbPrKey(pr)] = read.comments;
      if (read.commitAt) commits[bbPrKey(pr)] = read.commitAt;
    };
    const readStatuses = async (pr: BbPr) => {
      const repo = pr.destination.repository.full_name;
      statuses[bbPrKey(pr)] = await api<{ values: BbStatus[] }>(`/repositories/${repo}/pullrequests/${pr.id}/statuses`, { pagelen: "50", fields: "values.state,values.name,values.url" })
        .then((list) => list.values)
        .catch(() => []);
    };

    // A repo that can't be asked, like one I can't see, costs only its own review requests, unless none can be asked.
    // Each is asked once, however its sources spell it, so a PR isn't listed twice.
    const asked = new Set<string>();
    const failures: Error[] = [];
    const reviewing: BbPr[] = [];
    const askRepos = (repos: string[]) =>
      Promise.all(
        repos
          .filter((repo) => inWorkspaces(repo) && !asked.has(repo.toLowerCase()) && asked.size < MAX_REPOS && asked.add(repo.toLowerCase()))
          .map(async (repo) => {
            const list = await api<{ values: BbPr[] }>(`/repositories/${repo}/pullrequests`, { q: `state="OPEN" AND reviewers.uuid="${me.uuid}"`, pagelen: "50", fields: PR_FIELDS }).catch((error: Error) => {
              failures.push(error);
              return { values: [] as BbPr[] };
            });
            const found = list.values.map(normalize).filter((pr) => !same(pr.author, me));
            reviewing.push(...found);
            await Promise.all(found.map((pr) => readPr(pr)));
          }),
      );

    const known = askRepos([...config.repos, ...projectKeys.flatMap((key) => bitbucketRepoOf(key) ?? [])]);
    const mine = Promise.all(
      workspaces.map((workspace) => api<{ values: BbPr[] }>(`/workspaces/${workspace}/pullrequests/${me.uuid}`, { state: "OPEN", pagelen: "50", fields: PR_FIELDS }, { pages: 2 })),
    ).then((lists) => lists.flatMap((list) => list.values).map(normalize).filter((pr) => same(pr.author, me)));
    const recent = this.recentRepos(api, workspaces, now, mentionDays);
    const ownReads = mine.then((prs) => Promise.all(prs.flatMap((pr) => [readPr(pr), readStatuses(pr)])));
    // The rest, in the order they count towards MAX_REPOS: the recently active, then those of my own PRs.
    const rest = Promise.all([recent, mine]).then(([repos, prs]) => askRepos([...repos, ...prs.map((pr) => pr.destination.repository.full_name)]));
    const [own] = await Promise.all([mine, known, recent, ownReads, rest]);
    if (asked.size > 0 && failures.length === asked.size) throw failures[0];

    // Forget PRs that are no longer listed.
    const listed = new Set([...own, ...reviewing].map(bbPrKey));
    for (const key of this.remembered.keys()) if (!listed.has(key)) this.remembered.delete(key);
    return { me, mine: own, reviewing, comments, statuses, commits };
  }

  // My PRs merged since `since`, one request per workspace, and others' I reviewed, one per repo the live refresh would ask
  // for review requests plus those of my merged PRs. Bitbucket's filter can only ask for reviewers, so one I decided on
  // without being added isn't found. A repo that can't be asked costs only its own, unless none can be [BB-02, HIS-02].
  async history(config: AttentionConfig["bitbucket"], since: string, now: Date, mentionDays: number, projectKeys: string[], bkt: BktApi = bktApi(config.context)): Promise<BitbucketHistory> {
    const api = limited(bkt, CONCURRENCY);
    const me = await this.signedIn(api, config.context);
    const workspaces = config.workspaces.length ? config.workspaces : await this.contextWorkspaces(config.context);
    if (workspaces.length === 0) throw new Error("No Bitbucket workspace: choose one in Settings, or give bkt's context a workspace.");
    const inWorkspaces = (repo: string) => workspaces.some((workspace) => repo.toLowerCase().startsWith(`${workspace.toLowerCase()}/`)) || config.repos.includes(repo);
    // `updated_on` is never before the merge, so it narrows the search; the merge itself decides.
    const mergedSince = `state="MERGED" AND updated_on>${since}`;
    const inWeeks = (pr: BbPr) => !!pr.closed_on && pr.closed_on >= since;
    const recent = this.recentRepos(api, workspaces, now, mentionDays).catch(() => [] as string[]);
    const merged = (
      await Promise.all(
        workspaces.map((workspace) => api<{ values: BbPr[] }>(`/workspaces/${workspace}/pullrequests/${me.uuid}`, { q: mergedSince, sort: "-updated_on", pagelen: "50", fields: HISTORY_FIELDS }, { pages: 4 })),
      )
    )
      .flatMap((list) => list.values)
      .map(normalize)
      .filter((pr) => same(pr.author, me) && inWeeks(pr));

    const asked = new Set<string>();
    const repos = [...config.repos, ...projectKeys.flatMap((key) => bitbucketRepoOf(key) ?? []), ...merged.map((pr) => pr.destination.repository.full_name), ...(await recent)].filter(
      (repo) => inWorkspaces(repo) && !asked.has(repo.toLowerCase()) && asked.size < MAX_REPOS && asked.add(repo.toLowerCase()),
    );
    const failures: Error[] = [];
    const lists = await Promise.all(
      repos.map((repo) =>
        api<{ values: BbPr[] }>(`/repositories/${repo}/pullrequests`, { q: `${mergedSince} AND reviewers.uuid="${me.uuid}"`, sort: "-updated_on", pagelen: "50", fields: HISTORY_FIELDS }, { pages: 2 }).catch((error: Error) => {
          failures.push(error);
          return { values: [] as BbPr[] };
        }),
      ),
    );
    if (repos.length > 0 && failures.length === repos.length) throw failures[0];
    const looked = (pr: BbPr) => pr.participants.some((p) => same(p.user, me) && (!!p.state || !!p.participated_on));
    const reviewed = lists
      .flatMap((list) => list.values)
      .map(normalize)
      .filter((pr) => !same(pr.author, me) && inWeeks(pr) && looked(pr));
    return { me, merged, reviewed };
  }

  // Each workspace's most recently active repos, asked again after RECENT_REPOS_MS.
  private async recentRepos(api: BktApi, workspaces: string[], now: Date, mentionDays: number): Promise<string[]> {
    const since = new Date(now.getTime() - mentionDays * 86_400_000).toISOString();
    const lists = await Promise.all(
      workspaces.map(async (workspace) => {
        const cached = this.recent.get(workspace);
        if (cached && now.getTime() - cached.at < RECENT_REPOS_MS) return cached.repos;
        const list = await api<{ values: { full_name: string }[] }>(`/repositories/${workspace}`, { q: `updated_on>${since}`, sort: "-updated_on", pagelen: String(RECENT_REPOS), fields: "values.full_name" });
        const repos = list.values.map((repo) => repo.full_name);
        this.recent.set(workspace, { at: now.getTime(), repos });
        return repos;
      }),
    );
    return lists.flat();
  }

  // Asked once per bkt context; an answer without a uuid isn't kept, so the next refresh asks again.
  private async signedIn(api: BktApi, context: string | undefined): Promise<BbUser> {
    if (this.me && this.me.context === context) return this.me.user;
    const user = await api<BbUser>("/user", { fields: "display_name,uuid,account_id,links.avatar.href" });
    if (!user.uuid) throw new Error("Bitbucket didn't say who bkt is signed in as.");
    if (this.me && this.me.context !== context) this.remembered.clear();
    this.me = { context, user };
    return user;
  }

  // A PR's comments and when it was last pushed; read again only when it changed since the last refresh, or now and then
  // while it has an open inline thread [BB-01].
  private async read1(api: BktApi, pr: BbPr, now: Date): Promise<Remembered> {
    const key = bbPrKey(pr);
    const before = this.remembered.get(key);
    const head = pr.source.commit?.hash;
    const pushed = !!before?.head && !!head && before.head !== head;
    const openThread = (before?.comments ?? []).some((comment) => comment.inline && !comment.parent && !comment.resolution);
    const stale = openThread && now.getTime() - (before?.readAt ?? 0) >= OPEN_THREADS_MS;
    if (before && !pushed && !stale && before.updatedOn === pr.updated_on && before.commentCount === (pr.comment_count ?? 0) && before.commitAt) return before;
    const repo = pr.destination.repository.full_name;
    const [{ values }, commitAt] = await Promise.all([
      api<{ values: BbComment[] }>(`/repositories/${repo}/pullrequests/${pr.id}/comments`, { pagelen: "100", fields: COMMENT_FIELDS }, { pages: 5 }),
      api<{ values: { date?: string }[] }>(`/repositories/${repo}/pullrequests/${pr.id}/commits`, { pagelen: "1", fields: "values.date" }).then((list) => list.values[0]?.date),
    ]);
    const pushedAt = pushed ? now.toISOString() : before?.pushedAt;
    const dated = commitAt ? iso(commitAt) : undefined;
    const read: Remembered = {
      updatedOn: pr.updated_on,
      commentCount: pr.comment_count ?? 0,
      comments: values.filter((comment) => !comment.deleted).map((comment) => ({ ...comment, created_on: iso(comment.created_on) })),
      commitAt: dated && pushedAt ? (dated > pushedAt ? dated : pushedAt) : (dated ?? pushedAt),
      head,
      pushedAt,
      readAt: now.getTime(),
    };
    this.remembered.set(key, read);
    return read;
  }

  // The workspace of bkt's chosen context.
  private async contextWorkspaces(context?: string): Promise<string[]> {
    const { code, stdout } = await runBkt(["context", "list", "--json"]);
    const workspace = code === 0 ? activeWorkspace(stdout, context) : null;
    return workspace ? [workspace] : [];
  }
}

export const same = (a: BbUser | null | undefined, b: BbUser | null | undefined): boolean =>
  !!a && !!b && ((!!a.uuid && a.uuid === b.uuid) || (!!a.account_id && a.account_id === b.account_id));

// `api` with at most `size` calls running at once; the rest wait their turn.
function limited(api: BktApi, size: number): BktApi {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(...args: Parameters<BktApi>): Promise<T> => {
    // A finished call hands its slot straight to the next waiting one.
    if (running < size) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await api<T>(...args);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
