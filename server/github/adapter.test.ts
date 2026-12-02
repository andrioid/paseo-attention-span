import { describe, expect, it } from "vitest";
import { projectFilterIds } from "../../shared/attention";
import { AttentionConfig } from "../../shared/config";
import * as classifier from "../classify";
import { alice, bob, bot, builders, me, REPO } from "./builders";
import { hands, historyData, liveData, reopening } from "./adapter";
import { mergeUnclaimed } from "./queries";
import type { AssignmentSubject, ClosedIssue, Details, EndedPullRequest, HistoryResult } from "./types";

// GitHub's answers as Attention Span's models, seen where the classifier shows them: what only GitHub's adapter decides.

const NOW = new Date("2026-10-28T12:00:00Z");
const config = AttentionConfig.parse({ orgs: ["acme"] });
const { daysAgo, pr, comment, mention, issue, pickable, search } = builders(NOW);
const key = (n: number) => `${REPO}#${n}`;
const chips = (item: { chips: { text: string }[] }) => item.chips.map((chip) => chip.text);

function run(parts: Parameters<typeof search>[0], { config: given, behind = {}, ...details }: { config?: AttentionConfig; behind?: Details["behind"] } & Partial<Omit<Details, "behind">> = {}) {
  const all = { behind, fieldOptions: {}, fieldColors: {}, projectStatuses: {}, issues: {}, checks: {}, mergeState: {}, ...details };
  return classifier.classify({ data: liveData(search(parts), all), config: given ?? config, now: NOW });
}
const classifyHistory = (data: HistoryResult) => classifier.classifyHistory(historyData(data));

describe("pull requests", () => {
  it("REV-01, ATT-19: one asking for my review is its author's, with their picture", () => {
    const [item] = run({ reviews: [pr(9, { author: alice })] }).items;
    expect(item).toMatchObject({ section: "review", person: { login: "alice", avatarUrl: alice.avatarUrl, role: "author" } });
  });

  it("WAI-01, PRS-12: a team asked to review, which GitHub names by its org and slug, is waited on by that name and its picture", () => {
    const team = { __typename: "Team", combinedSlug: "acme/frontend", avatarUrl: "https://avatars.githubusercontent.com/t/9919?v=4" };
    const [item] = run({ mine: [pr(1, { reviewRequests: { nodes: [{ requestedReviewer: team }] } })] }).items;
    expect(item).toMatchObject({ section: "wait_review", waitingOn: [{ login: "acme/frontend", avatarUrl: team.avatarUrl, team: true }] });
  });

  it("PRS-01, PRS-03: a check that errored fails; with no checks at all, CI passed", () => {
    expect(chips(run({ mine: [pr(2, {}, "ERROR")] }).items[0])).toContain("CI failing");
    const bare = pr(1, { reviewDecision: "APPROVED" });
    bare.commits.nodes[0].commit.statusCheckRollup = null;
    expect(chips(run({ mine: [bare] }, { behind: { [key(1)]: 0 } }).items[0])).toEqual(["approved", "CI passed"]);
  });

  it("PRS-13: the merge state asked a few PRs at a time beats search's, which says BLOCKED for all once there are more", () => {
    const approved = pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" });
    expect(run({ mine: [approved] }, { mergeState: { [key(1)]: "CLEAN" } }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
    expect(run({ mine: [pr(1, { mergeStateStatus: "CLEAN" })] }, { mergeState: { [key(1)]: "BLOCKED" } }).items[0].actions).toEqual(["request_review"]);
  });

  it("PRS-13: UNKNOWN or missing merge state decides nothing", () => {
    expect(run({ mine: [pr(1, { reviewDecision: "APPROVED", mergeStateStatus: "UNKNOWN" })] }).items[0]).toMatchObject({ section: "ready", actions: ["merge"] });
  });

  it("PRS-04: the merge methods are those the repo allows", () => {
    const noSquash = pr(1, { reviewDecision: "APPROVED", repository: { nameWithOwner: REPO, squashMergeAllowed: false, mergeCommitAllowed: true } });
    expect(run({ mine: [noSquash] }).items[0].target.mergeMethod).toBe("merge");
  });

  it("REV-02: any review of mine beside a request asks again, a comment or a dismissed one too; others' don't", () => {
    const mine = (state: string) => ({ nodes: [{ author: me, state, submittedAt: daysAgo(1), commit: { oid: "x" } }] });
    for (const state of ["COMMENTED", "APPROVED", "DISMISSED"]) {
      expect(chips(run({ reviews: [pr(1, { author: alice, latestReviews: mine(state) })] }).items[0])).toEqual(["review again"]);
    }
    const others = { nodes: [{ author: bob, state: "APPROVED", submittedAt: daysAgo(1), commit: { oid: "x" } }] };
    expect(chips(run({ reviews: [pr(1, { author: alice, latestReviews: others })] }).items[0])).toEqual([]);
  });

  it("ATT-03, HIS-01: a description closes an issue by GitHub's keywords, and only mentioning it doesn't", () => {
    const issues = { [key(50)]: { number: 50, title: "Issue 50", url: "https://x/50", repository: { nameWithOwner: REPO } } };
    const attention = run({ mine: [pr(1, { body: "Fixes #50" }), pr(2, { body: "Closes #50" }), pr(3, { body: "Follow-up to #50" })] }, { issues });
    expect(attention.items.map((item) => [item.number, item.children.map((child) => child.number)])).toEqual([
      [50, [1, 2]],
      [3, []],
    ]);
    const repository = { nameWithOwner: REPO };
    const merged = (number: number, body: string) => ({ number, title: "Step", url: "u", body, mergedAt: daysAgo(1), repository, closingIssuesReferences: { nodes: [] } });
    const items = classifyHistory(
      search({
        closed: [{ number: 60, title: "Backups", url: "u", closedAt: daysAgo(1), stateReason: "COMPLETED", repository }],
        merged: [merged(61, "Fixes #60"), merged(62, "Closes #60"), merged(63, "Follow-up to #60")],
      }),
    );
    expect(items.map((item) => [item.number, item.children.map((c) => c.number)])).toEqual([
      [60, [61, 62]],
      [63, []],
    ]);
  });
});

describe("mentions and tags", () => {
  it("MEN-01, MEN-07: the quote is plain text; the 👍 picker keeps the comment's Markdown", () => {
    const body = "> @me earlier\nhey @me can you check [the login flow](https://x/login)? It's **broken**.";
    const [item] = run({ mentions: [mention(80, [comment(alice, body, 3)])] }).items;
    expect(item.person?.snippet).toBe("hey @me can you check the login flow? It's broken.");
    expect(item.person?.comments?.[0].body).toBe(body);
  });

  it("MEN-03: counts mentions in other people's drafts", () => {
    // The mention search doesn't ask whether a PR is a draft; GitHub's node still is one, and must keep counting.
    const draft = { __typename: "PullRequest", isDraft: true } as Partial<Parameters<typeof mention>[2]>;
    expect(run({ mentions: [mention(82, [comment(alice, "early look please @me", 1)], draft)] }).items.map((item) => item.number)).toEqual([82]);
  });

  it("MEN-04: ignores team mentions and quoted mentions", () => {
    expect(run({ mentions: [mention(83, [comment(alice, "@acme/me please look", 1), comment(alice, "> @me said\nok", 1)])] }).items).toEqual([]);
  });

  it("WAI-02: a comment tags whom its HTML links, outside quotes, people with GitHub's picture for them; a bare @name tags nobody", () => {
    const tag = (login: string) => `<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/${login}">@${login}</a>`;
    const team = '<a class="team-mention js-team-mention notranslate" data-hovercard-type="team" href="https://github.com/orgs/acme/teams/frontend">@acme/frontend</a>';
    const html = (body: string) => ({ bodyHTML: body });
    const thread = issue(70, [
      comment(me, "", 5, html(`<p>${tag("carol")} first round</p>`)),
      comment(alice, "", 4),
      comment(me, "> @alice said so\n\n@bob @acme/frontend which shops?", 3, html(`<blockquote><p>${tag("alice")} said so</p></blockquote><p>${tag("bob")} ${team} which shops?</p>`)),
      comment(bot, "labelled", 2.5),
      comment(me, "", 2, html(`<p>${tag("Bob")} ${tag("me")} also ${tag("dave")}?</p>`)),
    ]);
    const [item] = run({ involved: [thread] }).items;
    expect(item.section).toBe("wait_answer");
    expect(item.waitingOn).toEqual([
      { login: "bob", team: false, avatarUrl: "https://github.com/bob.png?size=64", since: daysAgo(3) },
      { login: "acme/frontend", team: true, avatarUrl: undefined, since: daysAgo(3) },
      { login: "dave", team: false, avatarUrl: "https://github.com/dave.png?size=64", since: daysAgo(2) },
    ]);
    const [bare] = run({ involved: [issue(70, [comment(me, "@bob which shops?", 1, { bodyHTML: "<p>@bob which shops?</p>" })])] }).items;
    expect(bare).toMatchObject({ section: "wait_answer", waitingOn: undefined });
  });
});

describe("next up", () => {
  const nextUp = { priority: { field: "Priority" }, effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] }, scope: { field: "Scope" } };
  const priorities = ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"];
  const fieldOptions = { acme: { Priority: priorities } };

  it("NXT-10: only open PRs close an issue", () => {
    const pr = (number: number, state: string) => ({ number, url: `https://github.com/${REPO}/pull/${number}`, state, author: alice });
    const attention = run(
      { unclaimed: [{ ...pickable(1, { Priority: "🏔 P1 High" }), closedByPullRequestsReferences: { nodes: [pr(9, "OPEN"), pr(8, "CLOSED")] } }] },
      { config: AttentionConfig.parse({ nextUp }), fieldOptions },
    );
    expect(attention.unclaimed[0]).toMatchObject({ priorityRank: 1, openPrs: [{ number: 9, author: "alice" }] });
  });

  it("NXT-10: tints priority with the org's colors, whatever the field's case, and with none where the org left them all gray", () => {
    const issues = { unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), pickable(2, { Priority: "🏝 P3 Low" })] };
    const colored = run(issues, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors: { acme: { priority: { "🏔 P1 High": "ORANGE", "🏝 P3 Low": "GRAY" } } } });
    expect(colored.unclaimed.map((issue) => issue.priorityColor)).toEqual(["ORANGE", "GRAY"]);
    const gray = run(issues, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors: { acme: { Priority: { "🏔 P1 High": "GRAY", "🏝 P3 Low": "GRAY" } } } });
    expect(gray.unclaimed.map((issue) => issue.priorityColor)).toEqual([undefined, undefined]);
  });

  it("NXT-10: takes each issue's priority color from its own org, as two orgs may color the same field differently", () => {
    const elsewhere = (number: number) => ({ ...pickable(number, { Priority: "🏔 P1 High" }), repository: { nameWithOwner: "globex/api" } });
    const fieldColors = { acme: { Priority: { "🏔 P1 High": "RED" as const } }, globex: { Priority: { "🏔 P1 High": "GRAY" as const } } };
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), elsewhere(2)] }, { config: AttentionConfig.parse({ nextUp }), fieldOptions, fieldColors });
    const byNumber = Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.priorityColor]));
    // globex colored nothing, so its card falls back on rank rather than taking acme's red.
    expect(byNumber).toEqual({ 1: "RED", 2: undefined });
  });

  it("NXT-02: ranks each issue's priority by its own org's order, as two orgs may order the same field differently", () => {
    const elsewhere = (number: number, priority: string) => ({ ...pickable(number, { Priority: priority }), repository: { nameWithOwner: "globex/api" } });
    // globex lists Low first: its Low is its top priority, and acme's High its second.
    const options = { acme: { Priority: priorities }, globex: { Priority: ["Low", "High"] } };
    const attention = run({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }), elsewhere(2, "Low")] }, { config: AttentionConfig.parse({ nextUp }), fieldOptions: options });
    expect(attention.unclaimed.map((issue) => [issue.number, issue.priorityRank])).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  it("NXT-12: an issue is on its open projects only; one cut short with none open, or not read, is on unknown ones", () => {
    const board = (id: string, title: string, closed = false) => ({ id, title, closed });
    const item = (project: ReturnType<typeof board> | null, status?: string) => ({ project, status: status ? { name: status, color: "BLUE" as const } : null });
    // Ten closed boards, cut short with more to come: whether it's on an open one is unknown.
    const closedTen = Array.from({ length: 10 }, (_, i) => item(board(`P_old${i}`, "Old", true)));
    const attention = run({
      unclaimed: [
        // A board the token can't see (an org's SSO) comes back empty and is left out.
        { ...pickable(1, {}), projectItems: { nodes: [item(board("P_todo", "TODO"), "Todo"), item(board("P_old", "Old", true), "Todo"), item(null), null] } },
        { ...pickable(3, {}), projectItems: { nodes: [], pageInfo: { hasNextPage: false } } },
        pickable(4, {}),
        { ...pickable(5, {}), projectItems: { nodes: closedTen, pageInfo: { hasNextPage: true } } },
      ],
    });
    expect(Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, issue.projects]))).toEqual({
      1: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }],
      3: [],
      4: undefined,
      5: undefined,
    });
    expect(Object.fromEntries(attention.unclaimed.map((issue) => [issue.number, projectFilterIds(issue)]))).toEqual({ 1: ["status:P_todo:Todo"], 3: ["noproject"], 4: [], 5: [] });
  });

  it("NXT-09: lists an issue found by several sources once, under each, and skips forks for my repos", () => {
    const fork = { ...pickable(2, {}), repository: { nameWithOwner: "me/fork", isFork: true } };
    const merged = mergeUnclaimed([
      { source: "org:acme", nodes: [pickable(1, {})] },
      { source: "repo:acme/shop", nodes: [pickable(1, {}), null] },
      { source: "mine", nodes: [fork] },
    ]);
    expect(merged.map((node) => [node.number, node.sources])).toEqual([[1, ["org:acme", "repo:acme/shop"]]]);
    const attention = run({ unclaimed: merged });
    expect(attention.unclaimed[0].sources).toEqual(["org:acme", "repo:acme/shop"]);
  });
});

describe("what others did", () => {
  const ref = { number: 9, title: "Retry webhooks", url: `https://github.com/${REPO}/pull/9`, repository: { nameWithOwner: REPO } };
  const actor = (login: string) => ({ actor: { login } });
  const found = (parts: Parameters<typeof search>[0]) => liveData(search(parts), { behind: {}, fieldOptions: {}, fieldColors: {}, projectStatuses: {}, issues: {}, checks: {}, mergeState: {} });

  it("HIS-07: who merged a PR is its merger, who closed one unmerged its last close's actor, and its branch comes along", () => {
    const ended = (fields: Partial<EndedPullRequest>): EndedPullRequest => ({
      ...ref,
      id: "P1",
      headRefName: "spike",
      merged: true,
      mergedAt: NOW.toISOString(),
      closedAt: NOW.toISOString(),
      mergedBy: { login: "dave" },
      assignees: { nodes: [{ login: "carol" }] },
      timelineItems: { nodes: [actor("alice")] },
      ...fields,
    });
    const closed = ended({ id: "P2", merged: false, mergedAt: null, mergedBy: null, timelineItems: { nodes: [actor("bob"), actor("alice")] } });
    expect(found({ ended: [ended({}), closed] }).ended.map(({ key, by, head, assignees }) => [key, by?.login, head, assignees.map((who) => who.login)])).toEqual([
      [`${REPO}#9`, "dave", "spike", ["carol"]],
      [`${REPO}#9`, "alice", "spike", ["carol"]],
    ]);
    expect(found({ ended: [ended({ merged: false, mergedBy: null, timelineItems: { nodes: [{ actor: null }] } })] }).ended[0].by).toBeNull();
  });

  it("HIS-07: who closed an issue of mine is its last close's actor, and why, as completed or not planned", () => {
    const closed = (stateReason: string | null, ...actors: string[]): ClosedIssue => ({ ...ref, id: "I1", closedAt: NOW.toISOString(), stateReason, timelineItems: { nodes: actors.map(actor) } });
    const { endedIssues } = found({ closedIssues: [closed("COMPLETED", "me", "alice"), closed("NOT_PLANNED", "bob"), closed(null)] });
    expect(endedIssues.map(({ by, reason }) => [by?.login ?? by, reason])).toEqual([
      ["alice", "completed"],
      ["bob", "not_planned"],
      [null, undefined],
    ]);
  });

  it("HIS-07: a lookup says who has it now, and each assignment and unassignment, by whom and of whom, leaving out other events", () => {
    const subject: AssignmentSubject = {
      ...ref,
      __typename: "Issue",
      id: "I1",
      state: "CLOSED",
      assignees: { nodes: [{ login: "carol" }] },
      timelineItems: {
        nodes: [
          { __typename: "AssignedEvent", createdAt: "2026-10-28T07:00:00Z", actor: { login: "dave" }, assignee: { login: "carol" } },
          {},
          { __typename: "UnassignedEvent", createdAt: "2026-10-28T08:00:00Z", actor: null, assignee: { login: "me" } },
          { __typename: "UnassignedEvent", createdAt: "2026-10-28T09:00:00Z", actor: { login: "dave" }, assignee: null },
        ],
      },
    };
    const said = hands(subject);
    expect([said.kind, said.state, said.assignees.map((who) => who.login)]).toEqual(["issue", "closed", ["carol"]]);
    expect(said.events.map(({ kind, at, by, who }) => [kind, at, by?.login ?? by, who?.login ?? who])).toEqual([
      ["assigned", "2026-10-28T07:00:00Z", "dave", "carol"],
      ["unassigned", "2026-10-28T08:00:00Z", null, "me"],
      ["unassigned", "2026-10-28T09:00:00Z", "dave", null],
    ]);
    expect(hands({ ...subject, __typename: "PullRequest", state: "MERGED" })).toMatchObject({ kind: "pr", state: "merged" });
  });

  it("HIS-07: a closed PR looked up is reopened by its last reopening's actor, or not reopened without one", () => {
    const at = "2026-10-28T11:00:00Z";
    const subject = {
      ...ref,
      id: "P1",
      state: "OPEN" as const,
      timelineItems: {
        nodes: [
          { createdAt: "2026-10-27T11:00:00Z", ...actor("me") },
          { createdAt: at, ...actor("bob") },
        ],
      },
    };
    expect(reopening(subject)).toEqual({ id: "P1", title: "Retry webhooks", state: "open", reopened: { by: { host: "github.com", login: "bob", kind: undefined, avatarUrl: undefined }, at } });
    expect(reopening({ ...subject, state: "CLOSED", timelineItems: { nodes: [] } })).toMatchObject({ state: "closed", reopened: null });
  });

  it("ATT-03: a PR comes with its branch, and the issues kept apart from the code its description names", () => {
    const [mine] = found({ mine: [pr(101, { headRefName: "OPS-88-export", body: "Jira: OPS-87, not `OPS-86`" })] }).mine;
    expect([mine.head, mine.describes]).toEqual(["OPS-88-export", ["OPS-87"]]);
  });
});
