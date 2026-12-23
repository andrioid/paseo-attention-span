import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AttentionView, Item } from "../../shared/attention";
import { app, card } from "../../client/test-app";
import { closeQuestion, mainAction } from "../../shared/item-view";
import * as rpc from "../../shared/rpc";
import { at, harness, MINUTE, now, plugin, settle } from "../test-harness";
import { gitHub, pr, SECONDARY, SHOP } from "./fake";
import { gitHubOnGh } from "./source";

// What only GitHub does, from what gh answers: its waits, projects, closing keywords, tags, checks and reviews.

let gh = gitHub();
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), spawn: (_command: string, args: string[]) => gh.spawn(args) }));
beforeEach(() => void ((gh = gitHub()), vi.spyOn(console, "error").mockImplementation(() => {})));
afterEach(() => void vi.restoreAllMocks());

const url = (number: number) => `https://github.com/${SHOP}/issues/${number}`;
const issue = (number: number) => ({ number, title: `Issue ${number}`, url: url(number), state: "OPEN", repository: { nameWithOwner: SHOP } });
const cards = (view: AttentionView): Item[] => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
async function shown(config: Record<string, unknown> = {}) {
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: (clock) => [gitHubOnGh(clock)] });
  await h.start();
  return { ...h, source: h.service.sourceAt("github.com"), view: await now(h.service) };
}

it("GH-01: a tap's later request isn't sent once GitHub asks to wait while its first is under way, as a 403 secondary limit", async () => {
  gh.site.search = { mine: [pr(1, { isDraft: true })] };
  const h = await shown();
  let release = () => {};
  gh.site.held = new Promise((resolve) => (release = resolve));
  const closing = h.source.close!(cards(h.view)[0].target, "Stale");
  await settle();
  gh.site.limited = SECONDARY;
  expect((await (h.jump(1000), h.service.get("live"))).feeds.live.error).toMatch(/takes no requests/);
  gh.site.limited = null;
  release();
  await expect(closing).rejects.toThrow(/takes no requests/);
  expect(gh.site.wrote.map(({ name }) => name)).toEqual(["addComment"]);
});

it("PRS-16, ATT-14: a PR closed on GitHub can be reopened, so Close doesn't warn it can't be undone", async () => {
  gh.site.search = { mine: [pr(1)] };
  const h = await shown();
  const [item] = cards(h.view);
  expect(closeQuestion(item, h.view).text).not.toMatch(/can't be undone/);
  await h.source.close!(item.target);
  await h.source.reopen!(item.target);
  expect(gh.site.wrote.map(({ name }) => name)).toEqual(["closePullRequest", "reopenPullRequest"]);
});

it("GH-01, SET-01: who gh said is signed in stays signed in while GitHub asks to wait", async () => {
  const h = await shown();
  const signedIn = async () => (await h.service.hosts()).map(({ status }) => [status?.login, status?.error]);
  expect(await signedIn()).toEqual([["me", null]]);
  gh.site.limited = "API rate limit exceeded for user ID 1.";
  expect((await (h.jump(1000), h.service.get("live"))).feeds.live.error).toMatch(/takes no requests/);
  expect(await signedIn()).toEqual([["me", null]]);
});

it("PRS-04: Merge after a push since I saw it is refused, and the card stays; once the push is seen, it merges", async () => {
  gh.site.search = { mine: [pr(1)] };
  gh.site.lookup[`m:${SHOP}#1`] = { pullRequest: { mergeStateStatus: "CLEAN" } };
  const h = await shown();
  const merge = ({ key, target }: Item) => h.service.act(key, () => h.source.merge!(target), null, target);
  gh.site.search = { mine: [pr(1, { headRefOid: "pushed" })] };
  await expect(merge(cards(h.view)[0])).rejects.toThrow(/modified/);
  const view = await (h.jump(MINUTE), h.service.get("live"));
  expect(cards(view).map(({ number }) => number)).toEqual([1]);
  await merge(cards(view)[0]);
});

it("PRS-04, SAFE-01: GitHub requires a stack merge, so it asks before including lower PRs and only clears the card once merged", async () => {
  gh.site.search = { mine: [pr(1, { reviewDecision: "APPROVED" })] };
  gh.site.lookup[`m:${SHOP}#1`] = { pullRequest: { mergeStateStatus: "CLEAN" } };
  gh.site.refuse = "This pull request is part of a stack and must be merged using the asynchronous merge REST API.";
  const server = await plugin({ adapters: [gitHubOnGh(Date.now)] });
  const view = await server.ask<AttentionView>(rpc.getAttention.name, { refresh: "live" });
  const [{ key, target }] = cards(view);
  expect(await server.ask(rpc.mergePullRequest.name, { key, target })).toBe("confirmStack");
  expect(gh.site.ran.some((line) => line.includes("merge-async"))).toBe(false);

  const path = `repos/${SHOP}/pulls/1/merge-async`;
  gh.site.commands[`api --method PUT ${path}`] = { status: "pending", details: { uuid: "job" } };
  gh.site.commands[`api ${path}/job`] = { status: "merged" };
  const after = await server.ask<AttentionView>(rpc.mergePullRequest.name, { key, target, includeDownstack: true });
  expect(cards(after).map(({ number }) => number)).not.toContain(1);
});

it("PRS-04: while a stack merge is pending the PR stays, and retrying follows the merge GitHub already started", async () => {
  gh.site.search = { mine: [pr(1, { reviewDecision: "APPROVED" })] };
  const path = `repos/${SHOP}/pulls/1/merge-async`;
  const pending = { status: "pending", details: { uuid: "existing" } };
  gh.site.commands[`api --method PUT ${path}`] = pending;
  gh.site.commands[`api ${path}/existing`] = pending;
  const a = await app({ gitHubAdapter: gitHubOnGh(Date.now) });
  const merge = () => a.tap(() => a.actions.itemActions(a.view(), a.sessions()).confirm(card(a.view(), 1)!, "mergeStack"));
  await merge();
  expect(card(a.view(), 1)).toBeDefined();
  expect(a.said()).toContainEqual(expect.stringMatching(/still merging PR 1/));
  gh.site.pendingMerge = "existing";
  gh.site.commands[`api ${path}/existing`] = { status: "merged" };
  await merge();
  expect(card(a.view(), 1)).toBeUndefined();
  expect(a.said()).toContain("PR 1 merged");
}, 15000);

it("PRS-04: a queued PR stays on its card and says it is in the queue", async () => {
  gh.site.search = { mine: [pr(1, { reviewDecision: "APPROVED" })] };
  gh.site.commands[`api --method PUT repos/${SHOP}/pulls/1/merge-async`] = { status: "enqueued" };
  const a = await app({ gitHubAdapter: gitHubOnGh(Date.now) });
  await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).confirm(card(a.view(), 1)!, "mergeStack"));
  expect(card(a.view(), 1)).toBeDefined();
  expect(a.said()).toContainEqual(expect.stringMatching(/PR 1 .*merge queue/));
});

it("PRS-04: behind its base, my approved PR shows Merge; Update branch only where GitHub wants it up to date first", async () => {
  gh.site.search = { mine: [pr(1, { reviewDecision: "APPROVED" }), pr(2, { reviewDecision: "APPROVED" })] };
  for (const n of [1, 2]) {
    gh.site.lookup[`c:${SHOP}#branch-${n}`] = { ref: { compare: { behindBy: 3 } } };
    gh.site.lookup[`r:${SHOP}#${n}`] = { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] } } };
  }
  gh.site.lookup[`m:${SHOP}#1`] = { pullRequest: { mergeStateStatus: "CLEAN" } };
  gh.site.lookup[`m:${SHOP}#2`] = { pullRequest: { mergeStateStatus: "BEHIND" } };
  const { view } = await shown();
  expect(cards(view).map((item) => [item.number, mainAction(item), item.chips.map(({ text }) => text)])).toEqual([
    [1, "merge", expect.arrayContaining(["CI passed", "3 behind main"])],
    [2, "update", expect.not.arrayContaining(["CI passed"])],
  ]);
});

it("PRS-03, PRS-12: unasked, it needs a reviewer where GitHub says a review is required; where GitHub has no review decision, it's ready to merge", async () => {
  gh.site.search = { mine: [pr(1, { reviewDecision: "REVIEW_REQUIRED" }), pr(2)] };
  gh.site.lookup[`m:${SHOP}#1`] = { pullRequest: { mergeStateStatus: "BLOCKED" } };
  gh.site.lookup[`m:${SHOP}#2`] = { pullRequest: { mergeStateStatus: "CLEAN" } };
  const { view } = await shown();
  expect(cards(view).map(({ number, section, actions }) => [number, section, actions[0]])).toEqual([
    [2, "ready", "merge"],
    [1, "needs_reviewer", "request_review"],
  ]);
});

it("NXT-16: Next up's unclaimed issues come from where my work shows, only the sources listed, or nowhere, as chosen; none listed suggests none", async () => {
  gh.site.search = { unclaimed: [{ ...issue(7), createdAt: "2026-11-01T00:00:00Z", issueType: null, issueFieldValues: { nodes: [] }, projectItems: { nodes: [] } }] };
  const unclaimed = async (nextUp: object) => (await shown({ repos: [SHOP], nextUp })).view.unclaimed.map((one) => one.number);
  expect(await unclaimed({ mode: "coverage" })).toEqual([7]);
  expect(await unclaimed({ mode: "listed" })).toEqual([]);
  expect(await unclaimed({ mode: "listed", repos: [SHOP] })).toEqual([7]);
  expect(await unclaimed({ mode: "off", repos: [SHOP] })).toEqual([]);
});

it("NXT-12: without read:project Next up still lists, and Settings is told it's missing; once allowed, each issue says where it is on its boards", async () => {
  const board = { nodes: [{ project: { id: "P1", title: "Roadmap", closed: false }, status: { name: "In progress", color: "BLUE" } }] };
  gh.site.search = { unclaimed: [{ ...issue(7), createdAt: "2026-11-01T00:00:00Z", issueType: null, issueFieldValues: { nodes: [] }, projectItems: board }] };
  const h = await shown({ nextUp: { repos: [SHOP] } });
  expect([h.view.unclaimed.map((one) => [one.number, one.projects]), (await h.source.projectsAccess!(false)).state]).toEqual([[[7, undefined]], "missing"]);
  gh.site.projects = true;
  expect((await h.source.projectsAccess!(true)).state).toBe("on");
  const view = await (h.jump(MINUTE), h.service.get("live"));
  expect(view.unclaimed[0].projects).toEqual([{ id: "P1", title: "Roadmap", status: "In progress", color: "BLUE" }]);
});

it("ATT-03: my PR goes under the issue its description closes by GitHub's keywords, not one it only mentions", async () => {
  gh.site.search = { mine: [pr(1, { body: "Fixes #12" }), pr(2, { body: "See #13" })] };
  Object.assign(gh.site.lookup, { [`i:${SHOP}#12`]: { issueOrPullRequest: issue(12) }, [`i:${SHOP}#13`]: { issueOrPullRequest: issue(13) } });
  const { view } = await shown();
  expect(cards(view).map((card) => [card.number, card.kind, card.children.map((child) => child.number)])).toEqual(
    expect.arrayContaining([
      [12, "issue", [1]],
      [2, "pr", []],
    ]),
  );
});

it("MEN-04, WAI-02: a mention of my team isn't mine; my issue waits on whom I tagged, not on a bot", async () => {
  const me = { __typename: "User", login: "me" };
  const tag = (login: string, more = "") => `<a class="user-mention" ${more} href="/${login}">@${login}</a>`;
  const thread = (number: number, body: string, bodyHTML: string) => ({
    ...issue(number),
    __typename: "Issue",
    createdAt: "2026-11-13T00:00:00Z",
    author: me,
    body,
    bodyHTML,
    comments: { nodes: [] },
  });
  gh.site.search = {
    mentions: [{ ...thread(3, "@acme/frontend which one?", ""), author: { login: "alice" } }],
    opened: [thread(4, "@alice @dependabot can you look?", `${tag("alice")} ${tag("dependabot", 'data-hovercard-type="organization"')} can you look?`)],
  };
  const { view } = await shown();
  expect([cards(view).some((card) => card.number === 3), view.waiting.map(({ who, items }) => [who?.login, items.map((one) => one.number)])]).toEqual([false, [["alice", [4]]]]);
});

it("PRS-09, SES-04: of failing checks, the sheet says which failed and whether they were rerun; Rerun reruns only failed jobs; Fix is given their failed logs", async () => {
  const contexts = [
    { __typename: "CheckRun", name: "test", conclusion: "FAILURE", checkSuite: { workflowRun: { databaseId: 9 } } },
    { __typename: "CheckRun", name: "lint", conclusion: "SUCCESS", checkSuite: { workflowRun: { databaseId: 9 } } },
  ];
  gh.site.search = { mine: [pr(1, { commits: { nodes: [{ commit: { committedDate: "2026-11-13T00:00:00Z", statusCheckRollup: { state: "FAILURE" } } }] } })] };
  gh.site.lookup[`p:${SHOP}#1`] = {
    pullRequest: { number: 1, additions: 1, deletions: 1, changedFiles: 1, commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] } },
  };
  Object.assign(gh.site.commands, {
    [`api repos/${SHOP}/actions/runs/9`]: "2\n",
    "pr checks": [
      { name: "test", bucket: "fail", link: `https://github.com/${SHOP}/actions/runs/9/job/1` },
      { name: "lint", bucket: "pass", link: "" },
    ],
    "run view 9": "test.ts:3 expected 2, got 3",
  });
  const h = await shown();
  const { target } = cards(h.view)[0];
  const details = await h.source.itemDetails({ kind: "pr", repo: SHOP, number: 1 }, target, true);
  expect(details.failing).toEqual([{ pr: 1, checks: [{ name: "test", rerunnable: true }], runs: [{ id: 9, attempt: 2 }] }]);
  await h.source.rerunFailed!(target, details.failing);
  expect(gh.site.ran.filter((ran) => ran.startsWith("run rerun"))).toEqual([`run rerun 9 --failed --repo ${SHOP}`]);
  expect(await h.source.sessionContext("fix", target)).toMatchObject({
    checks: { failed: [{ name: "test" }], logs: [{ text: "test.ts:3 expected 2, got 3" }] },
  });
});

it("SES-01, SES-04: Fix my PR is told its failing checks, unresolved threads and description", async () => {
  const thread = { isResolved: false, path: "src/tax.ts", line: 3, comments: { totalCount: 1, nodes: [{ author: { login: "alice" }, body: "Round half up" }] } };
  gh.site.lookup["CHANGES_REQUESTED, COMMENTED]"] = { repository: { pullRequest: { reviews: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 1, nodes: [thread] } } } };
  Object.assign(gh.site.commands, { "pr checks": [{ name: "test", bucket: "fail", link: "" }], "pr view": { body: "Adds tax rounding", comments: [] } });
  const server = await plugin({ adapters: [gitHubOnGh(Date.now)] });
  const target = { kind: "pr", repo: SHOP, number: 1, title: "PR 1", url: `https://github.com/${SHOP}/pull/1` };
  const { context } = await server.ask<{ context: string }>(rpc.sessionContext.name, { kind: "fixPr", target });
  expect(["- test", "src/tax.ts:3", "@alice: Round half up", "Adds tax rounding"].filter((said) => !context.includes(said))).toEqual([]);
});

it("REV-02: Review again starts from the commit I last reviewed, my last words, and where the head is now", async () => {
  const bob = { __typename: "User", login: "bob" };
  const mine = { author: { login: "me" }, state: "CHANGES_REQUESTED", submittedAt: "2026-11-10T00:00:00Z", commit: { oid: "old" } };
  gh.site.search = { reviews: [pr(5, { author: bob, headRefOid: "new", reviewRequests: { nodes: [{ requestedReviewer: { __typename: "User", login: "me" } }] }, latestReviews: { nodes: [mine] } })] };
  const reviews = [
    { ...mine, body: "Rename it" },
    { author: { login: "bob" }, state: "COMMENTED", body: "Done", submittedAt: "2026-11-11T00:00:00Z", commit: { oid: "new" } },
  ];
  gh.site.commands["pr view"] = { body: "", comments: [] };
  gh.site.lookup["reviews(last"] = { repository: { pullRequest: { url: "u", baseRefName: "main", headRefOid: "new", reviews: { nodes: reviews }, reviewThreads: { totalCount: 0, nodes: [] } } } };
  const h = await shown();
  const { target } = cards(h.view)[0];
  expect(await h.source.sessionContext("review", target)).toMatchObject({ again: [{ reviewed: "old", head: "new", reviews: [{ state: "changes_requested", body: "Rename it" }] }] });
});

it("WAI-05: each reviewer’s wait starts with their own request", async () => {
  const nodes = ["alice", "bob"].map((login) => ({ requestedReviewer: { __typename: "User", login } }));
  gh.site.search = {
    mine: [
      pr(1, {
        reviewRequests: { nodes },
        reviewEvents: {
          nodes: [
            { ...nodes[0], createdAt: at(-60 * MINUTE) },
            { ...nodes[1], createdAt: at(-5 * MINUTE) },
          ],
        },
      }),
    ],
  };
  const { view } = await shown();
  expect(cards(view)[0].waitingOn).toMatchObject([
    { login: "alice", since: at(-60 * MINUTE) },
    { login: "bob", since: at(-5 * MINUTE) },
  ]);
});
