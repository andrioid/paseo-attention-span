import type { AttentionConfig } from "../shared/config";
import { bitbucketRepoOf } from "../shared/config";
import { type BktApi, bktApi, runBkt } from "./bkt";
import { type BbComment, type BbPr, type BbStatus, type BbUser, type BitbucketData, bbPrKey } from "./bitbucket-types";

// Reads Bitbucket Cloud through bkt, GET only [SRC-03, SAFE-02], and lightly [BB-01]: one request lists my PRs in a workspace,
// one asks each repo for review requests, and comments are read only for a PR that changed since the last refresh.

const PR_FIELDS = [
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
]
  .map((field) => `values.${field}`)
  .concat("next")
  .join(",");

const iso = (time: string | null | undefined): string => (time ? new Date(time).toISOString() : (time as string));
// Bitbucket's microsecond times with an offset, as the ISO strings the rest of Attention Span compares.
function normalize(pr: BbPr): BbPr {
  return { ...pr, created_on: iso(pr.created_on), updated_on: iso(pr.updated_on), participants: (pr.participants ?? []).map((p) => ({ ...p, participated_on: p.participated_on ? iso(p.participated_on) : null })) };
}

const COMMENT_FIELDS = [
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
const CONCURRENCY = 4;

// What was read about a PR last time, so one that didn't change isn't read again.
interface Remembered {
  updatedOn: string;
  commentCount: number;
  comments: BbComment[];
  // The latest commit's date, asked for only on my PRs.
  commitAt?: string;
}

export class BitbucketReader {
  private me: BbUser | null = null;
  private remembered = new Map<string, Remembered>();

  // `projectRepos` are my Paseo projects' project keys, "remote:bitbucket.org/ws/slug".
  async read(config: AttentionConfig["bitbucket"], now: Date, mentionDays: number, projectKeys: string[], api: BktApi = bktApi(config.context)): Promise<BitbucketData> {
    const me = (this.me ??= await api<BbUser>("/user", { fields: "display_name,uuid,account_id,links.avatar.href" }));
    if (!me.uuid) throw new Error("Bitbucket didn't say who bkt is signed in as.");
    const workspaces = config.workspaces.length ? config.workspaces : await this.contextWorkspaces(config.context);
    if (workspaces.length === 0) throw new Error("No Bitbucket workspace: choose one in Settings, or give bkt's context a workspace.");

    const lists = await pool(
      workspaces,
      (workspace) => api<{ values: BbPr[] }>(`/workspaces/${workspace}/pullrequests/${me.uuid}`, { state: "OPEN", pagelen: "50", fields: PR_FIELDS }, { pages: 2 }),
    );
    const mine = lists.flatMap((list) => list.values).map(normalize).filter((pr) => same(pr.author, me));

    const since = new Date(now.getTime() - mentionDays * 86_400_000).toISOString();
    const recent = await pool(workspaces, (workspace) =>
      api<{ values: { full_name: string }[] }>(`/repositories/${workspace}`, { q: `updated_on>${since}`, sort: "-updated_on", pagelen: String(RECENT_REPOS), fields: "values.full_name" }).then((list) => list.values.map((repo) => repo.full_name)),
    );
    const repos = [...new Set([...config.repos, ...projectKeys.flatMap((key) => bitbucketRepoOf(key) ?? []), ...recent.flat(), ...mine.map((pr) => pr.destination.repository.full_name)])]
      .filter((repo) => workspaces.some((workspace) => repo.toLowerCase().startsWith(`${workspace.toLowerCase()}/`)) || config.repos.includes(repo))
      .slice(0, 60);
    // A repo that can't be asked, like one I can't see, costs only its own review requests, unless none can be asked.
    const failures: Error[] = [];
    const asked = await pool(repos, (repo) =>
      api<{ values: BbPr[] }>(`/repositories/${repo}/pullrequests`, { q: `state="OPEN" AND reviewers.uuid="${me.uuid}"`, pagelen: "50", fields: PR_FIELDS }).catch((error: Error) => {
        failures.push(error);
        return { values: [] as BbPr[] };
      }),
    );
    if (repos.length > 0 && failures.length === repos.length) throw failures[0];
    const reviewing = asked.flatMap((list) => list.values).map(normalize).filter((pr) => !same(pr.author, me));

    const all = [...mine, ...reviewing];
    const comments: BitbucketData["comments"] = {};
    const commits: BitbucketData["commits"] = {};
    const own = new Set(mine.map(bbPrKey));
    await pool(all, async (pr) => {
      const read = await this.read1(api, pr, own.has(bbPrKey(pr)));
      comments[bbPrKey(pr)] = read.comments;
      if (read.commitAt) commits[bbPrKey(pr)] = read.commitAt;
    });
    const statuses: BitbucketData["statuses"] = {};
    await pool(mine, async (pr) => {
      const repo = pr.destination.repository.full_name;
      statuses[bbPrKey(pr)] = await api<{ values: BbStatus[] }>(`/repositories/${repo}/pullrequests/${pr.id}/statuses`, { pagelen: "50", fields: "values.state,values.name,values.url" })
        .then((list) => list.values)
        .catch(() => []);
    });
    // Forget PRs that are no longer listed.
    const listed = new Set(all.map(bbPrKey));
    for (const key of this.remembered.keys()) if (!listed.has(key)) this.remembered.delete(key);
    return { me, mine, reviewing, comments, statuses, commits };
  }

  // A PR's comments, and for mine its latest commit's date; read again only when it changed since the last refresh.
  private async read1(api: BktApi, pr: BbPr, own: boolean): Promise<Remembered> {
    const key = bbPrKey(pr);
    const before = this.remembered.get(key);
    if (before && before.updatedOn === pr.updated_on && before.commentCount === (pr.comment_count ?? 0) && (!own || before.commitAt)) return before;
    const repo = pr.destination.repository.full_name;
    const [{ values }, commitAt] = await Promise.all([
      api<{ values: BbComment[] }>(`/repositories/${repo}/pullrequests/${pr.id}/comments`, { pagelen: "100", fields: COMMENT_FIELDS }, { pages: 5 }),
      own
        ? api<{ values: { date?: string }[] }>(`/repositories/${repo}/pullrequests/${pr.id}/commits`, { pagelen: "1", fields: "values.date" }).then((list) => list.values[0]?.date)
        : Promise.resolve(undefined),
    ]);
    const read: Remembered = { updatedOn: pr.updated_on, commentCount: pr.comment_count ?? 0, comments: values.filter((comment) => !comment.deleted).map((comment) => ({ ...comment, created_on: iso(comment.created_on) })), commitAt: commitAt ? iso(commitAt) : undefined };
    this.remembered.set(key, read);
    return read;
  }

  // The workspace of bkt's chosen context.
  private async contextWorkspaces(context?: string): Promise<string[]> {
    const { code, stdout } = await runBkt(["context", "list", "--json"]);
    if (code !== 0) return [];
    const contexts = (JSON.parse(stdout) as { contexts?: { name: string; active?: boolean; workspace?: string }[] }).contexts ?? [];
    const found = context ? contexts.find((candidate) => candidate.name === context) : contexts.find((candidate) => candidate.active);
    return found?.workspace ? [found.workspace] : [];
  }
}

export const same = (a: BbUser | null | undefined, b: BbUser | null | undefined): boolean =>
  !!a && !!b && ((!!a.uuid && a.uuid === b.uuid) || (!!a.account_id && a.account_id === b.account_id));

// `work` over `items`, a few at a time, in order.
async function pool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}
