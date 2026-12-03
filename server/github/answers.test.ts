import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { asks, asksOnly, type Break, check, gitHub, type GitHub, looksUp, type Request, SAML, SCOPE, searching, SHOP, TIMEOUT } from "./fake";
import { gitHubOnGh } from "./source";
import { historyClear, isClear } from "../../shared/still";
import { at, harness, MINUTE, notes, now, settle } from "../test-harness";

// What GitHub leaves out of an answer, from what it has and the errors it answers with, to what the view then shows.

let site = gitHub();
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), spawn: (_command: string, args: string[]) => site.spawn(args) }));

// What each request is about, in GitHub's words.
const ASKED: Record<string, (request: Request) => boolean> = {
  mine: (request) => searching(request, "is:pr", "is:open", "author:@me"),
  reviews: (request) => searching(request, "user-review-requested:@me"),
  mentions: (request) => searching(request, "mentions:@me"),
  assigned: (request) => searching(request, "is:issue", "is:open", "assignee:@me"),
  unclaimed: (request) => searching(request, "no:assignee"),
  merged: (request) => searching(request, "is:merged", "author:@me"),
  // How far my PRs are behind, with the rest after the searches.
  details: (request) => looksUp(request, "compare"),
  mergeStates: (request) => looksUp(request, "mergeStateStatus"),
  hands: (request) => looksUp(request, "assignee"),
  reopened: (request) => looksUp(request, "timelineItems") && !asks(request, "assignee"),
  referenced: (request) => looksUp(request, "closedByPullRequestsReferences") && !asks(request, "compare"),
  withProjects: (request) => asks(request, "projectItems"),
  whoAmI: (request) => asksOnly(request, "viewer", "login"),
};
const asked =
  (...names: string[]) =>
  (request: Request) =>
    names.some((name) => ASKED[name](request));

// Mine, one approved with failing CI; two of bob's asking for my review; two issues assigned to me; two merged an hour ago.
function usual(): GitHub {
  const made = gitHub();
  made.pr(1, { decision: "APPROVED", commits: [made.commit(undefined, [check("build", "FAILURE")])] });
  made.pr(2);
  for (const n of [11, 12]) made.pr(n, { author: "bob", reviewRequests: [{ reviewer: "me" }] });
  for (const n of [21, 22]) made.issue(n, { assignees: ["me"] });
  for (const n of [31, 32]) made.closed(made.pr(n, { title: "Done" }), "me", { merged: true, when: at(-60 * MINUTE) });
  return made;
}
const pull = (number: number) => site.prs.find((one) => one.number === number)!;
const issue = (number: number) => site.issues.find((one) => one.number === number)!;
const FIRST: Record<string, () => object> = { mine: () => pull(1), reviews: () => pull(11), assigned: () => issue(21), merged: () => pull(31) };
const breaking = (...breaks: Break[]) => void (site.breaks = breaks);
// Mine, merged, whose description closes #900, which is open.
const closing900 = () => (site.issue(900), Object.assign(pull(31), { body: "Closes #900" }));
// Mine, now someone else's.
const handed = () => {
  const mine = site.pr(3);
  site.assigned(mine, "bob", "bob", true, at(-MINUTE));
  return mine;
};

// The service on gh, refreshed only as a test says.
async function onGh(config = {}) {
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: (clock) => [gitHubOnGh(clock)] });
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
function expectPlain(error: string | null, message: string) {
  expect(error).toBeTruthy();
  expect(error).not.toContain(message);
}
const feedOf = (list: string) => (list === "merged" ? "history" : "live");

beforeEach(() => {
  site = usual();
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
    ["live", "details"],
    ["history", "merged"],
  ] as const)("FRESH-01: fails the %s refresh when asked for %s, the last list stays, and a later one works", async (feed, request) => {
    const list = feed === "live" ? "mine" : "merged";
    const h = await onGh({ repos: [SHOP] });
    site.hangs = ASKED[request];
    const refreshed = vi.fn();
    void h.refresh(feed).then(refreshed);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect(refreshed).toHaveBeenCalled();
    const view = await now(h.service);
    expect(view.feeds[feed]).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
    expect(listed(view, list)).toEqual(listed(h.view, list));
    expect(site.unanswered.size).toBe(0);
    site.hangs = null;
    expect((await h.refresh(feed)).feeds[feed]).toMatchObject({ refreshing: false, error: null });
  });

  it("FRESH-01, NXT-04: fails one that has to ask who I am", async () => {
    site.hangs = ASKED.whoAmI;
    const h = await onGh({ nextUp: { mine: true } });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
  });

  it("FRESH-01, HIS-07, ATT-24: its lookups have a minute together, before and after the lists", async () => {
    closing900();
    const h = await onGh();
    handed();
    site.hangs = asked("mergeStates", "hands", "referenced");
    const refreshed = vi.fn();
    void h.refresh().then(refreshed);
    for (let at = 0; at < MINUTE; at += MINUTE / 4) {
      await vi.advanceTimersByTimeAsync(MINUTE / 4);
      await settle();
    }
    expect(refreshed).toHaveBeenCalled();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: null });
    // The next refresh's have a minute of their own.
    site.hangs = null;
    expect((await h.refresh()).feeds.live.problems).toBeUndefined();
  });

  it("NXT-12: a search with projects that takes too long doesn't turn them off, as the one without works", async () => {
    site.hangs = ASKED.withProjects;
    const h = await onGh();
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    await settle();
    expect(listed(await now(h.service), "assigned")).toEqual([21, 22]);
    expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
  });

  it("FRESH-01, NXT-12: a search has a minute with the one it falls back on", async () => {
    site.hangs = ASKED.assigned;
    const h = await onGh();
    for (let at = 0; at < MINUTE; at += MINUTE / 4) {
      await vi.advanceTimersByTimeAsync(MINUTE / 4);
      await settle();
    }
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: expect.stringContaining("didn't answer") });
  });

  it.each(["mergeStates", "hands"])("FRESH-01, PRS-13, HIS-07: a lookup, %s, costs only what it asks", async (request) => {
    const h = await onGh();
    handed();
    site.hangs = ASKED[request];
    const refreshed = vi.fn();
    void h.refresh().then(refreshed);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await settle();
    expect(refreshed).toHaveBeenCalled();
    expect((await now(h.service)).feeds.live).toMatchObject({ refreshing: false, error: null });
  });
});

describe("signed in as someone else halfway through a refresh", () => {
  it.each(["reviews", "mentions", "details", "mergeStates", "hands", "reopened"])("PRIV-01: %s answered for them fails it, and the last lists stay", async (request) => {
    // One of mine closed by bob, to be seen reopened; then one someone else has, to look up.
    site.closed(site.pr(4), "bob", { when: at(-MINUTE) });
    const h = await onGh();
    handed();
    site.reopened(pull(4), "bob");
    site.account = (one) => (ASKED[request](one) ? "other" : "me");
    const view = await h.refresh();
    expect(view.feeds.live.error).toContain("gh changed accounts");
    expect(listed(view, "mine")).toEqual([1, 2]);
    expect(view.login).toBe("me");
    site.account = null;
    expect((await h.refresh()).feeds.live.error).toBeNull();
  });

  it("PRIV-01, ATT-24: so does the live refresh's look at the issues Wrap up asks to close", async () => {
    closing900();
    const h = await onGh();
    site.account = (one) => (ASKED.referenced(one) ? "other" : "me");
    expect((await h.refresh()).feeds.live.error).toContain("gh changed accounts");
    site.account = null;
    expect((await h.refresh()).feeds.live.error).toBeNull();
  });

  it("PRIV-01, NXT-12: so does a search with projects, though one without them is mine again", async () => {
    const h = await onGh({ repos: [SHOP] });
    site.account = (one) => (ASKED.unclaimed(one) && ASKED.withProjects(one) ? "other" : "me");
    expect((await h.refresh()).feeds.live.error).toContain("gh changed accounts");
    expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
  });

  it("PRIV-01, NXT-04: so does a third account, when My repos are searched again for another", async () => {
    const h = await onGh({ nextUp: { mine: true } });
    let searched = 0;
    site.account = (one) => {
      if (ASKED.mine(one)) searched += 1;
      return searched > 1 ? "third" : "other";
    };
    const view = await h.refresh();
    expect(view.feeds.live.error).toContain("gh changed accounts");
    expect(listed(view, "mine")).toEqual([1, 2]);
  });

  it("PRIV-01: so do History's lookups", async () => {
    closing900();
    site.account = (one) => (ASKED.referenced(one) ? "other" : "me");
    expect((await onGh()).view.feeds.history.error).toContain("gh changed accounts");
  });

  it("GH-01: telling costs no request, as each answer says whose it is", async () => {
    const h = await onGh();
    const before = site.requests.length;
    await h.refresh();
    // 9 searches, the details and my PRs' merge states.
    expect(site.requests.length - before).toBeLessThanOrEqual(11);
  });
});

describe("a lookup that fails", () => {
  const said = (view: AttentionView) => notes(view).map(({ change }) => change!.kind);
  const failures: [string, Break][] = [
    ["without saying which", { pathless: true }],
    ["without an error", { quiet: true }],
    ["as what's in it isn't there", { type: "NOT_FOUND", message: "gone", beneath: ["timelineItems"] }],
  ];

  // A first refresh, then `change`, then one whose lookup, `request`, fails on `of` as `how` says, and one it answers: what
  // each of the last two said.
  async function lookedUp(request: string, how: Break, change: () => object) {
    const h = await onGh();
    const of = change();
    breaking({ ...how, of, asked: ASKED[request] });
    const failed = said(await h.refresh());
    breaking();
    return [failed, said(await h.refresh())];
  }

  it.each(failures)("HIS-07: a handover's, %s, is asked again", async (_how, how) => {
    expect(await lookedUp("hands", how, handed)).toEqual([[], ["took_over"]]);
  });

  it.each(failures)("HIS-07: a reopening's, %s, is asked again", async (_how, how) => {
    const closed = site.pr(4);
    site.closed(closed, "me", { when: at(-2 * MINUTE) });
    expect(await lookedUp("reopened", how, () => (site.reopened(closed, "bob", at(-MINUTE)), closed))).toEqual([[], ["reopened"]]);
  });

  it.each<[string, () => void, () => void]>([
    ["hands", () => {}, () => void handed()],
    ["reopened", () => site.closed(site.pr(4), "me", { when: at(-2 * MINUTE) }), () => site.reopened(pull(4), "bob")],
  ])("HIS-07, GH-01, ATT-18: %s answered with nothing and no error is asked three times at most, and isn't a problem", async (request, before, after) => {
    before();
    const h = await onGh();
    after();
    breaking({ of: pull(request === "hands" ? 3 : 4), quiet: true, asked: ASKED[request] });
    const asks = () => site.requests.filter(ASKED[request]).length;
    for (let refresh = 0; refresh < 6; refresh++) {
      const view = await h.refresh();
      expect(isClear({ ...view, doing: [] })).toBe(true);
    }
    expect(asks()).toBeLessThanOrEqual(3);
    expect(asks()).toBeGreaterThan(1);
  });

  it("HIS-07: a closed PR answered with nothing twice, and twice again after an answer, is still seen reopened", async () => {
    const closed = site.pr(4);
    site.closed(closed, "me", { when: at(-2 * MINUTE) });
    const h = await onGh();
    for (const silent of [true, true, false, true, true]) {
      breaking(...(silent ? [{ of: closed, quiet: true, asked: ASKED.reopened }] : []));
      await h.refresh();
    }
    breaking();
    site.reopened(closed, "bob", at(-MINUTE));
    expect(said(await h.refresh())).toEqual(["reopened"]);
  });

  it("HIS-07: only what GitHub can't find is gone, and not said to be anyone's", async () => {
    expect(await lookedUp("hands", { type: "NOT_FOUND", message: "gone" }, handed)).toEqual([[], []]);
  });

  it("ATT-24: an issue whose PRs couldn't be read isn't offered to close, until they are", async () => {
    closing900();
    const unread: Break = { of: issue(900), at: "closedByPullRequestsReferences", pathless: true };
    breaking(unread);
    const h = await onGh();
    expect(h.view.closeAsks ?? []).toEqual([]);
    breaking();
    expect((await h.refresh("history")).closeAsks?.map(({ number }) => number)).toEqual([900]);
    breaking(unread);
    expect((await h.refresh()).closeAsks?.map(({ number }) => number)).toEqual([900]);
  });
});

describe("a refresh partly updated", () => {
  const problems = (view: AttentionView, feed: "live" | "history" = "live") => view.feeds[feed].problems?.join(" ") ?? "";
  const cases: [string, "live" | "history", () => void, string, boolean?][] = [
    ["an item that's gone", "live", () => breaking({ of: pull(1), type: "NOT_FOUND", asked: ASKED.mine }), "your pull requests", true],
    ["an error beside a whole list", "history", () => breaking({ asked: ASKED.merged }), "your merged pull requests", true],
    ["a PR's behind count", "live", () => breaking({ of: site.repo(SHOP), at: "ref", asked: ASKED.details, pathless: true }), `${SHOP}#1`],
    ["a PR's author", "live", () => breaking({ of: pull(1), at: "author" }), `${SHOP}#1`, true],
    ["a PR's author, and its body", "live", () => breaking({ of: pull(1), at: "author" }, { of: pull(1), at: "body" }), `${SHOP}#1`],
    ["an org's fields", "live", () => breaking({ of: site.org("acme"), asked: ASKED.details }), "acme", true],
    ["a merged PR's body", "history", () => breaking({ of: pull(31), at: "body" }), `${SHOP}#31`],
    ["a PR's merge state", "live", () => breaking({ asked: ASKED.mergeStates }), `${SHOP}#1`],
    ["a handover's lookup", "live", () => (handed(), breaking({ asked: ASKED.hands })), `${SHOP}#3`],
    ["an issue's lookup", "history", () => (closing900(), breaking({ asked: ASKED.referenced })), `${SHOP}#900`],
  ];

  it.each(cases)("FRESH-01, ATT-18: by %s says so, plainly and by name, with calm only where nothing is in doubt, until a full refresh", async (_by, feed, partial, name, settled = false) => {
    const config = { nextUp: { priority: { field: "Priority" } } };
    const h = await onGh(config);
    expect(problems(h.view, feed)).toBe("");
    partial();
    const view = await h.refresh(feed);
    expect(view.feeds[feed].error).toBeNull();
    expect(problems(view, feed)).toContain(name);
    expect(problems(view, feed)).not.toContain(TIMEOUT);
    const calm = (of: AttentionView) => (feed === "live" ? isClear({ ...of, doing: [] }) : historyClear({ ...of, history: [] }, 0));
    expect(calm(view)).toBe(settled);
    const saved = JSON.parse(JSON.stringify(h.saved.at(-1)));
    const restarted = async (state: object) => {
      const silent = harness({ refreshMinutes: 600 }, { gitHub: {}, state });
      for (const feed of ["live", "history"] as const) silent.github.hold(feed);
      await silent.start();
      return now(silent.service);
    };
    expect(calm(await restarted(saved))).toBe(settled);
    // As saved before it was known whether anything is in doubt.
    const old = await restarted({ ...saved, [feed]: { ...saved[feed], partly: saved[feed].partly.map(({ text }: { text: string }) => text) } });
    expect([calm(old), problems(old, feed)]).toEqual([false, problems(view, feed)]);
    // Still so after a restart, and beside a later failure, as the list is the same.
    const again = harness({ refreshMinutes: 600 }, { gitHub: { down: { live: "down", history: "down" } }, state: saved });
    await again.start();
    expect(problems(await now(again.service), feed)).toContain(name);
    again.jump(MINUTE);
    expect(problems(await again.service.get(feed), feed)).toMatch(new RegExp(`^down .*${name}`));
    breaking();
    expect(problems(await h.refresh(feed), feed)).toBe("");
  });

  it("FRESH-01, HIS-07: what's hidden from me isn't said", async () => {
    site.repo("secret/app", { saml: true });
    site.pr(13, { repo: "secret/app", author: "bob", reviewRequests: [{ reviewer: "me" }] });
    handed();
    breaking({ of: pull(3), type: "FORBIDDEN", message: SAML, asked: ASKED.hands });
    expect(problems((await onGh()).view)).toBe("");
  });
});

describe("an answer with an error", () => {
  const lists = Object.entries({ mine: [1, 2], reviews: [11, 12], assigned: [21, 22], merged: [31, 32] });
  // Gone from GitHub.
  const remove = (record: object) => {
    site.prs = site.prs.filter((one) => one !== record);
    site.issues = site.issues.filter((one) => one !== record);
  };

  it.each(lists)("FRESH-01: one that leaves out of %s what it doesn't say fails the refresh, as it may be any of what's missing, and the last list stays", async (list, all) => {
    const h = await onGh();
    breaking({ of: FIRST[list](), pathless: true });
    const view = await h.refresh(feedOf(list));
    expectPlain(view.feeds[feedOf(list)].error, TIMEOUT);
    expect(listed(view, list)).toEqual(all);
  });

  it.each(lists)("FRESH-01: one that leaves nothing out of %s doesn't fail it, and what it found shows", async (list, all) => {
    const h = await onGh();
    const [gone, shown] = [FIRST[list](), () => [...site.prs, ...site.issues].find(({ number }) => number === all[1])!];
    remove(gone);
    const errors: Break[] = [
      { asked: ASKED[list] },
      { asked: ASKED[list], type: "RESOURCE_LIMITS_EXCEEDED", message: "limits" },
      { of: shown(), kept: true, type: "INSUFFICIENT_SCOPES", message: "scopes" },
      { of: shown(), kept: true },
    ];
    for (const error of errors) {
      breaking(error);
      const view = await h.refresh(feedOf(list));
      expect(view.feeds[feedOf(list)].error).toBeNull();
      expect(listed(view, list)).toEqual(all.slice(1));
    }
  });

  it.each(lists)("FRESH-01: one of %s that's gone is left out, and the rest is shown", async (list, all) => {
    const h = await onGh();
    breaking({ of: FIRST[list](), type: "NOT_FOUND", message: "gone" });
    const view = await h.refresh(feedOf(list));
    expect(view.feeds[feedOf(list)].error).toBeNull();
    expect(listed(view, list)).toEqual(all.slice(1));
  });

  it("FRESH-01: what's hidden is left out beside one that doesn't say where, which is all that's said", async () => {
    breaking({ of: pull(11), type: "FORBIDDEN", message: SAML }, { asked: ASKED.reviews });
    const { view } = await onGh();
    expect([view.feeds.live.error, listed(view, "reviews")]).toEqual([null, [12]]);
  });

  it("FRESH-01: something in an item that isn't there fails the refresh, unlike the item", async () => {
    breaking({ of: pull(1), at: "mergeable", type: "NOT_FOUND", message: "gone" });
    expect((await onGh()).view.feeds.live.error).toBeTruthy();
  });

  it("FRESH-01: a gh that fails with pages of text says a line", async () => {
    const h = await onGh();
    breaking({ asked: ASKED.mine, whole: true, message: `Down.\n${"more ".repeat(500)}` });
    expect((await h.refresh()).feeds.live.error).toBe("Down.");
    breaking({ asked: ASKED.mine, whole: true, message: "long ".repeat(500) });
    expect((await h.refresh()).feeds.live.error!.length).toBeLessThanOrEqual(200);
  });

  it("FRESH-01, HIS-01, GH-01: a partly updated History is tried again after 5 minutes, at most three times a day, until it's whole", async () => {
    breaking({ asked: ASKED.merged });
    const asks = () => site.requests.filter(ASKED.merged).length;
    const h = await onGh({ refreshMinutes: 60 * 24 * 7 });
    const opened = async (minutes: number) => (h.jump(minutes * MINUTE), await h.service.get(), await settle());
    await opened(4);
    expect(asks()).toBeLessThanOrEqual(1);
    for (let times = 0; times < 20; times++) await opened(6);
    expect(asks()).toBeGreaterThan(2);
    expect(asks()).toBeLessThanOrEqual(4);
    await opened(60 * 24);
    breaking();
    const before = asks();
    for (let times = 0; times < 5; times++) await opened(6);
    expect(asks() - before).toBeLessThanOrEqual(1);
    expect((await now(h.service)).feeds.history.problems).toBeUndefined();
  });

  it("FRESH-01: a list hidden whole fails the refresh, saying so", async () => {
    const h = await onGh();
    breaking({ field: "search", asked: ASKED.reviews, type: "FORBIDDEN", message: SAML });
    const view = await h.refresh();
    expectPlain(view.feeds.live.error, SAML);
    expect(listed(view, "reviews")).toEqual([11, 12]);
  });

  // Each list's first item, with something of each kind that may be null.
  function filled() {
    pull(1).threads = [site.thread([site.comment("alice", "Why?")])];
    pull(1).reviewRequests = [{ reviewer: "bob" }];
    Object.assign(issue(21), { labels: ["l"], fields: { Priority: "P1" }, type: "Bug" });
    pull(31).labels = ["l"];
  }

  it.each([
    ["mine", ["author", "title", "body", "reviewRequests.nodes.0.requestedReviewer", "reviewThreads.nodes.0.opener", "reviewThreads.nodes.0.opener.nodes.0"]],
    ["reviews", ["author", "mergeable", "reviewDecision", "commits.nodes.0.commit.statusCheckRollup"]],
    ["assigned", ["title", "issueFieldValues", "issueFieldValues.nodes", "issueFieldValues.nodes.0", "issueType", "labels.nodes", "labels.nodes.0", "closedByPullRequestsReferences"]],
    ["merged", ["mergedBy", "body", "labels.nodes"]],
  ])("FRESH-01: one that nulls what decides nothing in %s shows the rest, partly updated", async (list, places) => {
    filled();
    for (const place of places) {
      breaking({ of: FIRST[list](), at: place, asked: ASKED[list] });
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
    filled();
    // One that mentions me, one of my own nobody answered, and one of mine bob closed.
    const first: Record<string, () => object> = {
      ...FIRST,
      mentions: () => site.issue(41, { body: "@me have a look" }),
      opened: () => site.issue(42, { author: "me" }),
      ended: () => (site.closed(site.pr(43), "bob", { when: at(-MINUTE) }), pull(43)),
    };
    const of = first[list]();
    const h = await onGh();
    for (const place of places.split(" ")) {
      breaking({ of, at: place });
      const { error } = (await h.refresh(feedOf(list))).feeds[feedOf(list)];
      expect([place, error]).toEqual([place, expect.stringContaining("left something out")]);
    }
  });

  it("PRS-04, PRS-12: one that doesn't say where may have taken a review decision, so it isn't taken as undecided", async () => {
    // A repo that requires no review.
    site.pr(6, { decision: null });
    const h = await onGh();
    expect(card(h.view, 6).actions).toContain("merge");
    breaking({ asked: ASKED.mine });
    const view = await h.refresh();
    expect(view.feeds.live.error).toBeNull();
    expect(card(view, 6).actions).toEqual(["request_review"]);
  });

  it("PRS-04: one that leaves out my PR's checks never makes failing CI ready to merge", async () => {
    site.repo(SHOP, { autoMergeAllowed: true });
    const h = await onGh();
    breaking({ of: pull(1), at: "commits" });
    const shown = card(await h.refresh(), 1);
    expect(shown.chips.map(({ text }) => text)).toContain("CI failing");
    expect(shown.actions).not.toContain("merge");
    // One that doesn't say where may come every time, also where it has none: only its Merge goes, and no chip says so.
    site.head(pull(1)).checks = [];
    for (const error of [{}, { type: "RESOURCE_LIMITS_EXCEEDED", message: "limits" }]) {
      breaking({ ...error, asked: ASKED.mine });
      const view = await h.refresh();
      expect(view.feeds.live).toMatchObject({ error: null, problems: [expect.stringContaining(`${SHOP}#1`)] });
      expect([card(view, 1).actions, card(view, 1).chips.map(({ text }) => text)]).toEqual([[], ["approved"]]);
    }
    breaking({ asked: ASKED.mine, type: "INSUFFICIENT_SCOPES" });
    expect(card(await h.refresh(), 1).actions).toContain("merge");
  });

  it("UPS-07, PRS-04: one that leaves out how far my PR is behind costs only its Merge, and no chip says so", async () => {
    site.repo(SHOP, { autoMergeAllowed: true });
    site.pr(5, { decision: "APPROVED" });
    const h = await onGh();
    expect(card(h.view, 5).actions).toContain("merge");
    for (const pathless of [false, true]) {
      breaking({ of: site.repo(SHOP), at: "ref.compare", asked: ASKED.details, pathless });
      const view = await h.refresh();
      expect(view.feeds.live.error).toBeNull();
      expect(card(view, 5).actions).toEqual([]);
      expect(card(view, 5).chips.map(({ text }) => text)).toEqual(["approved"]);
    }
    // A deleted branch isn't a failure, and neither it nor a repository I can't see is in the log.
    vi.mocked(console.error).mockClear();
    breaking({ of: site.repo(SHOP), type: "FORBIDDEN", message: SAML, asked: ASKED.details });
    expect((await h.refresh()).feeds.live.problems).toBeUndefined();
    breaking();
    site.repo(SHOP).deleted = ["branch-5"];
    const view = await h.refresh();
    expect(card(view, 5).actions).toContain("merge");
    expect([view.feeds.live.problems, vi.mocked(console.error).mock.calls]).toEqual([undefined, []]);
  });

  it("FRESH-01: the same one, refresh after refresh, is in the log once", async () => {
    const h = await onGh();
    const lines = () => vi.mocked(console.error).mock.calls.flat().join("\n").split(TIMEOUT).length - 1;
    for (const code of ["A1", "B2", "C3", "D4"]) {
      breaking({ asked: asked("mine", "mergeStates"), message: `${TIMEOUT} Include \`${code}\`.` });
      await h.refresh();
    }
    expect(lines()).toBeLessThanOrEqual(2); // my list's, and the merge states'
    expect(lines()).toBeGreaterThan(0);
  });

  it("PRS-14: one that doesn't say where isn't of the required checks of a PR that has none", async () => {
    const mine = site.pr(5);
    const h = await onGh();
    for (const [checks, saying] of [
      [[], false],
      [[check("build")], true],
    ] as const) {
      site.head(mine).checks = [...checks];
      breaking({ of: site.head(mine), at: "statusCheckRollup", quiet: true, asked: ASKED.details }, { asked: ASKED.details });
      const said = (await h.refresh()).feeds.live.problems?.join() ?? "";
      expect(said.includes("required")).toBe(saying);
    }
  });

  it("PRS-04: checks or a behind count hidden from me are unknown: no Merge, no Auto-merge, no chip, and nothing said", async () => {
    site.repo(SHOP, { autoMergeAllowed: true });
    const mine = site.pr(5, { decision: "APPROVED" });
    const ci = (conclusion: string | null) => void (site.head(mine).checks = [check("build", conclusion)]);
    const hidden = { type: "FORBIDDEN", message: SAML };
    const cases: [() => void, Break, string[]][] = [
      [() => ci(null), { of: site.head(mine), at: "statusCheckRollup", ...hidden, asked: ASKED.mine }, ["approved"]],
      [() => ci("SUCCESS"), { of: site.head(mine), at: "statusCheckRollup", ...hidden, asked: ASKED.details }, ["approved"]],
      [() => ci(null), { of: mine, ...hidden, asked: ASKED.details }, ["approved", "CI running"]],
      [() => ci("SUCCESS"), { of: site.repo(SHOP), at: "ref", ...hidden, asked: ASKED.details }, ["approved"]],
    ];
    const h = await onGh();
    for (const [checks, hiding, chips] of cases) {
      checks();
      breaking(hiding);
      const view = await h.refresh();
      expect([card(view, 5).actions, card(view, 5).chips.map(({ text }) => text), view.feeds.live.error, view.feeds.live.problems]).toEqual([[], chips, null, undefined]);
      expect(isClear({ ...view, doing: [] })).toBe(true);
    }
    // Whether each is required alone isn't: every check counts.
    ci("SUCCESS");
    breaking({ of: site.head(mine).checks[0], at: "isRequired", ...hidden, asked: ASKED.details });
    expect(card(await h.refresh(), 5).actions).toContain("merge");
    // One hidden in the details is still where search's checks put it.
    ci("FAILURE");
    breaking({ of: mine, ...hidden, asked: ASKED.details });
    expect(card(await h.refresh(), 5).section).toBe("ci");
  });

  it("PRS-14: one in the rest of the details costs only what it's of", async () => {
    Object.assign(pull(1), { body: "Closes #900", behind: 4 });
    site.issue(900);
    const h = await onGh();
    breaking({ of: site.head(pull(1)).checks[0], asked: ASKED.details }, { of: issue(900), asked: ASKED.details });
    const view = await h.refresh();
    expect(view.feeds.live.error).toBeNull();
    expect(card(view, 1).chips.map(({ text }) => text)).toEqual(expect.arrayContaining(["CI failing", "4 behind main"]));
  });

  it("PRS-13: with more PRs than GitHub works out at once, those whose merge state couldn't be asked stay blocked as search says, partly updated", async () => {
    site.head(pull(1)).checks = [check("build")];
    for (const number of [2, 3, 4, 5, 6]) site.pr(number);
    for (const one of site.prs.filter(({ state, author }) => state === "OPEN" && author === "me")) one.decision = "APPROVED";
    breaking({ asked: ASKED.mergeStates, whole: true });
    const { view } = await onGh();
    expect(view.waiting.flatMap(({ items }) => items.map(({ number }) => number)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(view.feeds.live.problems?.join()).toContain(`${SHOP}#1`);
  });

  describe("with projects", () => {
    const plan = () => {
      const board = site.board("Plan");
      issue(21).items = [{ board: board.id }];
    };
    const boardsOf = (view: AttentionView) => view.projects.map(({ title }) => title);

    it("NXT-12: one about boards costs no issue, even where GitHub leaves out the issue with them", async () => {
      breaking({ of: issue(21), beneath: ["projectItems"], asked: ASKED.withProjects });
      const { view } = await onGh();
      expect(view.feeds.live.error).toBeNull();
      expect(listed(view, "assigned")).toEqual([21, 22]);
    });

    it.each<[string, Break, string[]]>([
      ["beside all of them", { at: "labels" }, ["Plan"]],
      ["that leaves one out", {}, []],
      ["that leaves them all out", { field: "search", pathless: true }, []],
    ])("NXT-12: one about the issues, %s, never turns projects off", async (_how, how, read) => {
      plan();
      breaking({ ...(how.field ? {} : { of: issue(21) }), ...how, asked: (request) => ASKED.assigned(request) && ASKED.withProjects(request) });
      const h = await onGh();
      expect(boardsOf(h.view)).toEqual(read);
      expect(await h.service.projectsAccess()).toMatchObject({ state: "on" });
      // The next refresh reads them.
      breaking();
      expect(boardsOf(await h.refresh())).toEqual(["Plan"]);
    });

    it.each([
      ["of something else", TIMEOUT, "on"],
      ["of the scope", SCOPE, "missing"],
    ])("NXT-12: an answer without data, because %s, turns projects off only if it's about them", async (_why, message, state) => {
      breaking({ asked: ASKED.withProjects, whole: true, message });
      const h = await onGh();
      expect(listed(h.view, "assigned")).toEqual([21, 22]);
      expect(await h.service.projectsAccess()).toMatchObject({ state });
    });

    it("NXT-12: a board that takes its issue along doesn't turn projects off when something else leaves out another", async () => {
      breaking({ of: issue(22), beneath: ["projectItems"], type: "FORBIDDEN", message: SAML, asked: ASKED.withProjects }, { of: issue(21), asked: ASKED.withProjects });
      expect(await (await onGh()).service.projectsAccess()).toMatchObject({ state: "on" });
    });

    it("NXT-12, FRESH-01: one about an issue itself is asked again without, and fails the refresh if it's still there", async () => {
      const h = await onGh();
      h.jump(60 * MINUTE); // the probe is asked again
      breaking({ of: issue(21), asked: ASKED.withProjects });
      expect(listed(await h.refresh(), "assigned")).toEqual([21, 22]);
      breaking({ of: issue(21), asked: ASKED.assigned });
      const view = await h.refresh();
      expectPlain(view.feeds.live.error, TIMEOUT);
      expect(listed(view, "assigned")).toEqual([21, 22]);
    });
  });
});
