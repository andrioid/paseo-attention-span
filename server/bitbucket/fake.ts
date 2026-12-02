import type { Comment, Participant, PullRequest, Status, Task, User } from "./adapter";
import { NoBkt, type RunBkt } from "./bkt";
import type { CliAnswer } from "../cli";
import { at, MINUTE } from "../test-harness";

// A made-up Bitbucket Cloud and bkt, for tests, answering as the real ones did in a test repository.

export const HOST = "bitbucket.org";
export const HOUR = 60 * MINUTE;
export const user = (name: string): User => ({
  uuid: `{${name}}`,
  account_id: `557058:${name}`,
  display_name: name[0].toUpperCase() + name.slice(1),
  links: { avatar: { href: `https://avatars.example/${name}` } },
});
export const [me, bob, carol] = [user("me"), user("bob"), user("carol")];
export const key = (repo: string, id: number) => `${HOST}/${repo}#${id}`;

export interface Made {
  pr: PullRequest;
  comments: Comment[];
  tasks: Task[];
  statuses: Status[];
  // When each head was pushed, oldest first.
  pushes: { at: string; head: string }[];
  conflict?: boolean;
}

// A pull request in `repo`, opened by `author` two days ago, with nothing on it unless `fields` says otherwise.
export function made(repo: string, id: number, author: User, fields: Partial<PullRequest> = {}): Made {
  const head = `head-${id}`;
  return {
    pr: {
      id,
      title: `Change ${id}`,
      description: `About change ${id}.`,
      state: "OPEN",
      draft: false,
      created_on: at(-48 * HOUR),
      updated_on: at(-24 * HOUR),
      comment_count: 0,
      task_count: 0,
      author,
      source: { branch: { name: `branch-${id}` }, commit: { hash: head }, repository: { full_name: repo } },
      destination: { branch: { name: "main" }, commit: { hash: "main" }, repository: { full_name: repo, uuid: `{${repo}}` } },
      links: { html: { href: `https://${HOST}/${repo}/pull-requests/${id}` } },
      participants: [],
      reviewers: [],
      ...fields,
    },
    comments: [],
    tasks: [],
    statuses: [],
    pushes: [{ at: at(-48 * HOUR), head }],
  };
}
export const reviewer = (who: User, state: Participant["state"] = null, when: string | null = null): Participant => ({ user: who, role: "REVIEWER", state, participated_on: when });
let ids = 0;
export const comment = (by: User, raw: string, when: string, fields: Partial<Comment> = {}): Comment => ({
  id: ++ids,
  created_on: when,
  content: { raw },
  user: by,
  links: { html: { href: `https://${HOST}/c/${ids}` } },
  ...fields,
});

// Bitbucket as bkt reaches it, by path; every request is kept.
export function bitbucket() {
  const site = {
    signedIn: me as User | null,
    workspaces: ["acme"],
    repositories: ["acme/shop", "acme/tools"],
    prs: [] as Made[],
    // Repositories that answer with this status.
    failing: new Map<string, number>(),
    asked: [] as string[],
    missing: false,
    // The workspace's members, the branch's default strategy, merges asked with which, and whether a merge meets a moved ref.
    members: [me, bob, carol],
    strategy: "squash",
    merged: [] as { id: number; strategy?: string }[],
    moves: false,
    blocking: [] as { type: string; check?: { kind: string } }[],
    // Its merge checks answered without the checks; a change answered with nothing and not made.
    noChecks: false,
    ignores: false,
    // How many requests ran at once, at most.
    running: 0,
    most: 0,
  };
  const error = (status: number, said: string): CliAnswer => ({ code: 1, stdout: "", stderr: `Error: ${status} ${said}` });
  const run: RunBkt = async (args) => {
    site.running++;
    site.most = Math.max(site.most, site.running);
    try {
      await Promise.resolve();
      if (site.missing) throw new NoBkt();
      return answering(args);
    } finally {
      site.running--;
    }
  };
  // What bkt answers to `args`, said at once.
  const answering = (args: string[]): CliAnswer => {
    const path = args[1];
    const param = (name: string) => {
      const at = args.findIndex((arg, index) => args[index - 1] === "--param" && arg.startsWith(`${name}=`));
      return at < 0 ? undefined : args[at].slice(name.length + 1);
    };
    // A page of a list, as asked for, newest first where that's asked.
    const answer = (body: unknown): CliAnswer => {
      const values = (body as { values?: { created_on?: string }[] }).values;
      if (!values) return { code: 0, stdout: JSON.stringify(body), stderr: "" };
      const sorted = param("sort") === "-created_on" ? values.toSorted((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? "")) : values;
      const size = Number(param("pagelen") ?? 50);
      const page = Number(param("page") ?? 1);
      const shown = sorted.slice((page - 1) * size, page * size);
      return { code: 0, stdout: JSON.stringify({ values: shown, ...(page * size < sorted.length ? { next: "more" } : {}) }), stderr: "" };
    };
    site.asked.push(path);
    if (!site.signedIn) return { code: 1, stdout: "", stderr: "Error: no active context; run `bkt context use <name>`" };
    if (path === "/user") return answer(site.signedIn);
    const method = args[args.indexOf("--method") + 1] ?? "GET";
    const body = args.includes("--input") ? JSON.parse(args[args.indexOf("--input") + 1]) : undefined;
    if (/^\/workspaces\/[^/]+\/members$/.test(path)) return answer({ values: site.members.map((user) => ({ user })) });
    if (path.endsWith("/effective-default-reviewers")) return answer({ values: [{ user: carol }] });
    if (/\/refs\/branches\//.test(path)) return answer({ default_merge_strategy: site.strategy });
    if (path === "/user/workspaces") return answer({ values: site.workspaces.map((slug) => ({ workspace: { slug } })) });
    // A repository's requests fail, or a workspace's list of repositories.
    for (const [repo, status] of site.failing) if (repo.includes("/") ? path.startsWith(`/repositories/${repo}/`) : path === `/repositories/${repo}`) return error(status, "Something went wrong");
    const q = param("q") ?? "";
    const mine = /^\/workspaces\/([^/]+)\/pullrequests\/(.+)$/.exec(path);
    if (mine) {
      const states = [...q.matchAll(/state = "(\w+)"/g)].map(([, state]) => state);
      const since = /updated_on > (\S+?)\)*$/.exec(q)?.[1];
      return answer({
        values: site.prs
          .map(({ pr }) => pr)
          .filter(
            (pr) =>
              pr.author?.uuid === mine[2] && pr.destination.repository.full_name.startsWith(`${mine[1]}/`) && states.includes(pr.state) && (pr.state === "OPEN" || !since || pr.updated_on > since),
          ),
      });
    }
    const recent = /^\/repositories\/([^/]+)$/.exec(path);
    if (recent) return answer({ values: site.repositories.filter((repo) => repo.startsWith(`${recent[1]}/`)).map((full_name) => ({ full_name })) });
    const repository = /^\/repositories\/([^/]+\/[^/]+)$/.exec(path);
    if (repository) return site.repositories.includes(repository[1]) ? answer({ full_name: repository[1], mainbranch: { name: "main" } }) : error(404, "Not Found");
    const list = /^\/repositories\/([^/]+\/[^/]+)\/pullrequests$/.exec(path);
    if (list) {
      const uuid = /reviewers\.uuid = "([^"]+)"/.exec(q)?.[1];
      return answer({
        values: site.prs.map(({ pr }) => pr).filter((pr) => pr.destination.repository.full_name === list[1] && pr.state === "OPEN" && (pr.reviewers ?? []).some((one) => one.uuid === uuid)),
      });
    }
    const one = /^\/repositories\/([^/]+\/[^/]+)\/pullrequests\/(\d+)(?:\/([\w/]+))?$/.exec(path);
    const pr = one && site.prs.find(({ pr }) => pr.destination.repository.full_name === one[1] && pr.id === Number(one[2]));
    if (one && !pr) return error(404, "Not Found");
    if (pr) {
      const part = one[3];
      if (!part && method === "PUT") {
        if (site.ignores) return answer({});
        if (body.draft !== undefined) pr.pr.draft = body.draft;
        if (body.reviewers) pr.pr.reviewers = site.members.filter((user) => body.reviewers.some((one: User) => one.uuid === user.uuid));
        return answer(pr.pr);
      }
      if (!part) return answer(pr.pr);
      if (part === "merge" && method === "POST") {
        if (site.moves) return error(409, "Conflict");
        site.merged.push({ id: pr.pr.id, strategy: body.merge_strategy });
        Object.assign(pr.pr, { state: "MERGED", closed_by: site.signedIn, closed_on: at(0) });
        return answer(pr.pr);
      }
      if (part === "decline" && method === "POST") return answer(Object.assign(pr.pr, { state: "DECLINED", closed_by: site.signedIn, closed_on: at(0) }));
      if (part === "comments" && method === "POST") {
        pr.comments.push(comment(site.signedIn, body.content.raw, at(0)));
        return answer(pr.comments.at(-1));
      }
      if (part === "comments") return answer({ values: pr.comments });
      if (part === "tasks") return answer({ values: pr.tasks });
      if (part === "statuses") return answer({ values: pr.statuses });
      if (part === "activity") return answer({ values: pr.pushes.toReversed().map(({ at: date, head }) => ({ update: { date, source: { commit: { hash: head } } } })) });
      if (part === "diffstat") return answer({ values: [{ lines_added: 3, lines_removed: 1 }] });
      if (part === "mergeability/checks" && site.noChecks) return answer({});
      if (part === "mergeability/checks")
        return answer({
          values: [
            { type: "pullrequest_state_check", status: "PASSED", blocking: false },
            { type: "git_mergeability_check", status: pr.conflict ? "FAILED" : "PASSED", reason: pr.conflict ? "conflicts" : "clean", blocking: !!pr.conflict },
            ...site.blocking.map((check) => ({ ...check, status: "FAILED", blocking: true })),
          ],
        });
    }
    return error(404, `Not Found: ${path}`);
  };
  return { site, run, answering };
}
