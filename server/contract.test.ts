import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../shared/attention";
import { bob, builders, REPO as SHOP } from "./fixture";
import { gitHubOnGh } from "./github/source";
import { runGlab } from "./gitlab/glab";
import { gitLabHost } from "./gitlab/source";
import { jiraSite } from "./jira/source";
import { runTwg } from "./jira/twg";
import type { Port } from "./port";
import { feedLine, waitHint } from "../shared/hosts";
import { isClear } from "../shared/still";
import { at, harness, MINUTE, notes, now, settle, START } from "./test-harness";

// What every source keeps to, GitHub's and GitLab's alike, and one with only changes or only issues in its part, from what their CLIs answer to what the view then shows.

type Answer = { code: number; stdout: string; stderr?: string };
// What gh and glab answer; one that never does answers null, and one that's held answers later. `sent` has every command that ran.
let cli: (args: string[], input: string) => Answer | Promise<Answer> | null = () => null;
const sent: string[][] = [];
// What was asked of a site since `from`; glab reading its own config asks nothing of GitLab.
const askedSince = (from: number) => sent.slice(from).filter(([command]) => command !== "config");
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (_command: string, args: string[]) => {
    sent.push(args);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => {},
      stdin: Object.assign(new EventEmitter(), { end: (input: string) => ask(input) }),
    });
    const ask = (input: string) => {
      const answer = cli(args, input);
      if (answer instanceof Promise) void answer.then(say);
      else if (answer) say(answer);
    };
    const say = (answer: Answer) => {
      // In pieces, which may end halfway through a character.
      for (const byte of Buffer.from(answer.stdout)) child.stdout.emit("data", Buffer.of(byte));
      if (answer.stderr) child.stderr.emit("data", Buffer.from(answer.stderr));
      child.emit("close", answer.code);
    };
    return child;
  },
}));

const DAY = 24 * 60 * MINUTE;
const nodes = <T>(...found: T[]) => ({ nodes: found });

// What a site has: open changes of mine, whose CI fails, with who took which; others' asking for my review; issues assigned
// to me; mine that others merged or closed; and what I merged, in History.
const CHANGES = ["mine", "reviews", "merged"] as const;
const ISSUES = ["assigned"] as const;
type List = (typeof CHANGES | typeof ISSUES)[number];
const has = () => ({
  mine: [1, 2],
  reviews: [11, 12],
  assigned: [21, 22],
  merged: [31, 32],
  taken: {} as Record<number, string>,
  // Missing where the site doesn't say who, GitHub with an error, and null for an account that's gone.
  ended: [] as { number: number; merged: boolean; by?: string | null }[],
  // Whose answer it is, by what's asked: a list by its name, or "lookup".
  me: (_asked: string): string => "me",
  // What an error leaves out of a list: its first item, or of one of mine its checks; `hidden` from me, or failing.
  left: null as { list: List; what: "item" | "checks"; hidden?: boolean } | null,
  // The lookups that fail, each saying it's that one; or without saying which.
  broken: [] as number[],
  pathless: false,
  hangs: false,
  // Too many requests, said as the site says it, to anything asked.
  limited: false,
});
type Facts = ReturnType<typeof has>;
// Someone else's lists.
const THEIRS = { ...has(), mine: [51], reviews: [61], assigned: [71], merged: [81] };

interface Site extends Facts {
  key(number: number, kind?: "pr" | "issue"): string;
  // Its sources on the port's clock.
  port(now: () => number): Pick<Port, "sources" | "adapters">;
}

// `item` as a site answers it for `list`, or what an error leaves of it, with the error.
function listOf<T>(site: Facts, list: List, numbers: number[], item: (number: number) => T, unchecked: (found: T) => T, checks: unknown[], error: (hidden: boolean, path: unknown[]) => object) {
  const { left } = site;
  const found: (T | null)[] = numbers.map(item);
  if (left?.list !== list) return { found, errors: [] };
  found[0] = left.what === "checks" ? unchecked(found[0]!) : null;
  return { found, errors: [error(!!left.hidden, ["nodes", 0, ...(left.what === "checks" ? checks : [])])] };
}

const answered = (body: object): Answer => ({ code: "errors" in body ? 1 : 0, stdout: JSON.stringify(body) });

function gitHubSite(): Site {
  const site: Site = { ...has(), key: (number) => `${SHOP}#${number}`, port: (clock) => ({ sources: [gitHubOnGh(clock)] }) };
  const { pr, pickable } = builders(new Date(START));
  const repository = { nameWithOwner: SHOP };
  const node = (number: number) => ({ id: `PR_${number}`, number, title: `Change ${number}`, url: `https://github.com/${SHOP}/pull/${number}`, repository });
  const error = (hidden: boolean, path: unknown[]) =>
    hidden ? { type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement.", path } : { message: "Something went wrong while executing your query.", path };
  const users = (...logins: string[]) => nodes(...logins.map((login) => ({ login })));
  cli = (args, input) => {
    if (site.hangs) return null;
    // As GitHub says it of a query, and gh then.
    if (site.limited) return { ...answered({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }] }), stderr: "gh: API rate limit exceeded for user ID 1.\n" };
    if (!args.includes("graphql")) return { code: 1, stdout: "" };
    const { query, variables = {} } = JSON.parse(input) as { query: string; variables?: Record<string, string> };
    if (query.includes("ProjectsProbe")) return answered({ errors: [{ message: "Your token has not been granted the required scopes: read:project" }] });
    const [asked = "lookup"] = Object.keys(variables);
    const login = site.me(asked);
    const facts = login === "me" ? site : { ...THEIRS, me: site.me };
    const data: Record<string, unknown> = query.includes("viewer {") ? { viewer: { login, id: `U_${login}` } } : {};
    const errors: object[] = [];
    const checks = ["commits", "nodes", 0, "commit", "statusCheckRollup"];
    const lists: Record<string, () => { found: unknown[]; errors: object[] }> = {
      mine: () =>
        listOf(
          facts,
          "mine",
          facts.mine,
          (n) => pr(n, { title: `Café ${n}`, assignees: users(...(facts.taken[n] ? [facts.taken[n]] : [])) }, "FAILURE"),
          (found) => ({ ...found, commits: nodes({ commit: { committedDate: at(-DAY), statusCheckRollup: null } }) }),
          checks,
          error,
        ),
      reviews: () =>
        listOf(
          facts,
          "reviews",
          facts.reviews,
          (n) => pr(n, { author: bob, reviewRequests: nodes({ requestedReviewer: { login } }) }),
          (found) => found,
          [],
          error,
        ),
      assigned: () =>
        listOf(
          facts,
          "assigned",
          facts.assigned,
          (n) => ({ ...pickable(n, {}), id: `I_${n}` }),
          (found) => found,
          [],
          error,
        ),
      merged: () =>
        listOf(
          facts,
          "merged",
          facts.merged,
          (n) => ({ ...node(n), body: "", mergedAt: at(-DAY), mergedBy: { login }, closingIssuesReferences: nodes() }),
          (found) => found,
          [],
          error,
        ),
      ended: () => {
        const who = (by: string | null) => by && { login: by };
        const found = facts.ended.map(({ number, merged, by }) => ({
          ...node(number),
          merged,
          mergedAt: merged ? at(-MINUTE) : null,
          closedAt: at(-MINUTE),
          mergedBy: (merged && by && who(by)) || null,
          assignees: nodes(),
          timelineItems: nodes({ actor: who(by ?? null) }),
        }));
        const unsaid = facts.ended.flatMap(({ merged, by }, at) => (by === undefined ? [error(false, ["nodes", at, ...(merged ? ["mergedBy"] : ["timelineItems", "nodes", 0, "actor"])])] : []));
        return { found, errors: unsaid };
      },
    };
    for (const name of Object.keys(variables)) {
      const list = lists[name]?.() ?? { found: [], errors: [] };
      data[name] = nodes(...list.found);
      errors.push(...list.errors.map((of) => ({ ...of, path: [name, ...(of as { path: unknown[] }).path] })));
    }
    for (const [, alias, id] of query.matchAll(/(a\d+): node\(id: "PR_(\d+)"\)/g)) {
      const by = facts.taken[Number(id)];
      const broken = site.broken.includes(Number(id));
      data[alias] =
        broken || !by
          ? null
          : {
              __typename: "PullRequest",
              ...node(Number(id)),
              state: "OPEN",
              assignees: users(by),
              timelineItems: nodes({ __typename: "AssignedEvent", createdAt: at(-MINUTE), actor: { login: by }, assignee: { login: by } }),
            };
      if (broken) errors.push(site.pathless ? { message: "Timeout" } : { message: "Timeout", path: [alias] });
    }
    return answered({ data, ...(errors.length ? { errors } : {}) });
  };
  return site;
}

function gitLabSite(): Site {
  const [host, path] = ["gitlab.com", "group/app"];
  const site: Site = { ...has(), key: (number, kind = "pr") => `${host}/${path}${kind === "pr" ? "!" : "#"}${number}`, port: (clock) => ({ sources: [], adapters: [gitLabHost(runGlab, clock)] }) };
  const who = (username: string) => ({ username, avatarUrl: null, bot: false });
  const project = { fullPath: path, repository: { rootRef: "main" } };
  const brief = (iid: number, kind = "MergeRequest") => ({ id: `gid://gitlab/${kind}/${iid}`, iid: String(iid), title: `Café ${iid}`, webUrl: `https://${host}/${path}/-/${iid}`, project });
  const error = (hidden: boolean, at: unknown[]) => ({
    message: hidden ? "The resource that you are attempting to access does not exist or you don't have permission to perform this action" : "Request timed out",
    path: at,
  });
  cli = (args, input) => {
    if (site.hangs) return null;
    if (args[0] === "config") return { code: 0, stdout: `${host}\n` };
    if (site.limited) return { code: 1, stdout: "", stderr: "glab: HTTP 429 Too Many Requests\n" };
    if (args[0] === "auth") return answered({ hosts: [{ host, state: "success", user: "me" }] });
    const closed = site.ended.find(({ number }) => args.at(-1)!.endsWith(`merge_requests/${number}`));
    // An account that's gone has given its work to the Ghost User.
    if (!input) return closed ? answered({ closed_by: closed.by === undefined ? null : { username: closed.by ?? "ghost" } }) : { code: 1, stdout: "" };
    const { query, variables = {} } = JSON.parse(input) as { query: string; variables?: { logins?: string[] } };
    const asked = query.includes("a0: ")
      ? "lookup"
      : query.includes("mine:")
        ? "mine"
        : query.includes("mrs: authored")
          ? "merged"
          : query.includes("reviews:")
            ? "reviews"
            : query.includes("assigneeUsernames") && query.includes("opened")
              ? "assigned"
              : query.includes("state: closed, updatedAfter")
                ? "ended"
                : query.includes("todos(")
                  ? "todos"
                  : "other";
    const login = site.me(asked);
    const facts = login === "me" ? site : { ...THEIRS, me: site.me };
    const data: Record<string, unknown> = { currentUser: { username: login, webUrl: `https://${host}/${login}` } };
    const errors: object[] = [];
    const mr = (iid: number, fields: object = {}) => ({
      ...brief(iid),
      state: "opened",
      draft: false,
      createdAt: at(-2 * DAY),
      updatedAt: at(-DAY),
      description: "",
      descriptionHtml: "",
      author: who(login),
      notes: nodes(),
      reviewers: nodes(),
      sourceBranch: `b${iid}`,
      targetBranch: "main",
      diffHeadSha: `sha${iid}`,
      sourceProjectId: 1,
      targetProjectId: 1,
      assignees: nodes(...(facts.taken[iid] ? [who(facts.taken[iid])] : [])),
      commits: nodes(),
      headPipeline: { status: "FAILED" } as object | null,
      conflicts: false,
      detailedMergeStatus: "CI_MUST_PASS",
      divergedFromTargetBranch: false,
      shouldBeRebased: false,
      rebaseInProgress: false,
      mergeError: null,
      autoMergeEnabled: false,
      approved: true,
      approvedBy: nodes(),
      userPermissions: { canMerge: true },
      ...fields,
    });
    const lists: Record<string, () => { found: unknown[]; errors: object[] }> = {
      mine: () => listOf(facts, "mine", facts.mine, mr, (found) => ({ ...found, headPipeline: null }), ["headPipeline"], error),
      reviews: () =>
        listOf(
          facts,
          "reviews",
          facts.reviews,
          (n) => mr(n, { author: who("bob"), reviewers: nodes({ ...who(login), mergeRequestInteraction: { reviewState: "UNREVIEWED" } }) }),
          (found) => found,
          [],
          error,
        ),
      assigned: () =>
        listOf(
          facts,
          "assigned",
          variables.logins?.[0] === login ? facts.assigned : [],
          (n) => ({ ...brief(n, "Issue"), createdAt: at(-DAY), reference: `${path}#${n}`, labels: nodes() }),
          (found) => found,
          [],
          error,
        ),
      merged: () =>
        listOf(
          facts,
          "merged",
          facts.merged,
          (n) => ({ ...brief(n), mergedAt: at(-DAY), author: who(login), mergeUser: who(login), labels: nodes() }),
          (found) => found,
          [],
          error,
        ),
    };
    const list = lists[asked]?.() ?? { found: [], errors: [] };
    const within: Record<string, string[]> = { mine: ["mine"], reviews: ["reviews"], merged: ["mrs"] };
    errors.push(...list.errors.map((of) => ({ ...of, path: ["list", ...(within[asked] ?? []), ...(of as { path: unknown[] }).path] })));
    const ended = (merged: boolean) =>
      nodes(
        ...facts.ended
          .filter((of) => of.merged === merged)
          .map(({ number, by }) => ({
            ...brief(number),
            sourceBranch: "b",
            mergedAt: merged ? at(-MINUTE) : null,
            closedAt: at(-MINUTE),
            mergeUser: merged && by !== undefined ? who(by ?? "ghost") : null,
            assignees: nodes(),
          })),
      );
    if (asked === "mine" || asked === "reviews") data.list = { [asked]: nodes(...list.found) };
    else if (asked === "assigned") data.list = nodes(...list.found);
    else if (asked === "ended") data.list = { merged: ended(true), closed: ended(false) };
    else if (asked !== "lookup") data.list = query.includes("todos(") ? { todos: nodes() } : query.includes("mrs:") ? { mrs: nodes(...list.found) } : nodes();
    for (const [, alias] of query.matchAll(/(a\d+): project/g)) data[alias] = null;
    for (const [, alias, id] of query.matchAll(/(a\d+): mergeRequest\(id: "gid:\/\/gitlab\/MergeRequest\/(\d+)"\)/g)) {
      const by = facts.taken[Number(id)];
      const broken = site.broken.includes(Number(id));
      data[alias] =
        broken || !by
          ? null
          : {
              ...brief(Number(id)),
              state: "opened",
              assignees: nodes(who(by)),
              notes: nodes({ body: `assigned to @${by}`, createdAt: at(-MINUTE), author: who(by), systemNoteMetadata: { action: "assignee" } }),
            };
      if (broken) errors.push(site.pathless ? { message: "Timeout" } : { message: "Timeout", path: [alias] });
    }
    return answered({ data, ...(errors.length ? { errors } : {}) });
  };
  return site;
}

// Jira answers a whole list or none, and leaves out what's hidden without a word.
function jiraSiteMade(): Site {
  const host = "acme.atlassian.net";
  const site: Site = { ...has(), key: (number) => `${host}/OPS-${number}`, port: (clock) => ({ sources: [], adapters: [jiraSite(runTwg, clock)] }) };
  cli = (args) => {
    if (site.hangs) return null;
    if (site.limited) return answered({ ok: false, error: { message: "Too many requests", statusCode: 429 }, errors: [] });
    const ok = (data: object | unknown[]) => answered({ request: { site: host }, data });
    if (args[0] === "auth") return ok({ profiles: [{ id: "p", name: "work", site: host, userId: site.me("lookup") }], defaults: { prod: "p" }, activeEnvironment: "prod" });
    if (args.includes("space")) return ok({ projects: [{ key: "OPS" }], isLast: true });
    if (args.includes("priorities")) return ok([]);
    const jql = args[args.indexOf("--jql") + 1];
    if (!jql.startsWith("assignee = currentUser() AND statusCategory != Done")) return ok({ issues: [] });
    const { left } = site;
    if (left && !left.hidden) return answered({ ok: false, error: { message: "Something went wrong.", statusCode: 500 }, errors: [] });
    const numbers = left ? site.assigned.slice(1) : site.assigned;
    return ok({ issues: numbers.map((n) => ({ key: `OPS-${n}`, summary: `Issue ${n}`, created: at(-DAY), status: { name: "To Do", statusCategory: { key: "new" } } })) });
  };
  return site;
}

async function shown(site: Site, config: object = {}) {
  const h = harness(
    { refreshMinutes: 600, nextUp: { repos: [] }, ...config },
    undefined,
    site.port(() => h.clock()),
  );
  await h.start();
  const refresh = (feed: "live" | "history" = "live", after = MINUTE) => (h.jump(after), h.service.get(feed));
  return { ...h, refresh, view: await now(h.service) };
}
// The numbers a view lists, of each list.
const listed = (view: AttentionView): Record<List, number[]> => {
  const cards = view.doing.flatMap(({ items }) => items);
  const numbers = (of: { number: number }[]) => of.map(({ number }) => number).sort((a, b) => a - b);
  return {
    mine: numbers(cards.filter(({ section }) => section !== "review")),
    reviews: numbers(cards.filter(({ section }) => section === "review")),
    assigned: numbers(view.assigned),
    merged: numbers(view.history.filter(({ section }) => section === "done")),
  };
};
const cardOf = (view: AttentionView, key: string) => view.doing.flatMap(({ items }) => items).find((item) => item.key === key)!;
const chips = (view: AttentionView, key: string) =>
  view.doing
    .flatMap(({ items }) => items)
    .find((item) => item.key === key)
    ?.chips.map(({ text }) => text) ?? [];
const said = (view: AttentionView) =>
  notes(view)
    .map(({ change }) => [change!.kind, change!.number, change!.actor].filter(Boolean).join(" "))
    .sort();
const feedOf = (list: List) => (list === "merged" ? "history" : "live");

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

const SITES: [name: string, made: () => Site, lists: readonly List[]][] = [
  ["GitHub", gitHubSite, [...CHANGES, ...ISSUES]],
  ["GitLab", gitLabSite, [...CHANGES, ...ISSUES]],
  ["Jira", jiraSiteMade, [...ISSUES]],
];

describe.each(SITES)("%s", (name, made, lists) => {
  it("SRC-01: what's answered is what's shown", async () => {
    const site = made();
    const { view } = await shown(site);
    for (const list of lists) expect(listed(view)[list]).toEqual(site[list]);
    expect([view.feeds.live.error, view.feeds.history.error]).toEqual([null, null]);
  });

  it.each(lists)("FRESH-01: an error that leaves one out of %s fails the refresh, and the last list stays", async (list) => {
    const site = made();
    const h = await shown(site);
    const before = listed(h.view)[list];
    site.left = { list, what: "item" };
    const view = await h.refresh(feedOf(list));
    expect(view.feeds[feedOf(list)].error).not.toBeNull();
    expect(listed(view)[list]).toEqual(before);
  });

  it.each(lists)("FRESH-01: what's hidden from me of %s is left out, and the rest is shown", async (list) => {
    const site = made();
    site.left = { list, what: "item", hidden: true };
    const { view } = await shown(site);
    expect(listed(view)[list]).toEqual(site[list].slice(1));
    expect(feedLine(view.feeds[feedOf(list)])).toBeNull();
  });

  it("GH-01, FRESH-01: after too many requests nothing is asked for a minute, that's said, and the lists are refreshed right after", async () => {
    const site = made();
    const live = lists.find((list) => feedOf(list) === "live")!;
    const h = await shown(site);
    site.limited = true;
    const view = await h.refresh();
    // The header's ⚠ says whose and until when, in place of the line [GH-01].
    expect(view.feeds.live.sites).toEqual([{ name, until: new Date(h.clock() + MINUTE).toISOString() }]);
    expect(waitHint(view.feeds.live)).toMatch(new RegExp(`^${name} asked for no more requests until .*, so its cards may be behind\\.$`));
    expect(feedLine(view.feeds.live)).toBeNull();
    expect(view.feeds.live.error).toMatch(/takes no requests/);
    expect(listed(view)[live]).toEqual(site[live]);
    Object.assign(site, { limited: false, [live]: [3] });
    const before = sent.length;
    await h.refresh("live", 30_000);
    // Still signed in, as far as anyone can tell.
    expect((await h.service.hosts()).map(({ status }) => [status?.login, status?.error])).toEqual([["me", null]]);
    expect(askedSince(before)).toEqual([]);
    await h.advance(MINUTE);
    const after = await now(h.service);
    expect([listed(after)[live], after.feeds.live.error, waitHint(after.feeds.live)]).toEqual([[3], null, null]);
  });

  describe("a CLI that never answers", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => void vi.useRealTimers());

    it("FRESH-01: fails the refresh, the last list stays, and the next one is asked", async () => {
      const site = made();
      const live = lists.find((list) => feedOf(list) === "live")!;
      const h = await shown(site);
      site.hangs = true;
      const refreshed = vi.fn();
      void h.refresh().then(refreshed);
      for (let minute = 0; minute < 3; minute++) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        await settle();
      }
      expect(refreshed).toHaveBeenCalled();
      const view = await now(h.service);
      expect(view.feeds.live).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
      expect(listed(view)[live]).toEqual(site[live]);
      Object.assign(site, { hangs: false, [live]: [3] });
      expect(listed(await h.refresh())[live]).toEqual([3]);
    });
  });
});

describe.each(SITES.filter(([, , lists]) => CHANGES.every((list) => lists.includes(list))))("%s's changes", (name, made) => {
  it("PRS-01: what's answered of a change is what its card says", async () => {
    const site = made();
    const { view } = await shown(site);
    expect(chips(view, site.key(1))).toContain("CI failing");
    expect(view.doing.flatMap(({ items }) => items).find(({ key }) => key === site.key(1))!.title).toBe("Café 1");
  });

  it("FRESH-01, PRS-04: an error that leaves out a change's checks fails the refresh, and it's still failing", async () => {
    const site = made();
    const h = await shown(site);
    site.left = { list: "mine", what: "checks" };
    const view = await h.refresh();
    expect(view.feeds.live.error).not.toBeNull();
    expect(chips(view, site.key(1))).toContain("CI failing");
  });

  it("GH-01: after too many requests a tap asks nothing either, and says why", async () => {
    const site = made();
    const h = await shown(site);
    site.limited = true;
    await h.refresh();
    site.limited = false;
    const before = sent.length;
    const { target } = cardOf(h.view, site.key(1));
    await expect(h.service.source(target.repo, "close").close(target)).rejects.toThrow(/takes no requests/);
    expect(askedSince(before)).toEqual([]);
  });

  it("HIS-07: who merged or closed mine is said", async () => {
    const site = made();
    site.ended = [
      { number: 41, merged: true, by: "bob" },
      { number: 42, merged: false, by: "carol" },
      { number: 43, merged: true, by: "me" },
    ];
    expect(said((await shown(site)).view)).toEqual(["closed 42 carol", "merged 41 bob"]);
  });

  it("HIS-07: an account that's gone merged or closed mine: someone did, and not me", async () => {
    const site = made();
    site.ended = [
      { number: 41, merged: true, by: null },
      { number: 42, merged: false, by: null },
    ];
    expect(
      (await shown(site)).view.history
        .filter(({ change }) => change)
        .map(({ change }) => `${change!.kind} ${change!.number}`)
        .sort(),
    ).toEqual(["closed 42", "merged 41"]);
  });

  // GitHub answers that with an error, and for an account that's gone with nothing.
  it("HIS-07: who merged or closed mine isn't known: nobody's said to have", async () => {
    const site = made();
    const h = await shown(site);
    site.ended = [
      { number: 41, merged: true },
      { number: 42, merged: false },
    ];
    const view = await h.refresh();
    expect([said(view), view.feeds.live.error === null]).toEqual([[], name === "GitLab"]);
  });

  const PLACE = { gitlab: { nextUp: { projects: ["group/app"] } }, nextUp: { repos: [SHOP] } };
  it.each([
    ["", {}],
    [", Next up looking somewhere too", PLACE],
  ])("PRIV-01: signed in as someone else since, the lists are theirs and my notes gone, and what I dismissed stays so%s", async (_where, config) => {
    const site = made();
    site.ended = [{ number: 41, merged: true, by: "bob" }];
    const h = await shown(site, config);
    expect(said(h.view)).toEqual(["merged 41 bob"]);
    await h.service.dismiss(site.key(1));
    site.me = () => "other";
    await h.refresh();
    await settle();
    const view = await now(h.service);
    expect([listed(view), said(view), view.feeds.live.error]).toEqual([{ mine: [51], reviews: [61], assigned: [71], merged: [81] }, [], null]);
    site.me = () => "me";
    await h.refresh();
    expect(listed(await now(h.service)).mine).toEqual([2]);
  });

  it("PRIV-01: signed in as someone else halfway through a refresh, it fails, the last lists stay, and the next one works", async () => {
    const site = made();
    const h = await shown(site);
    const before = listed(h.view);
    site.me = (asked) => (asked === "mine" ? "me" : "other");
    const view = await h.refresh();
    expect(view.feeds.live.error).not.toBeNull();
    expect(listed(view)).toEqual(before);
    site.me = () => "other";
    expect([(await h.refresh()).feeds.live.error, listed(await now(h.service)).mine]).toEqual([null, [51]]);
  });

  it("HIS-07: signed in as someone else when a lookup is asked, its silence says nothing is gone", async () => {
    const site = made();
    const h = await shown(site);
    site.taken[1] = "bob";
    site.me = (asked) => (asked === "lookup" ? "other" : "me");
    const view = await h.refresh();
    expect([said(view), view.feeds.live.error === null]).toEqual([[], false]);
    site.me = () => "me";
    expect(said(await h.refresh())).toEqual(["took_over 1 bob"]);
  });

  it("HIS-07: of several lookups, the one that failed is left out and asked again", async () => {
    const site = made();
    const h = await shown(site);
    Object.assign(site, { taken: { 1: "bob", 2: "carol" }, broken: [1] });
    const view = await h.refresh();
    expect([said(view), view.feeds.live.error]).toEqual([["took_over 2 carol"], null]);
    // What isn't known of it is said, and not of the other.
    const problems = feedLine(view.feeds.live)?.problems.join();
    expect(problems).toContain(site.key(1));
    expect(problems).not.toContain(site.key(2));
    expect(isClear({ ...view, doing: [] })).toBe(false);
    site.broken = [];
    expect(said(await h.refresh())).toEqual(["took_over 1 bob", "took_over 2 carol"]);
  });

  it("HIS-07: an error that doesn't say which lookup failed leaves out all of them, to be asked again", async () => {
    const site = made();
    const h = await shown(site);
    Object.assign(site, { taken: { 1: "bob" }, broken: [1], pathless: true });
    expect(said(await h.refresh())).toEqual([]);
    site.broken = [];
    expect(said(await h.refresh())).toEqual(["took_over 1 bob"]);
  });
});

it.each(["mine", "reviews", "assigned", "ended", "todos", "lookup"])("PRIV-01: of GitLab's answers to a refresh, only %s is another account's: it fails, and the last lists stay", async (one) => {
  const site = gitLabSite();
  const h = await shown(site, { gitlab: { nextUp: { projects: ["group/app"] } } });
  const before = listed(h.view);
  site.me = (asked) => (asked === one ? "other" : "me");
  const view = await h.refresh();
  expect(view.feeds.live.error).not.toBeNull();
  expect(listed(view)).toEqual(before);
});

it("GH-01: GitHub's secondary limit, a 403, is waited out too, after a tap as after a refresh", async () => {
  const site = gitHubSite();
  const h = await shown(site);
  const { target } = cardOf(h.view, site.key(1));
  const answers = cli;
  cli = () => ({
    code: 1,
    stdout: JSON.stringify({ message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }),
    stderr: "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)\n",
  });
  await expect(h.service.source(target.repo, "close").close(target)).rejects.toThrow(/takes no requests/);
  cli = answers;
  const before = sent.length;
  const view = await h.refresh("live", 1000);
  expect(waitHint(view.feeds.live)).toMatch(/^GitHub asked for no more requests until /);
  expect(askedSince(before)).toEqual([]);
});

it("GH-01: a tap's next request waits too, when GitHub asked to wait while its first was under way", async () => {
  const site = gitHubSite();
  const h = await shown(site);
  const { target } = cardOf(h.view, site.key(1));
  const answers = cli;
  const asked: string[] = [];
  let release = () => {};
  cli = (args, input) => {
    asked.push(input);
    if (!input.includes("addComment")) return answers(args, input);
    return new Promise((resolve) => (release = () => resolve(answered({ data: { addComment: { clientMutationId: null } } }))));
  };
  const closing = h.service.source(target.repo, "close").close(target, "Stale");
  await settle();
  site.limited = true;
  await h.refresh();
  site.limited = false;
  release();
  await expect(closing).rejects.toThrow(/takes no requests/);
  expect([asked.some((input) => input.includes("addComment")), asked.some((input) => input.includes("closePullRequest"))]).toEqual([true, false]);
});

it("GH-01, SET-01: who gh said it's signed in as stays signed in while GitHub asks to wait", async () => {
  const site = gitHubSite();
  const answers = cli;
  // No list ever came, so only gh's status says who.
  cli = (args, input) => (args.includes("user") ? { code: 0, stdout: "me\n" } : args.includes("graphql") ? { code: 1, stdout: "", stderr: "gh: Bad gateway\n" } : answers(args, input));
  const h = await shown(site);
  const signedIn = async () => (await h.service.hosts()).map(({ status }) => [status?.login, status?.error]);
  expect(await signedIn()).toEqual([["me", null]]);
  cli = answers;
  site.limited = true;
  expect((await h.refresh()).feeds.live.error).toMatch(/takes no requests/);
  expect(await signedIn()).toEqual([["me", null]]);
});
