import { EventEmitter } from "node:events";
import type { CliAnswer } from "../cli";
import { at, MINUTE } from "../test-harness";
import type { SearchName } from "./queries";
import type { EndedPullRequest, PullRequestNode } from "./types";

// A made-up gh, for tests: canned answers built from what a scenario says GitHub has. A search answers its nodes as given,
// so a test gives only what GitHub's search would find; a lookup by alias answers what's given for that subject; writes
// and commands are kept, and answered done, unless told to refuse or a PR's head isn't the one expected.

export const SHOP = "acme/shop";
const DAY = 24 * 60 * MINUTE;
export const SECONDARY = "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)\n";
export const SCOPE = "Your token has not been granted the required scopes to execute this query. The 'id' field requires one of the following scopes: ['read:project'].";
const nodes = <T>(...of: T[]) => ({ nodes: of });
// What a search has to ask to find what's given for it, as GitHub would; one that asks otherwise finds nothing.
const ASKS: Partial<Record<SearchName, string[]>> = { mine: ["is:open", "author:@me"], reviews: ["is:open", "user-review-requested:@me"], unclaimed: ["is:open", "no:assignee"] };

// A PR of mine in acme/shop, opened two days ago, passing and mergeable, nobody asked, unless `fields` says otherwise.
export const pr = (number: number, fields: Partial<PullRequestNode> = {}): PullRequestNode => ({
  id: `PR_${number}`,
  number,
  title: `PR ${number}`,
  url: `https://github.com/${SHOP}/pull/${number}`,
  body: "",
  isDraft: false,
  createdAt: at(-2 * DAY),
  updatedAt: at(-DAY),
  author: { __typename: "User", login: "me" },
  repository: { nameWithOwner: SHOP, defaultBranchRef: { name: "main" }, squashMergeAllowed: true },
  baseRefName: "main",
  headRefName: `branch-${number}`,
  headRefOid: `oid${number}`,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  assignees: nodes(),
  closingIssuesReferences: nodes(),
  commits: nodes({ commit: { committedDate: at(-DAY), statusCheckRollup: { state: "SUCCESS" } } }),
  reviewRequests: nodes(),
  latestReviews: nodes(),
  reviewThreads: nodes(),
  comments: nodes(),
  ...fields,
});

// A PR of mine that `by` merged, or closed, a minute ago.
export const ended = (number: number, by: string | null, merged = true): EndedPullRequest => ({
  id: `PR_${number}`,
  number,
  title: `PR ${number}`,
  url: `https://github.com/${SHOP}/pull/${number}`,
  headRefName: `branch-${number}`,
  merged,
  mergedAt: merged ? at(-MINUTE) : null,
  closedAt: at(-MINUTE),
  repository: { nameWithOwner: SHOP },
  mergedBy: merged && by ? { login: by } : null,
  assignees: nodes(),
  timelineItems: nodes(...(merged ? [] : [{ createdAt: at(-MINUTE), actor: by ? { login: by } : null }])),
});

export function gitHub() {
  const site = {
    // Who gh is signed in as; null when it isn't.
    login: "me" as string | null,
    // What each search finds.
    search: {} as Partial<Record<SearchName, unknown[]>>,
    // What a lookup by alias answers, as "<alias letter>:<owner/name#number | owner/name#head branch, for a compare | node id>", null for anything else; and what a
    // query with a word in it answers besides, by that word.
    lookup: {} as Record<string, unknown>,
    // gh commands' answers, by how they start; done with nothing printed for the rest.
    commands: {} as Record<string, string | object>,
    pendingMerge: null as string | null,
    // The next searches' answer leaves out the first of this one, with an error saying so.
    broken: null as SearchName | null,
    // Whether projects may be read [NXT-12].
    projects: false,
    // Every request is answered that there were too many, as GitHub says it.
    limited: null as string | null,
    // Writes answered with an error beside an empty payload, as GitHub refuses one.
    refuse: null as string | null,
    // Held, a write answers only once released.
    held: null as Promise<void> | null,
    asked: 0,
    wrote: [] as { name: string; variables: Record<string, unknown> }[],
    ran: [] as string[],
  };
  const json = (body: object, code = 0): CliAnswer => ({ code, stdout: JSON.stringify(body), stderr: "" });

  async function answering(args: string[], input: string): Promise<CliAnswer> {
    site.asked++;
    if (site.limited) return { code: 1, stdout: "", stderr: site.limited };
    if (args[1] !== "graphql") {
      site.ran.push(args.join(" "));
      if (args.join(" ") === "api user --jq .login") return site.login ? { code: 0, stdout: `${site.login}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "gh auth login" };
      if (site.pendingMerge && args.includes("PUT") && args.some((arg) => arg.endsWith("/merge-async")))
        return { ...json({ status: "pending", details: { uuid: site.pendingMerge } }, 1), stderr: "gh: Merge already pending (HTTP 409)" };
      const said = Object.entries(site.commands).find(([start]) => args.join(" ").startsWith(start))?.[1] ?? "";
      return { code: 0, stdout: typeof said === "string" ? said : JSON.stringify(said), stderr: "" };
    }
    const { query, variables = {} } = JSON.parse(input) as { query: string; variables?: Record<string, unknown> };
    const viewer = { login: site.login, id: "U_me" };
    if (!site.login) return { code: 1, stdout: "", stderr: "gh auth login" };
    const write = /^\s*mutation[^{]*\{\s*(\w+)/.exec(query);
    if (write) {
      site.wrote.push({ name: write[1], variables });
      await site.held;
      // A PR's head is what its search says now: a write expecting another, or none, is refused (PRS-04).
      const head = Object.values(site.search)
        .flat()
        .find((node) => (node as PullRequestNode | null)?.id === variables.id) as PullRequestNode | undefined;
      const refuse = site.refuse ?? (head && "oid" in variables && variables.oid !== head.headRefOid ? "Head branch was modified. Review and try the merge again." : null);
      return refuse ? json({ data: { [write[1]]: null }, errors: [{ message: refuse }] }, 1) : json({ data: { [write[1]]: { clientMutationId: null } } });
    }
    if (query.includes("ProjectsProbe"))
      return site.projects ? json({ data: { viewer: { projectsV2: nodes() } } }) : json({ data: null, errors: [{ type: "INSUFFICIENT_SCOPES", message: SCOPE }] }, 1);
    const searched = Object.keys(variables).filter((name) => typeof variables[name] === "string" && /\bis:/.test(variables[name])) as SearchName[];
    if (searched.length) {
      const data: Record<string, unknown> = { viewer };
      // Boards come only where they're asked for.
      for (const name of searched)
        data[name] = nodes(
          ...((ASKS[name] ?? []).every((one) => (variables[name] as string).split(" ").includes(one)) ? (site.search[name] ?? []) : []).map((node) =>
            query.includes("projectItems") ? node : { ...(node as object), projectItems: undefined },
          ),
        );
      const broken = site.broken && searched.includes(site.broken) ? site.broken : null;
      if (!broken) return json({ data });
      (data[broken] as { nodes: unknown[] }).nodes[0] = null;
      return json({ data, errors: [{ message: "Something went wrong.", path: [broken, "nodes", 0] }] });
    }
    // Lookups, each by an alias and its subject: a repository's issue or PR, or a node by id.
    const data: Record<string, unknown> = { viewer };
    for (const [, alias, owner, name, id] of query.matchAll(/^\s*(\w+): (?:repository\(owner: "([^"]+)", name: "([^"]+)"\)|node\(id: "([^"]+)"\))/gm)) {
      const rest = query.slice(query.indexOf(`${alias}:`));
      const number = owner && (new RegExp(`^\\s*${alias}: [^\\n]*\\n?\\s*(?:\\w+)\\((?:number|pullRequestNumber): (\\d+)`, "m").exec(rest) ?? /compare\(headRef: "([^"]+)"\)/.exec(rest))?.[1];
      data[alias] = site.lookup[`${alias.replace(/\d+$/, "")}:${id ?? `${owner}/${name}#${number}`}`] ?? null;
    }
    for (const [key, value] of Object.entries(site.lookup)) if (!key.includes(":") && query.includes(key)) Object.assign(data, value);
    return json({ data });
  }

  // gh as a child process answering `args`, given its input, in pieces.
  function spawn(args: string[]) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
      stdin: Object.assign(new EventEmitter(), {
        end: (input: string) =>
          void answering(args, input).then(({ code, stdout, stderr }) => {
            child.stdout.emit("data", Buffer.from(stdout));
            if (stderr) child.stderr.emit("data", Buffer.from(stderr));
            child.emit("close", code);
          }),
      }),
    });
    return child;
  }
  return { site, spawn };
}
