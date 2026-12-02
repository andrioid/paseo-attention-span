import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { gitHub } from "./fetch";
import { bob, builders, REPO } from "../fixture";
import { graphql, graphqlResult } from "./gh";
import { historyClear, isClear } from "../../shared/still";
import { at, harness, MINUTE, never, notes, now, settle, START } from "../test-harness";

// What GitHub leaves out of an answer, from what gh prints to what the view then shows.

type Failure = { message: string; type?: string; path?: (string | number)[] };
// `asked` is the search, or the request's name where it has none.
type Ask = { asked: string; query: string };
// What GitHub answers besides `data`'s usual; null when gh never does.
type Answer = { data?: Record<string, unknown> | null; errors?: Failure[] } | null;
// The gh's still there.
const running = new Set<object>();
let answer: (ask: Ask, data: Record<string, unknown>) => Answer = () => ({});

vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => void running.delete(child),
      stdin: { on: () => {}, end: (input: string) => reply(input) },
    });
    const reply = (input: string) => {
      const { query, variables } = JSON.parse(input) as { query: string; variables: object };
      const asked = Object.keys(variables)[0] ?? query.match(/query (\w+)/)?.[1] ?? "login";
      const found = answer({ asked, query }, usual(query, Object.keys(variables)));
      if (!found) return;
      running.delete(child);
      const body = { data: found.data === null ? null : { ...usual(query, Object.keys(variables)), ...found.data }, errors: found.errors };
      child.stdout.emit("data", Buffer.from(JSON.stringify(body)));
      child.emit("close", found.errors ? 1 : 0);
    };
    running.add(child);
    return child;
  },
}));

const { pr, pickable } = builders(new Date(START));
const nodes = <T>(...found: T[]) => ({ nodes: found });
const merged = { number: 31, title: "Done", url: "u", body: "", mergedAt: at(-60 * MINUTE), mergedBy: { login: "me" }, repository: { nameWithOwner: REPO }, closingIssuesReferences: nodes() };
const LISTS: Record<string, unknown[]> = {
  mine: [pr(1, { reviewDecision: "APPROVED" }, "FAILURE"), pr(2)],
  reviews: [pr(11, { author: bob }), pr(12, { author: bob })],
  assigned: [
    { ...pickable(21, {}), id: "I_21" },
    { ...pickable(22, {}), id: "I_22" },
  ],
  merged: [merged, { ...merged, number: 32 }],
};
function usual(query: string, names: string[]): Record<string, unknown> {
  if (query.includes("ProjectsProbe")) return { viewer: { projectsV2: null } };
  const states = [...query.matchAll(/\b(m\d+):/g)].map(([, alias]) => [alias, { pullRequest: { mergeStateStatus: "CLEAN" } }]);
  return {
    ...Object.fromEntries(states),
    ...(query.includes("viewer {") ? { viewer: { login: "me", id: "U_me" } } : {}),
    ...Object.fromEntries(names.map((name) => [name, nodes(...(LISTS[name] ?? []))])),
  };
}
const without = (list: string) => ({ [list]: nodes(null, ...LISTS[list].slice(1)) });
const first = (list: string) => [list, "nodes", 0];
const TIMEOUT = { message: "Something went wrong while executing your query." };
const HIDDEN = { type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement." };

// The service on gh, refreshed only as a test says.
async function onGh(config = {}) {
  const real = gitHub({ graphql, graphqlResult });
  const h = harness({ refreshMinutes: 600, ...config }, real.history);
  for (const name of ["login", "live", "hands", "reopenings", "issues", "probeProjects"] as const) h.github[name].mockImplementation(real[name] as never);
  await h.start();
  return { ...h, view: await now(h.service), refresh: (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed)) };
}
const cards = (view: AttentionView) => view.doing.flatMap(({ items }) => items);
const card = (view: AttentionView, number: number) => cards(view).find((item) => item.number === number)!;
// What's listed of each search's.
function listed(view: AttentionView, list: string): number[] {
  const all = list === "assigned" ? view.assigned : list === "merged" ? view.history : cards(view).filter(({ section }) => (section === "review") === (list === "reviews"));
  return all.map(({ number }) => number).sort((a, b) => a - b);
}
// It failed, and says so in words of its own.
function expectPlain(error: string | null, { message }: Failure) {
  expect(error).toBeTruthy();
  expect(error).not.toContain(message);
}
const feedOf = (list: string) => (list === "merged" ? "history" : "live");

beforeEach(() => {
  answer = () => ({});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => void vi.restoreAllMocks());

describe("a gh that never answers", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
  afterEach(() => void vi.useRealTimers());

  it.each([
    ["live", "mine"],
    ["live", "mentions"],
    ["live", "assigned"],
    ["live", "unclaimed"],
    ["live", "Details"],
    ["history", "merged"],
  ] as const)("FRESH-01: fails the %s refresh when asked for %s, the last list stays, and a later one works", async (feed, request) => {
    const list = feed === "live" ? "mine" : "merged";
    const h = await onGh({ repos: [REPO] });
    answer = ({ asked }) => (asked === request ? null : {});
    const refreshed = vi.fn();
    void h.refresh(feed).then(refreshed);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect(refreshed).toHaveBeenCalled();
    const view = await now(h.service);
    expect(view.feeds[feed]).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
    expect(listed(view, list)).toEqual(listed(h.view, list));
    expect(running.size).toBe(0);
    answer = () => ({});
    expect((await h.refresh(feed)).feeds[feed]).toMatchObject({ refreshing: false, error: null });
  });

  it("FRESH-01, NXT-04: fails one that has to ask who I am", async () => {
    answer = ({ asked }) => (asked === "login" ? null : {});
    const h = await onGh({ nextUp: { mine: true } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
  });

  it("FRESH-01, HIS-07, ATT-24: its lookups have a minute together, before and after the lists", async () => {
    const handed = pr(3, { assignees: nodes({ login: "bob" }) });
    const open = { i0: { issueOrPullRequest: { number: 900, title: "t", url: "u", state: "OPEN", repository: { nameWithOwner: REPO }, closedByPullRequestsReferences: nodes() } } };
    const closing = { merged: nodes({ ...merged, body: "Closes #900" }) };
    let stuck = false;
    answer = ({ asked }) =>
      stuck && ["MergeState", "Assignments", "Referenced"].includes(asked)
        ? null
        : asked === "Referenced"
          ? { data: open }
          : asked === "mine"
            ? { data: { mine: nodes(...LISTS.mine, ...(stuck ? [handed] : [])) } }
            : asked === "merged"
              ? { data: closing }
              : {};
    const h = await onGh();
    stuck = true;
    const refreshed = vi.fn();
    void h.refresh().then(refreshed);
    for (let at = 0; at < MINUTE; at += MINUTE / 4) {
      await vi.advanceTimersByTimeAsync(MINUTE / 4);
      await settle();
    }
    expect(refreshed).toHaveBeenCalled();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: null });
    // The next refresh's have a minute of their own.
    stuck = false;
    expect((await h.refresh()).feeds.live.problems).toBeUndefined();
  });

  it("NXT-12: a search with projects that takes too long doesn't turn them off, as the one without works", async () => {
    answer = ({ asked, query }) => (asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : query.includes("projectItems") ? null : {});
    const h = await onGh();
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    await settle();
    expect(listed(await now(h.service), "assigned")).toEqual([21, 22]);
    expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
  });

  it("FRESH-01, NXT-12: a search has a minute with the one it falls back on", async () => {
    answer = ({ asked }) => (asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : asked === "assigned" ? null : {});
    const h = await onGh();
    for (let at = 0; at < MINUTE; at += MINUTE / 4) {
      await vi.advanceTimersByTimeAsync(MINUTE / 4);
      await settle();
    }
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
  });

  it.each(["MergeState", "Assignments"])("FRESH-01, PRS-13, HIS-07: a lookup, %s, costs only what it asks", async (request) => {
    const h = await onGh();
    const handed = { mine: nodes(pr(3, { assignees: nodes({ login: "bob" }) })) };
    answer = ({ asked }) => (asked === request ? null : asked === "mine" ? { data: handed } : {});
    const refreshed = vi.fn();
    void h.refresh().then(refreshed);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect(refreshed).toHaveBeenCalled();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: null });
  });
});

describe("signed in as someone else halfway through a refresh", () => {
  const other = { data: { viewer: { login: "other", id: "U_other" } } };

  it.each(["reviews", "mentions", "Details", "MergeState", "Assignments", "Reopened"])("PRIV-01: %s answered for them fails it, and the last lists stay", async (request) => {
    // A PR of mine someone else has, to look up, and one closed, to be seen reopened.
    const handed = pr(3, { assignees: nodes({ login: "bob" }) });
    const closed = { ...pr(4), merged: false, mergedAt: null, closedAt: at(-MINUTE), mergedBy: null, timelineItems: nodes({ createdAt: at(-MINUTE), actor: { login: "bob" } }) };
    let found: Record<string, unknown> = { ended: nodes(closed) };
    const asked = (ask: string) => (found[ask] ? { data: { [ask]: found[ask] } } : {});
    answer = (ask) => asked(ask.asked);
    const h = await onGh();
    found = { mine: nodes(...LISTS.mine, handed) };
    answer = (ask) => (ask.asked === request ? other : asked(ask.asked));
    const view = await h.refresh();
    expect(view.feeds.live.error).toContain("gh changed accounts");
    expect(listed(view, "mine")).toEqual([1, 2]);
    expect(view.login).toBe("me");
    answer = (ask) => asked(ask.asked);
    expect((await h.refresh()).feeds.live.error).toBeNull();
  });

  it("PRIV-01, ATT-24: so does the live refresh's look at the issues Wrap up asks to close", async () => {
    const issue = { number: 900, title: "t", url: "u", state: "OPEN", repository: { nameWithOwner: REPO }, closedByPullRequestsReferences: nodes() };
    const usually = ({ asked }: Ask): Answer =>
      asked === "merged" ? { data: { merged: nodes({ ...merged, body: "Closes #900" }) } } : asked === "Referenced" ? { data: { i0: { issueOrPullRequest: issue } } } : {};
    answer = usually;
    const h = await onGh();
    answer = (ask) => (ask.asked === "Referenced" ? { data: { ...usually(ask)!.data, ...other.data } } : usually(ask));
    expect((await h.refresh()).feeds.live.error).toContain("gh changed accounts");
    answer = usually;
    expect((await h.refresh()).feeds.live.error).toBeNull();
  });

  it("PRIV-01, NXT-12: so does a search with projects, though one without them is mine again", async () => {
    const probe = { data: { viewer: { projectsV2: nodes() } } };
    answer = ({ asked }) => (asked === "ProjectsProbe" ? probe : {});
    const h = await onGh({ repos: [REPO] });
    answer = ({ asked, query }) => (asked === "unclaimed" && query.includes("projectItems") ? other : {});
    expect((await h.refresh()).feeds.live.error).toContain("gh changed accounts");
    expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
  });

  it("PRIV-01, NXT-04: so does a third account, when My repos are searched again for another", async () => {
    const h = await onGh({ nextUp: { mine: true } });
    let searched = 0;
    answer = ({ asked }) => {
      if (asked === "mine") searched += 1;
      return searched > 1 ? { data: { viewer: { login: "third", id: "U_third" } } } : other;
    };
    const view = await h.refresh();
    expect(view.feeds.live.error).toContain("gh changed accounts");
    expect(listed(view, "mine")).toEqual([1, 2]);
  });

  it("PRIV-01: so do History's lookups", async () => {
    answer = ({ asked }) => (asked === "Referenced" ? other : asked === "merged" ? { data: { merged: nodes({ ...merged, body: "Closes #900" }) } } : {});
    expect((await onGh()).view.feeds.history.error).toContain("gh changed accounts");
  });

  it("GH-01: telling costs no request, as each answer says whose it is", async () => {
    const h = await onGh();
    let requests = 0;
    answer = () => ((requests += 1), {});
    await h.refresh();
    // 9 searches, the details and my PRs' merge states.
    expect(requests).toBeLessThanOrEqual(11);
  });
});

describe("a lookup that fails", () => {
  const repository = { nameWithOwner: REPO };
  const subject = (number: number) => ({ id: `PR_${number}`, number, title: `PR ${number}`, url: "u", state: "OPEN", repository });
  const event = (__typename: string) => nodes({ __typename, createdAt: at(-MINUTE), actor: { login: "bob" }, assignee: { login: "bob" } });
  const said = (view: AttentionView) => notes(view).map(({ change }) => change!.kind);
  const failures: [string, Failure[] | undefined][] = [
    ["without saying which", [TIMEOUT]],
    ["without an error", undefined],
    ["as what's in it isn't there", [{ type: "NOT_FOUND", message: "gone", path: ["a0", "timelineItems"] }]],
  ];

  // A first refresh with `before`, then one with `after` whose lookup, `request`, answers a0 null with `errors`, and one it
  // answers with `node`: what each of the last two said.
  async function lookedUp(request: string, errors: Failure[] | undefined, [before, after]: object[], node: object) {
    let [found, a0]: [object, object | null] = [before, null];
    answer = ({ asked }) => (asked === request ? { data: { a0 }, errors: a0 ? undefined : errors } : asked in found ? { data: { [asked]: found[asked as keyof typeof found] } } : {});
    const h = await onGh();
    found = after;
    const failed = said(await h.refresh());
    a0 = node;
    return [failed, said(await h.refresh())];
  }

  it.each(failures)("HIS-07: a handover's, %s, is asked again", async (_how, errors) => {
    const handed = { mine: nodes(pr(3, { assignees: nodes({ login: "bob" }) })) };
    const node = { ...subject(3), __typename: "PullRequest", assignees: nodes({ login: "bob" }), timelineItems: event("AssignedEvent") };
    expect(await lookedUp("Assignments", errors, [{}, handed], node)).toEqual([[], ["took_over"]]);
  });

  it.each(failures)("HIS-07: a reopening's, %s, is asked again", async (_how, errors) => {
    const closed = { ...pr(4), merged: false, mergedAt: null, closedAt: at(-2 * MINUTE), mergedBy: null, timelineItems: nodes({ createdAt: at(-2 * MINUTE), actor: { login: "me" } }) };
    expect(await lookedUp("Reopened", errors, [{ ended: nodes(closed) }, {}], { ...subject(4), timelineItems: event("ReopenedEvent") })).toEqual([[], ["reopened"]]);
  });

  it.each([
    ["Assignments", { mine: nodes(pr(3, { assignees: nodes({ login: "bob" }) })) }],
    [
      "Reopened",
      { ended: nodes({ ...pr(4), id: "F_4", merged: false, mergedAt: null, closedAt: at(-2 * MINUTE), mergedBy: null, timelineItems: nodes({ createdAt: at(-2 * MINUTE), actor: { login: "me" } }) }) },
    ],
  ] as [string, Record<string, unknown>][])("HIS-07, GH-01, ATT-18: %s answered with nothing and no error is asked three times at most, and isn't a problem", async (request, before) => {
    let asks = 0;
    let found = before;
    answer = ({ asked }) => ((asks += asked === request ? 1 : 0), asked in found ? { data: { [asked]: found[asked] } } : {});
    const h = await onGh();
    if (request === "Reopened") found = {};
    for (let refresh = 0; refresh < 6; refresh++) {
      const view = await h.refresh();
      expect(isClear({ ...view, doing: [] })).toBe(true);
    }
    expect(asks).toBeLessThanOrEqual(3);
    expect(asks).toBeGreaterThan(1);
  });

  it("HIS-07: a closed PR answered with nothing twice, and twice again after an answer, is still seen reopened", async () => {
    const closed = { ...pr(4), merged: false, mergedAt: null, closedAt: at(-2 * MINUTE), mergedBy: null, timelineItems: nodes({ createdAt: at(-2 * MINUTE), actor: { login: "me" } }) };
    let a0: object | null = null;
    let ended = nodes(closed);
    answer = ({ asked }) => (asked === "ended" ? { data: { ended } } : asked === "Reopened" ? { data: { a0 } } : {});
    const h = await onGh();
    ended = nodes();
    const still = { ...subject(4), state: "CLOSED", timelineItems: nodes() };
    for (a0 of [null, null, still, null, null]) await h.refresh();
    a0 = { ...subject(4), timelineItems: event("ReopenedEvent") };
    expect(said(await h.refresh())).toEqual(["reopened"]);
  });

  it("HIS-07: only what GitHub can't find is gone, and not said to be anyone's", async () => {
    const handed = { mine: nodes(pr(3, { assignees: nodes({ login: "bob" }) })) };
    const node = { ...subject(3), __typename: "PullRequest", assignees: nodes({ login: "bob" }), timelineItems: event("AssignedEvent") };
    expect(await lookedUp("Assignments", [{ type: "NOT_FOUND", message: "gone", path: ["a0"] }], [{}, handed], node)).toEqual([[], []]);
  });

  it("ATT-24: an issue whose PRs couldn't be read isn't offered to close, until they are", async () => {
    let read = false;
    const issue = () => ({ number: 900, title: "Export", url: "u", state: "OPEN", repository, closedByPullRequestsReferences: read ? nodes() : null });
    answer = ({ asked }) =>
      asked === "merged"
        ? { data: { merged: nodes({ ...merged, body: "Closes #900" }) } }
        : asked === "Referenced"
          ? { data: { i0: { issueOrPullRequest: issue() } }, errors: read ? undefined : [TIMEOUT] }
          : {};
    const h = await onGh();
    expect(h.view.closeAsks ?? []).toEqual([]);
    read = true;
    expect((await h.refresh("history")).closeAsks?.map(({ number }) => number)).toEqual([900]);
    read = false;
    expect((await h.refresh()).closeAsks?.map(({ number }) => number)).toEqual([900]);
  });
});

describe("a refresh partly updated", () => {
  const problems = (view: AttentionView, feed: "live" | "history" = "live") => view.feeds[feed].problems?.join(" ") ?? "";
  const closing = { merged: nodes({ ...merged, body: "Closes #900" }) };
  const handed = { mine: nodes(pr(3, { assignees: nodes({ login: "bob" }) })) };
  const about =
    (list: string, data: object, request: string): typeof answer =>
    ({ asked }) =>
      asked === list ? { data: { ...data } } : asked === request ? { errors: [TIMEOUT] } : {};
  const gone = { errors: [{ type: "NOT_FOUND", message: TIMEOUT.message, path: first("mine") }], data: without("mine") };
  const cases: [string, "live" | "history", typeof answer, string, boolean?][] = [
    ["an item that's gone", "live", ({ asked }) => (asked === "mine" ? gone : {}), "your pull requests", true],
    ["an error beside a whole list", "history", ({ asked }) => (asked === "merged" ? { errors: [TIMEOUT] } : {}), "your merged pull requests", true],
    ["a PR's behind count", "live", ({ asked }) => (asked === "Details" ? { data: { c0: { ref: null } }, errors: [TIMEOUT] } : {}), `${REPO}#1`],
    [
      "a PR's author",
      "live",
      ({ asked }) => (asked === "mine" ? { data: { mine: nodes({ ...pr(1), author: null }) }, errors: [{ ...TIMEOUT, path: [...first("mine"), "author"] }] } : {}),
      `${REPO}#1`,
      true,
    ],
    [
      "a PR's author, and its body",
      "live",
      ({ asked }) =>
        asked === "mine" ? { data: { mine: nodes({ ...pr(1), author: null, body: null }) }, errors: ["body", "author"].map((field) => ({ ...TIMEOUT, path: [...first("mine"), field] })) } : {},
      `${REPO}#1`,
    ],
    [
      "an org's fields",
      "live",
      ({ asked }) => (asked === "Details" ? { data: { c0: { ref: { compare: { behindBy: 0 } } }, c1: { ref: { compare: { behindBy: 0 } } }, o0: null }, errors: [{ ...TIMEOUT, path: ["o0"] }] } : {}),
      "acme",
      true,
    ],
    [
      "a merged PR's body",
      "history",
      ({ asked }) => (asked === "merged" ? { data: { merged: nodes({ ...merged, body: null }) }, errors: [{ ...TIMEOUT, path: [...first("merged"), "body"] }] } : {}),
      `${REPO}#31`,
    ],
    ["a PR's merge state", "live", about("", {}, "MergeState"), `${REPO}#1`],
    ["a handover's lookup", "live", about("mine", handed, "Assignments"), `${REPO}#3`],
    ["an issue's lookup", "history", about("merged", closing, "Referenced"), `${REPO}#900`],
  ];

  it.each(cases)("FRESH-01, ATT-18: by %s says so, plainly and by name, with calm only where nothing is in doubt, until a full refresh", async (_by, feed, partial, name, settled = false) => {
    const config = { nextUp: { priority: { field: "Priority" } } };
    const h = await onGh(config);
    expect(problems(h.view, feed)).toBe("");
    answer = partial;
    const view = await h.refresh(feed);
    expect(view.feeds[feed].error).toBeNull();
    expect(problems(view, feed)).toContain(name);
    expect(problems(view, feed)).not.toContain(TIMEOUT.message);
    const calm = (of: AttentionView) => (feed === "live" ? isClear({ ...of, doing: [] }) : historyClear({ ...of, history: [] }, 0));
    expect(calm(view)).toBe(settled);
    const saved = JSON.parse(JSON.stringify(h.saved.at(-1)));
    const restarted = async (state: object) => {
      const silent = harness({ refreshMinutes: 600 }, never, { state });
      silent.github.live.mockImplementation(never);
      await silent.start();
      return now(silent.service);
    };
    expect(calm(await restarted(saved))).toBe(settled);
    // As saved before it was known whether anything is in doubt.
    const old = await restarted({ ...saved, [feed]: { ...saved[feed], partly: saved[feed].partly.map(({ text }: { text: string }) => text) } });
    expect([calm(old), problems(old, feed)]).toEqual([false, problems(view, feed)]);
    // Still so after a restart, and beside a later failure, as the list is the same.
    const again = harness({ refreshMinutes: 600 }, never, { state: saved });
    again.github.live.mockRejectedValue(new Error("down"));
    again.github.history.mockRejectedValue(new Error("down"));
    await again.start();
    expect(problems(await now(again.service), feed)).toContain(name);
    again.jump(MINUTE);
    expect(problems(await again.service.get(feed), feed)).toMatch(new RegExp(`^down .*${name}`));
    answer = () => ({});
    expect(problems(await h.refresh(feed), feed)).toBe("");
  });

  it("FRESH-01, HIS-07: what's hidden from me isn't said", async () => {
    answer = ({ asked }) =>
      asked === "mine" ? { data: handed, errors: [{ ...HIDDEN, path: first("reviews") }] } : asked === "Assignments" ? { data: { a0: null }, errors: [{ ...HIDDEN, path: ["a0"] }] } : {};
    expect(problems((await onGh()).view)).toBe("");
  });
});

describe("an answer with an error", () => {
  const lists = Object.entries({ mine: [1, 2], reviews: [11, 12], assigned: [21, 22], merged: [31, 32] });

  it.each(lists)("FRESH-01: one that leaves something out of %s fails the refresh and is said, and the last list stays", async (list, all) => {
    const h = await onGh();
    expect(listed(h.view, list)).toEqual(all);
    answer = ({ asked }) => (asked === list ? { data: without(list), errors: [{ ...TIMEOUT, path: first(list) }] } : {});
    const view = await h.refresh(feedOf(list));
    expectPlain(view.feeds[feedOf(list)].error, TIMEOUT);
    expect(listed(view, list)).toEqual(all);
  });

  it.each(lists)("FRESH-01: so does one of %s that doesn't say where, as it may be any of what's missing", async (list, all) => {
    const h = await onGh();
    answer = ({ asked }) => (asked === list ? { data: without(list), errors: [TIMEOUT] } : {});
    const view = await h.refresh(feedOf(list));
    expectPlain(view.feeds[feedOf(list)].error, TIMEOUT);
    expect(listed(view, list)).toEqual(all);
  });

  it.each(lists)("FRESH-01: one that leaves nothing out of %s doesn't fail it, and what it found shows", async (list, all) => {
    const changed = { [list]: nodes(...LISTS[list].slice(1)) };
    for (const error of [TIMEOUT, { type: "RESOURCE_LIMITS_EXCEEDED", message: "limits" }, { type: "INSUFFICIENT_SCOPES", message: "scopes", path: [list] }, { ...TIMEOUT, path: first(list) }]) {
      const h = await onGh();
      answer = ({ asked }) => (asked === list ? { data: changed, errors: [error] } : {});
      const view = await h.refresh(feedOf(list));
      expect(view.feeds[feedOf(list)].error).toBeNull();
      expect(listed(view, list)).toEqual(all.slice(1));
      answer = () => ({});
    }
  });

  it.each(lists)("FRESH-01: one of %s that's gone is left out, and the rest is shown", async (list, all) => {
    const h = await onGh();
    answer = ({ asked }) => (asked === list ? { data: without(list), errors: [{ type: "NOT_FOUND", message: "gone", path: first(list) }] } : {});
    const view = await h.refresh(feedOf(list));
    expect(view.feeds[feedOf(list)].error).toBeNull();
    expect(listed(view, list)).toEqual(all.slice(1));
  });

  it.each(lists)("FRESH-01: what's hidden from me of %s is left out, and the rest is shown", async (list, all) => {
    answer = ({ asked }) => (asked === list ? { data: without(list), errors: [{ ...HIDDEN, path: first(list) }] } : {});
    const { view } = await onGh();
    expect(view.feeds[feedOf(list)].error).toBeNull();
    expect(listed(view, list)).toEqual(all.slice(1));
  });

  it("FRESH-01: what's hidden is left out beside one that doesn't say where, which is all that's said", async () => {
    answer = ({ asked }) => (asked === "reviews" ? { data: without("reviews"), errors: [{ ...HIDDEN, path: first("reviews") }, TIMEOUT] } : {});
    const { view } = await onGh();
    expect([view.feeds.live.error, listed(view, "reviews")]).toEqual([null, [12]]);
  });

  it("FRESH-01: something in an item that isn't there fails the refresh, unlike the item", async () => {
    answer = ({ asked }) => (asked === "mine" ? { data: { mine: nodes({ ...pr(1), mergeable: null }) }, errors: [{ type: "NOT_FOUND", message: "gone", path: [...first("mine"), "mergeable"] }] } : {});
    expect((await onGh()).view.feeds.live.error).toBeTruthy();
  });

  it("FRESH-01: a gh that fails with pages of text says a line", async () => {
    const h = await onGh();
    answer = ({ asked }) => (asked === "mine" ? { data: null, errors: [{ message: `Down.\n${"more ".repeat(500)}` }] } : {});
    expect((await h.refresh()).feeds.live.error).toBe("Down.");
    answer = ({ asked }) => (asked === "mine" ? { data: null, errors: [{ message: "long ".repeat(500) }] } : {});
    expect((await h.refresh()).feeds.live.error!.length).toBeLessThanOrEqual(200);
  });

  it("FRESH-01, HIS-01, GH-01: a partly updated History is tried again after 5 minutes, at most three times a day, until it's whole", async () => {
    let asks = 0;
    let partial = true;
    answer = ({ asked }) => (asked === "merged" ? ((asks += 1), partial ? { errors: [TIMEOUT] } : {}) : {});
    const h = await onGh({ refreshMinutes: 60 * 24 * 7 });
    const opened = async (minutes: number) => (h.jump(minutes * MINUTE), await h.service.get(), await settle());
    await opened(4);
    expect(asks).toBeLessThanOrEqual(1);
    for (let times = 0; times < 20; times++) await opened(6);
    expect(asks).toBeGreaterThan(2);
    expect(asks).toBeLessThanOrEqual(4);
    await opened(60 * 24);
    partial = false;
    const before = asks;
    for (let times = 0; times < 5; times++) await opened(6);
    expect(asks - before).toBeLessThanOrEqual(1);
    expect((await now(h.service)).feeds.history.problems).toBeUndefined();
  });

  it("FRESH-01: a list hidden whole fails the refresh, saying so", async () => {
    const h = await onGh();
    answer = ({ asked }) => (asked === "reviews" ? { data: { reviews: null }, errors: [{ ...HIDDEN, path: ["reviews"] }] } : {});
    const view = await h.refresh();
    expectPlain(view.feeds.live.error, HIDDEN);
    expect(listed(view, "reviews")).toEqual([11, 12]);
  });

  // An answer whose item of `list` has null at the dotted place, and says so there.
  const nulled =
    (list: string, place: string): typeof answer =>
    ({ asked }) => {
      if (asked !== list) return {};
      const path = [...first(list), ...place.split(".").map((step) => (/^\d+$/.test(step) ? Number(step) : step))];
      const item = structuredClone({
        ...(LISTS[list]?.[0] ?? { ...merged, id: "X" }),
        reviewThreads: nodes({ isResolved: false, opener: nodes(null), comments: nodes() }),
        labels: nodes({ name: "l" }),
        issueFieldValues: nodes({ name: "v", field: null }),
        reviewRequests: nodes({ requestedReviewer: null }),
      }) as object;
      const holder = path.slice(3, -1).reduce<object>((of, step) => ((of as Record<string | number, object>)[step] ??= {}), item);
      (holder as Record<string | number, null>)[path.at(-1)!] = null;
      return { data: { [list]: nodes(item, ...(LISTS[list] ?? []).slice(1)) }, errors: [{ ...TIMEOUT, path }] };
    };

  it.each([
    ["mine", ["author", "title", "body", "reviewRequests.nodes.0.requestedReviewer", "labels", "reviewThreads.nodes.0.opener", "reviewThreads.nodes.0.opener.nodes.0"]],
    ["reviews", ["author", "mergeable", "reviewDecision", "commits.nodes.0.commit.statusCheckRollup"]],
    ["assigned", ["title", "issueFieldValues", "issueFieldValues.nodes", "issueFieldValues.nodes.0", "issueType", "labels.nodes", "labels.nodes.0", "closedByPullRequestsReferences"]],
    ["merged", ["mergedBy", "body", "labels.nodes"]],
  ])("FRESH-01: one that nulls what decides nothing in %s shows the rest, partly updated", async (list, places) => {
    for (const place of places) {
      answer = nulled(list, place);
      const { view } = await onGh();
      expect([place, view.feeds[feedOf(list)].error, !!view.feeds[feedOf(list)].problems]).toEqual([place, null, true]);
      expect(listed(view, list)).toEqual(lists.find(([name]) => name === list)![1]);
    }
  });

  const facts = "id number url repository createdAt commits assignees reviewRequests latestReviews reviewThreads comments closingIssuesReferences";
  it.each([
    [
      "mine",
      `${facts} isDraft updatedAt baseRefName headRefName headRefOid isCrossRepository mergeable mergeStateStatus reviewDecision autoMergeRequest repository.squashMergeAllowed repository.mergeCommitAllowed commits.nodes commits.nodes.0 commits.nodes.0.commit commits.nodes.0.commit.statusCheckRollup reviewThreads.nodes.0.comments`,
    ],
    ["reviews", `${facts} isDraft`],
    ["mentions", "body"],
    ["opened", "bodyHTML"],
    ["ended", "merged mergedBy timelineItems"],
    ["merged", "mergedAt"],
  ])("FRESH-01, PRS-04: one that nulls a fact in %s fails the refresh", async (list, places) => {
    const h = await onGh();
    for (const place of places.split(" ")) {
      answer = nulled(list, place);
      const { error } = (await h.refresh(feedOf(list))).feeds[feedOf(list)];
      expect([place, error]).toEqual([place, expect.stringContaining("left something out")]);
    }
  });

  it("PRS-04, PRS-12: one that doesn't say where may have taken a review decision, so it isn't taken as undecided", async () => {
    const asksNobody = pr(6, { reviewDecision: null });
    answer = ({ asked }) => (asked === "mine" ? { data: { mine: nodes(asksNobody) } } : {});
    const h = await onGh();
    expect(card(h.view, 6).actions).toContain("merge");
    answer = ({ asked }) => (asked === "mine" ? { data: { mine: nodes(asksNobody) }, errors: [TIMEOUT] } : {});
    const view = await h.refresh();
    expect(view.feeds.live.error).toBeNull();
    expect(card(view, 6).actions).toEqual(["request_review"]);
  });

  it("PRS-04: one that leaves out my PR's checks never makes failing CI ready to merge", async () => {
    const h = await onGh();
    const unchecked = { ...pr(1, { reviewDecision: "APPROVED" }), commits: nodes({ commit: { committedDate: at(-MINUTE), statusCheckRollup: null } }) };
    const left =
      (error: Failure): typeof answer =>
      ({ asked }) =>
        asked === "mine" ? { data: { mine: nodes({ ...unchecked, repository: { nameWithOwner: REPO, autoMergeAllowed: true } }, pr(2)) }, errors: [error] } : {};
    answer = left({ ...TIMEOUT, path: [...first("mine"), "commits"] });
    const shown = card(await h.refresh(), 1);
    expect(shown.chips.map(({ text }) => text)).toContain("CI failing");
    expect(shown.actions).not.toContain("merge");
    // One that doesn't say where may come every time, also where it has none: only its Merge goes, and no chip says so.
    for (const error of [TIMEOUT, { type: "RESOURCE_LIMITS_EXCEEDED", message: "limits" }]) {
      answer = left(error);
      const view = await h.refresh();
      expect(view.feeds.live).toMatchObject({ error: null, problems: [expect.stringContaining(`${REPO}#1`)] });
      expect([card(view, 1).actions, card(view, 1).chips.map(({ text }) => text)]).toEqual([[], ["approved"]]);
    }
    answer = left({ ...TIMEOUT, type: "INSUFFICIENT_SCOPES" });
    expect(card(await h.refresh(), 1).actions).toContain("merge");
  });

  // A PR of mine that's ready to merge, with `c0` as how far it's behind.
  const ready = (c0: object | null, errors?: Failure[]): typeof answer => {
    const approved = pr(5, { reviewDecision: "APPROVED", repository: { nameWithOwner: REPO, autoMergeAllowed: true } });
    return ({ asked }) => (asked === "mine" ? { data: { mine: nodes(approved) } } : asked === "Details" ? { data: { c0 }, errors } : {});
  };

  it("UPS-07, PRS-04: one that leaves out how far my PR is behind costs only its Merge, and no chip says so", async () => {
    answer = ready({ ref: { compare: { behindBy: 0 } } });
    const h = await onGh();
    expect(card(h.view, 5).actions).toContain("merge");
    for (const error of [{ ...TIMEOUT, path: ["c0", "ref", "compare"] }, TIMEOUT]) {
      answer = ready({ ref: { compare: null } }, [error]);
      const view = await h.refresh();
      expect(view.feeds.live.error).toBeNull();
      expect(card(view, 5).actions).toEqual([]);
      expect(card(view, 5).chips.map(({ text }) => text)).toEqual(["approved"]);
    }
    // A deleted branch isn't a failure, and neither it nor a repository I can't see is in the log.
    vi.mocked(console.error).mockClear();
    answer = ready(null, [{ ...HIDDEN, path: ["c0"] }]);
    expect((await h.refresh()).feeds.live.problems).toBeUndefined();
    answer = ready({ ref: null }, [{ type: "NOT_FOUND", message: "No such branch", path: ["c0", "ref"] }]);
    const view = await h.refresh();
    expect(card(view, 5).actions).toContain("merge");
    expect([view.feeds.live.problems, vi.mocked(console.error).mock.calls]).toEqual([undefined, []]);
  });

  it("FRESH-01: the same one, refresh after refresh, is in the log once", async () => {
    const h = await onGh();
    const lines = () => vi.mocked(console.error).mock.calls.flat().join("\n").split(TIMEOUT.message).length - 1;
    for (const code of ["A1", "B2", "C3", "D4"]) {
      answer = ({ asked }) => (asked === "mine" || asked === "MergeState" ? { errors: [{ message: `${TIMEOUT.message} Include \`${code}\`.` }] } : {});
      await h.refresh();
    }
    expect(lines()).toBeLessThanOrEqual(2); // my list's, and the merge states'
    expect(lines()).toBeGreaterThan(0);
  });

  it("PRS-14: one that doesn't say where isn't of the required checks of a PR that has none", async () => {
    const h = await onGh();
    const r0 = { pullRequest: { commits: nodes({ commit: { statusCheckRollup: null } }) } };
    const unchecked = { ...pr(5), commits: nodes({ commit: { committedDate: at(-MINUTE), statusCheckRollup: null } }) };
    for (const [mine, saying] of [
      [unchecked, false],
      [pr(5), true],
    ] as const) {
      answer = ({ asked }) => (asked === "mine" ? { data: { mine: nodes(mine) } } : asked === "Details" ? { data: { c0: { ref: { compare: { behindBy: 0 } } }, r0 }, errors: [TIMEOUT] } : {});
      const said = (await h.refresh()).feeds.live.problems?.join() ?? "";
      expect(said.includes("required")).toBe(saying);
    }
  });

  it("PRS-04: checks or a behind count hidden from me are unknown: no Merge, no Auto-merge, no chip, and nothing said", async () => {
    const rollup = ["commits", "nodes", 0, "commit", "statusCheckRollup"];
    const hide =
      (list: string | null, path: (string | number)[], details: object, state: string | null): typeof answer =>
      ({ asked }) => {
        const mine = { ...pr(5, { reviewDecision: "APPROVED", repository: { nameWithOwner: REPO, autoMergeAllowed: true } }, state) };
        const errors = [{ ...HIDDEN, path }];
        if (asked === "mine") return { data: { mine: nodes(mine) }, errors: list ? errors : undefined };
        return asked === "Details" ? { data: { c0: { ref: { compare: { behindBy: 0 } } }, r0: null, ...details }, errors: list ? undefined : errors } : {};
      };
    const cases: [typeof answer, string[]][] = [
      [hide("mine", [...first("mine"), ...rollup], {}, null), ["approved"]],
      [hide(null, ["r0", "pullRequest", ...rollup], {}, "SUCCESS"), ["approved"]],
      [hide(null, ["r0"], {}, "PENDING"), ["approved", "CI running"]],
      [hide(null, ["c0"], { c0: null }, "SUCCESS"), ["approved"]],
    ];
    const h = await onGh();
    for (const [hidden, chips] of cases) {
      answer = hidden;
      const view = await h.refresh();
      expect([card(view, 5).actions, card(view, 5).chips.map(({ text }) => text), view.feeds.live.error, view.feeds.live.problems]).toEqual([[], chips, null, undefined]);
      expect(isClear({ ...view, doing: [] })).toBe(true);
    }
    // Whether each is required alone isn't: every check counts.
    answer = hide(null, ["r0", "pullRequest", ...rollup, "contexts", "nodes", 0, "isRequired"], {}, "SUCCESS");
    expect(card(await h.refresh(), 5).actions).toContain("merge");
    // One hidden in the details is still where search's checks put it.
    answer = hide(null, ["r0"], {}, "FAILURE");
    expect(card(await h.refresh(), 5).section).toBe("ci");
  });

  it("PRS-14: one in the rest of the details costs only what it's of", async () => {
    const h = await onGh();
    const checks = { pullRequest: { commits: nodes({ commit: { statusCheckRollup: { contexts: { nodes: [null] } } } }) } };
    const mine = { mine: nodes(pr(1, { body: "Closes #900" }, "FAILURE")) };
    const details = { data: { c0: { ref: { compare: { behindBy: 4 } } }, r0: checks, i0: null }, errors: ["r0", "i0"].map((alias) => ({ ...TIMEOUT, path: [alias] })) };
    answer = ({ asked }) => (asked === "mine" ? { data: mine } : asked === "Details" ? details : {});
    const view = await h.refresh();
    expect(view.feeds.live.error).toBeNull();
    expect(card(view, 1).chips.map(({ text }) => text)).toEqual(expect.arrayContaining(["CI failing", "4 behind main"]));
  });

  it("PRS-13: with more PRs than GitHub works out at once, those whose merge state couldn't be asked stay blocked as search says, partly updated", async () => {
    const blocked = [1, 2, 3, 4, 5, 6].map((number) => pr(number, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" }));
    answer = ({ asked }) => (asked === "mine" ? { data: { mine: nodes(...blocked) } } : asked === "MergeState" ? { errors: [TIMEOUT] } : {});
    const { view } = await onGh();
    expect(view.waiting.flatMap(({ items }) => items.map(({ number }) => number)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(view.feeds.live.problems?.join()).toContain(`${REPO}#1`);
  });

  describe("with projects", () => {
    const boards =
      (error: Failure, data: object): typeof answer =>
      ({ asked, query }) =>
        asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : query.includes("projectItems") ? { data: { ...data }, errors: [error] } : {};

    it("NXT-12: one about boards costs no issue, even where GitHub leaves out the issue with them", async () => {
      answer = boards({ ...TIMEOUT, path: [...first("assigned"), "projectItems"] }, without("assigned"));
      const { view } = await onGh();
      expect(view.feeds.live.error).toBeNull();
      expect(listed(view, "assigned")).toEqual([21, 22]);
    });

    const onBoard = { ...pickable(21, {}), projectItems: { nodes: [{ project: { id: "P", title: "Plan", closed: false }, status: null }], pageInfo: { hasNextPage: false } } };
    const boardsOf = (view: AttentionView) => view.projects.map(({ title }) => title);

    it.each([
      ["beside all of them", { ...TIMEOUT, path: [...first("assigned"), "labels"] }, { assigned: nodes(onBoard) }, ["Plan"]],
      ["that leaves one out", { ...TIMEOUT, path: first("assigned") }, { assigned: nodes(null) }, []],
      ["that leaves them all out", TIMEOUT, { assigned: null }, []],
    ])("NXT-12: one about the issues, %s, never turns projects off", async (_how, error, data, read) => {
      const without: typeof answer = ({ asked }) => (asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : {});
      answer = (ask) => (ask.query.includes("projectItems") && ask.asked === "assigned" ? boards(error, data)(ask, {}) : without(ask, {}));
      const h = await onGh();
      expect(boardsOf(h.view)).toEqual(read);
      expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
      // The next refresh reads them.
      answer = (ask) => (ask.query.includes("projectItems") && ask.asked === "assigned" ? { data: { assigned: nodes(onBoard) } } : without(ask, {}));
      expect(boardsOf(await h.refresh())).toEqual(["Plan"]);
    });

    it.each([
      ["of something else", TIMEOUT.message, "on"],
      ["of the scope", "requires one of the following scopes: ['read:project']", "missing"],
    ])("NXT-12: an answer without data, because %s, turns projects off only if it's about them", async (_why, message, state) => {
      answer = ({ asked, query }) => (asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : query.includes("projectItems") ? { data: null, errors: [{ message }] } : {});
      const h = await onGh();
      expect(listed(h.view, "assigned")).toEqual([21, 22]);
      expect(await h.service.projectsAccess()).toMatchObject({ state });
    });

    it("NXT-12: a board that takes its issue along doesn't turn projects off when something else leaves out another", async () => {
      const errors = [
        { ...HIDDEN, path: ["assigned", "nodes", 1, "projectItems"] },
        { ...TIMEOUT, path: first("assigned") },
      ];
      answer = ({ asked, query }) =>
        asked === "ProjectsProbe" ? { data: { viewer: { projectsV2: nodes() } } } : query.includes("projectItems") ? { data: { assigned: nodes(null, null) }, errors } : {};
      expect(await (await onGh()).service.projectsAccess()).toMatchObject({ state: "on" });
    });

    it("NXT-12, FRESH-01: one about an issue itself is asked again without, and fails the refresh if it's still there", async () => {
      const h = await onGh();
      h.jump(60 * MINUTE); // the probe is asked again
      answer = boards({ ...TIMEOUT, path: first("assigned") }, without("assigned"));
      expect(listed(await h.refresh(), "assigned")).toEqual([21, 22]);
      answer = ({ asked }) => (asked === "assigned" ? { data: without("assigned"), errors: [{ ...TIMEOUT, path: first("assigned") }] } : {});
      const view = await h.refresh();
      expectPlain(view.feeds.live.error, TIMEOUT);
      expect(listed(view, "assigned")).toEqual([21, 22]);
    });
  });
});
