import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Target } from "../shared/attention";
import { bitbucket, made, user } from "./bitbucket/fake";
import { bitbucketCloud } from "./bitbucket/source";
import { ended, gitHub, pr, SHOP } from "./github/fake";
import { gitHubOnGh } from "./github/source";
import { ended as endedMr, gitLab, mr } from "./gitlab/fake";
import { gitLabHost } from "./gitlab/source";
import { item, jira, ME, mine, user as jiraUser } from "./jira/fake";
import { jiraSite } from "./jira/source";
import type { Adapter, Source } from "./source";
import { at, harness, MINUTE, notes, now } from "./test-harness";

// What every system keeps to, from what its CLI answers to what the view shows: its lists, an answer leaving something out,
// too many requests, another account, who ended my work, and a tap it refuses.

// What the next answers do besides: too many requests; leave one of my list out; refuse my tap. And how many were asked.
const state = { limited: false, broken: false, refused: false, asked: 0 };
let gh = gitHub();
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (_command: string, args: string[]) => {
    state.asked++;
    // GitHub refuses a change with an error beside an empty payload (d51b52a).
    const said = { limited: state.limited ? "API rate limit exceeded for user ID 1." : null, broken: state.broken ? "mine" : null, refuse: state.refused ? "Head branch was modified." : null };
    return (Object.assign(gh.site, said), gh.spawn(args));
  },
}));
beforeEach(() => void (Object.assign(state, { limited: false, broken: false, refused: false }), vi.spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => void vi.restoreAllMocks());

// What a system has: whose it is, my open work, and how work of mine ended, like "merged 41 bob".
type Facts = { login?: string; open?: number[]; ended?: string[] };
const ends = (ended: string[]) => ended.map((one) => one.split(" ")).map(([how, n, by]) => [Number(n), by, how === "merged"] as const);
interface System {
  key(number: number): string;
  adapter(now: () => number): Adapter;
  serve(facts: Facts): void;
  // The tap asked for on a card of mine: Merge where it has changes.
  tap(source: Source, target: Target): Promise<void>;
}

function onGitHub(): System {
  gh = gitHub();
  const { site } = gh;
  return {
    key: (n) => `${SHOP}#${n}`,
    adapter: (clock) => gitHubOnGh(clock),
    serve({ login = "me", open = [1, 2], ended: done = [] }) {
      site.login = login;
      site.search = { mine: open.map((n) => pr(n, { author: { login } })), ended: ends(done).map(([n, by, merged]) => ended(n, by, merged)) };
      for (const n of open) site.lookup[`m:${SHOP}#${n}`] = { pullRequest: { mergeStateStatus: "CLEAN" } };
    },
    tap: (source, target) => source.merge!(target),
  };
}

function onBitbucket(): System {
  const { site, run } = bitbucket();
  const person = (login: string) => ({ ...user(login), account_id: login, display_name: login });
  site.repositories = ["acme/shop"];
  return {
    key: (n) => `bitbucket.org/acme/shop#${n}`,
    adapter: (clock) =>
      bitbucketCloud(async (args, options) => {
        state.asked++;
        site.moves = state.refused;
        const failed = state.limited ? "429 Too Many Requests" : state.broken && args[1].startsWith("/workspaces/") ? "500 Something went wrong" : null;
        return failed ? { code: 1, stdout: "", stderr: `Error: ${failed}\n` } : run(args, options);
      }, clock),
    serve({ login = "me", open = [1, 2], ended: done = [] }) {
      site.signedIn = person(login);
      const closed = ends(done).map(([n, by, merged]) =>
        made("acme/shop", n, person(login), { state: merged ? "MERGED" : "DECLINED", closed_by: person(by), closed_on: at(-MINUTE), updated_on: at(-MINUTE) }),
      );
      site.prs = [...open.map((n) => made("acme/shop", n, person(login))), ...closed];
    },
    tap: (source, target) => source.merge!(target),
  };
}

function onGitLab(): System {
  const { site, run } = gitLab();
  return {
    key: (n) => `gitlab.com/group/app!${n}`,
    adapter: (clock) =>
      gitLabHost(async (args, options) => {
        // glab reading its own config asks nothing of GitLab.
        if (args[0] !== "config") state.asked++;
        Object.assign(site, { limited: state.limited, broken: state.broken ? "mine" : null, refuse: state.refused ? "405 Method Not Allowed" : null });
        return run(args, options);
      }, clock),
    serve({ login = "me", open = [1, 2], ended: done = [] }) {
      site.login = login;
      const closed = ends(done).filter(([, , merged]) => !merged);
      site.lists = {
        mine: { mine: { nodes: open.map((n) => mr(n, { author: { username: login } })) } },
        ended: {
          merged: {
            nodes: ends(done)
              .filter(([, , merged]) => merged)
              .map(([n, by]) => endedMr(n, by)),
          },
          closed: { nodes: closed.map(([n, by]) => endedMr(n, by, false)) },
        },
      };
      for (const [n, by] of closed) site.rest[`projects/group%2Fapp/merge_requests/${n}`] = { closed_by: { username: by } };
      for (const n of open) site.rest[`projects/group%2Fapp/merge_requests/${n}`] = { state: "opened", detailed_merge_status: "need_rebase" };
    },
    tap: (source, target) => source.merge!(target),
  };
}

function onJira(): System {
  const { site, run } = jira([]);
  const error = { message: "Something went wrong.", statusCode: 500 };
  return {
    key: (n) => `acme.atlassian.net/OPS-${n}`,
    adapter: (clock) =>
      jiraSite(async (args, options) => {
        state.asked++;
        site.failing = state.broken ? { when: "assignee = currentUser() AND statusCategory != Done", error } : state.refused ? { when: "workitem update", error } : null;
        return state.limited ? { code: 1, stdout: JSON.stringify({ ok: false, error: { message: "Too many requests", statusCode: 429 } }), stderr: "" } : run(args, options);
      }, clock),
    serve({ login = "me", open = [1, 2] }) {
      const id = login === "me" ? ME : `557058:${login}`;
      site.profiles = [{ ...site.profiles[0], userId: id }];
      site.items = open.map((n) => (login === "me" ? mine(`OPS-${n}`) : item(`OPS-${n}`, { assignee: jiraUser(id, login) })));
    },
    tap: (source, target) => source.unclaim!(target),
  };
}

// The numbers of my work shown: Doing's and Waiting's cards, and Next up's.
const listed = (view: AttentionView) =>
  [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items), ...view.assigned].map(({ number }) => number).sort((a, b) => a - b);

describe.each([
  ["GitHub", onGitHub],
  ["GitLab", onGitLab],
  ["Bitbucket", onBitbucket],
  ["Jira", onJira],
] as const)("%s", (name, made) => {
  async function shown(facts: Facts = {}) {
    const system = made();
    system.serve(facts);
    const h = harness({ refreshMinutes: 600 }, { gitHub: false, adapters: (clock) => [system.adapter(clock)] });
    await h.start();
    const refresh = async (ms = MINUTE) => (h.jump(ms), h.service.get("live"));
    return { ...h, system, refresh, view: await now(h.service) };
  }

  it("SRC-01: what's answered is what's shown", async () => {
    const { view } = await shown();
    expect([listed(view), view.feeds.live.error, view.feeds.history.error]).toEqual([[1, 2], null, null]);
  });

  it("FRESH-01: an answer that leaves some of my work out fails the refresh, and the last list stays", async () => {
    const h = await shown();
    state.broken = true;
    const view = await h.refresh();
    expect([listed(view), view.feeds.live.error === null]).toEqual([[1, 2], false]);
  });

  it("GH-01, FRESH-01: after too many requests nothing is asked until the wait is over, that's said, and the lists come right after", async () => {
    const h = await shown();
    state.limited = true;
    expect((await h.refresh()).feeds.live.error).toMatch(/takes no requests/);
    state.limited = false;
    h.system.serve({ open: [3] });
    const before = state.asked;
    expect([listed(await h.refresh(30_000)), state.asked]).toEqual([[1, 2], before]);
    await h.advance(MINUTE);
    expect(listed(await now(h.service))).toEqual([3]);
  });

  it("PRIV-01: signed in as someone else since, the lists are theirs, never mixed with mine", async () => {
    const h = await shown();
    h.system.serve({ login: "other", open: [51] });
    await h.refresh();
    expect(listed(await h.refresh())).toEqual([51]);
  });

  it("HIS-07: who merged or closed mine, when it wasn't me, is said", async ({ skip }) => {
    if (name === "Jira") skip();
    const { view } = await shown({ ended: ["merged 41 bob", "closed 42 carol", "merged 43 me"] });
    const said = notes(view).map(({ change }) => `${change!.kind} ${change!.number} ${change!.actor}`);
    expect(said.sort()).toEqual(["closed 42 carol", "merged 41 bob"]);
  });

  it("SAFE-01: a tap the system refuses fails, saying why, and the card stays as it was", async () => {
    const h = await shown();
    state.refused = true;
    const { key, repo, number, title, url, ...card } = [...h.view.doing.flatMap(({ items }) => items), ...h.view.assigned].find((one) => one.key === h.system.key(1))!;
    const target: Target = "target" in card ? card.target : { kind: "issue", key, repo, number, title, url };
    await expect(h.service.act(key, () => h.system.tap(h.service.source(repo), target), null, target)).rejects.toThrow(/./);
    expect(listed(await now(h.service))).toEqual([1, 2]);
  });
});
