import type { CliAnswer } from "../cli";
import { at, MINUTE } from "../test-harness";
import type { AssignedIssue, EndedMergeRequest, MergeRequest, User } from "./adapter";
import type { RunGlab } from "./glab";

// A made-up glab, for tests: canned answers built from what a scenario says GitLab has. A list answers what's given for it,
// as GitLab would find it; a lookup by alias answers what's given for a part of what it asks; REST reads answer by path;
// writes are kept, and answered done unless told to refuse. Fields an older GitLab lacks are refused as it refuses them.

export const HOST = "gitlab.com";
export const PATH = "group/app";
const DAY = 24 * 60 * MINUTE;
// Each list by what it asks, as GitLab would find it: whose merge requests or issues, in which state.
const LISTS = {
  mine: /authoredMergeRequests\(state: opened/,
  reviews: /reviewRequestedMergeRequests\(state: opened/,
  ended: /authoredMergeRequests\(state: merged, updatedAfter[^]*authoredMergeRequests\(state: closed/,
  todos: /todos\(/,
  assigned: /issues\(assigneeUsernames: \$logins, state: opened/,
  merged: /authoredMergeRequests\(state: merged, mergedAfter/,
  reviewed: /reviewRequestedMergeRequests\(state: merged/,
  approved: /mergeRequests\(approvedBy: \$logins, state: merged/,
  closed: /issues\(assigneeUsernames: \$logins, state: closed/,
};
type List = keyof typeof LISTS;
export const user = (username: string, bot = false): User => ({ username, avatarUrl: null, bot });
const nodes = <T>(...of: T[]) => ({ nodes: of });
const url = (iid: number, kind = "merge_requests") => `https://${HOST}/${PATH}/-/${kind}/${iid}`;

// A merge request of mine in group/app, opened two days ago, passing and mergeable, nobody asked, unless `fields` says otherwise.
export const mr = (iid: number, fields: Partial<MergeRequest> = {}): MergeRequest => ({
  id: `gid://gitlab/MergeRequest/${iid}`,
  iid: String(iid),
  title: `MR ${iid}`,
  webUrl: url(iid),
  createdAt: at(-2 * DAY),
  updatedAt: at(-DAY),
  state: "opened",
  description: "",
  descriptionHtml: "",
  author: user("me"),
  notes: nodes(),
  reviewers: nodes(),
  draft: false,
  sourceBranch: `branch-${iid}`,
  targetBranch: "main",
  diffHeadSha: String(iid).padStart(40, "a"),
  sourceProjectId: 1,
  targetProjectId: 1,
  project: { fullPath: PATH, repository: { rootRef: "main" } },
  assignees: nodes(),
  commits: nodes({ committedDate: at(-DAY) }),
  headPipeline: { status: "SUCCESS" },
  conflicts: false,
  detailedMergeStatus: "MERGEABLE",
  divergedFromTargetBranch: false,
  shouldBeRebased: false,
  rebaseInProgress: false,
  mergeError: null,
  autoMergeEnabled: false,
  approved: true,
  approvedBy: nodes(),
  userPermissions: { canMerge: true, updateMergeRequest: true, pushToSourceBranch: true },
  ...fields,
});

// An open issue in group/app, opened five days ago, of no type, unless `fields` says otherwise.
export const issue = (iid: number, fields: Partial<AssignedIssue> = {}): AssignedIssue => ({
  id: `gid://gitlab/Issue/${iid}`,
  iid: String(iid),
  title: `Issue ${iid}`,
  webUrl: url(iid, "issues"),
  createdAt: at(-5 * DAY),
  reference: `${PATH}#${iid}`,
  type: "ISSUE",
  labels: nodes(),
  ...fields,
});

// A merge request of mine that `by` merged, or closed, a minute ago.
export const ended = (iid: number, by: string, merged = true): EndedMergeRequest => ({
  id: `gid://gitlab/MergeRequest/${iid}`,
  iid: String(iid),
  title: `MR ${iid}`,
  webUrl: url(iid),
  sourceBranch: `branch-${iid}`,
  mergedAt: merged ? at(-MINUTE) : null,
  closedAt: at(-MINUTE),
  project: { fullPath: PATH },
  mergeUser: merged ? user(by) : null,
  assignees: nodes(),
});

// What each list holds when a test says nothing of it.
const EMPTY: Record<List, unknown> = {
  mine: { mine: nodes() },
  reviews: { reviews: nodes() },
  ended: { merged: nodes(), closed: nodes() },
  todos: { todos: nodes() },
  assigned: nodes(),
  merged: { mrs: nodes() },
  reviewed: { mrs: nodes() },
  approved: nodes(),
  closed: nodes(),
};

export function gitLab() {
  const site = {
    // Who glab is signed in as; null when it isn't.
    login: "me" as string | null,
    // What each list answers, as its `list`.
    lists: {} as Partial<Record<List, unknown>>,
    // What a lookup by alias answers, by a part of what it asks; null for anything else.
    lookup: {} as Record<string, unknown>,
    // REST reads, by path; 404 for anything else.
    rest: {} as Record<string, unknown>,
    // Fields, as "Type.field", this GitLab is too old to have.
    older: [] as string[],
    // The next answers of this list leave out its first merge request, with an error saying so.
    broken: null as "mine" | null,
    // Every request is answered that there were too many.
    limited: false,
    // Writes refused, with GitLab's words.
    refuse: null as string | null,
    wrote: [] as { path: string; body: Record<string, unknown> }[],
  };
  const json = (body: unknown, code = 0): CliAnswer => ({ code, stdout: JSON.stringify(body), stderr: "" });
  const me = () => ({ username: site.login, webUrl: `https://${HOST}/${site.login}` });

  const run: RunGlab = async (args, { input }) => {
    await Promise.resolve();
    if (args[0] === "config") return { code: 0, stdout: `${HOST}\n`, stderr: "" };
    if (site.limited) return { code: 1, stdout: "", stderr: "HTTP 429 Too Many Requests" };
    if (args[0] === "auth")
      return json({
        hosts: [site.login ? { host: HOST, state: "success", user: site.login, token_source: "keyring" } : { host: HOST, state: "error", error: "401 Unauthorized", token_source: "none" }],
      });
    const path = args.at(-1)!;
    if (args[1] !== "graphql") {
      const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
      if (method === "GET") return path in site.rest ? json(site.rest[path]) : { code: 1, stdout: "", stderr: "404 Not Found" };
      const body = JSON.parse(input ?? "{}") as Record<string, unknown>;
      site.wrote.push({ path, body });
      if (site.refuse) return json({ message: site.refuse }, 1);
      if (path.endsWith("/merge")) return json({ state: "merged", merge_user: { username: site.login } });
      return json(body.state_event ? { state: body.state_event === "close" ? "closed" : "opened" } : {});
    }
    const { query, variables = {} } = JSON.parse(input!) as { query: string; variables?: Record<string, unknown> };
    if (!site.login) return json({ data: { currentUser: null } });
    const lacks = site.older.filter((field) => new RegExp(`\\b${field.split(".")[1]}\\b`).test(query));
    if (lacks.length) return json({ errors: lacks.map((one) => one.split(".")).map(([type, field]) => ({ message: `Field '${field}' doesn't exist on type '${type}'` })) }, 1);
    if (query.startsWith("mutation")) {
      site.wrote.push({ path: "graphql", body: variables });
      const data = Object.fromEntries(
        [...query.matchAll(/(\w+): (\w+)\(input/g)].map(([, alias, name]) => {
          const names = (variables.names as string[] | undefined) ?? [];
          const reviewers = name === "mergeRequestSetReviewers" ? nodes(...(query.includes("APPEND") ? names : []).map((username) => ({ username }))) : undefined;
          return [alias, { errors: site.refuse ? [site.refuse] : [], mergeRequest: reviewers ? { reviewers } : { draft: variables.draft } }];
        }),
      );
      return json({ data });
    }
    const list = (Object.keys(LISTS) as List[]).find((name) => LISTS[name].test(query));
    if (list) {
      const answer = structuredClone(site.lists[list] ?? EMPTY[list]) as Record<string, { nodes: unknown[] }>;
      if (site.broken !== list) return json({ data: { currentUser: me(), list: answer } });
      answer.mine.nodes[0] = null;
      return json({ data: { currentUser: me(), list: answer }, errors: [{ message: "Something went wrong.", path: ["list", "mine", "nodes", 0] }] });
    }
    // Lookups, each by an alias and what it asks.
    const data: Record<string, unknown> = { currentUser: me() };
    for (const [, alias, asked] of query.matchAll(/^(a\d+): (.*)$/gm)) data[alias] = Object.entries(site.lookup).find(([part]) => asked.includes(part))?.[1] ?? null;
    return json({ data });
  };
  return { site, run };
}
