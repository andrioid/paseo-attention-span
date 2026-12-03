import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { mockAdapter, mockHost } from "../server/mock/source";
import { itemSessions } from "../shared/attention";
import type { SessionWorkspaceEntry } from "../shared/item-sessions";
import { sheetPlan } from "../shared/item-view";
import type { PaseoAgentEntry } from "../shared/linked-sessions";
import { changeModel, issueModel, paseoAgent, paseoWorkspace, personAt, startedAgent } from "../shared/test-builders";
import { type App, type AppOptions, app, card } from "./test-app";

// Which card a session in Paseo shows on: one Attention Span started, by its item; any other by the PR Paseo linked its
// worktree to, the session beside it, or the branch of a PR of mine that's done [SES-03, SES-08, ATT-22].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (command: string, args: string[]) => {
    if (command !== "gh") throw new Error(`${command} ran`);
    return site.spawn(args);
  },
}));

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const linkedTo = (number: number, repo = "acme/shop") => ({ githubRuntime: { pullRequest: { url: `https://github.com/${repo}/pull/${number}`, number } } });
const pull = (number: number) => site.prs.find((one) => one.number === number)!;

// The app once Paseo has these workspaces and agents, listed.
async function with_(workspaces: SessionWorkspaceEntry[], agents: PaseoAgentEntry[], options: AppOptions = {}) {
  const a = await app(options);
  a.paseo.workspaces.push(...workspaces);
  a.paseo.agents.push(...agents);
  await a.listSessions();
  return a;
}
// The sessions a card's sheet offers, by id, in its order; and the line each opens with.
const on = (a: App, number: number) => itemSessions(a.sessions(), card(a.view(), number)!).map((session) => session.id);
const lines = (a: App, number: number) => {
  const item = card(a.view(), number)!;
  return sheetPlan(item, itemSessions(a.sessions(), item), a.view()).flatMap((step) => (step.kind === "session" ? [`${step.label} (${step.agent.id})`] : []));
};
// Wrap up's rows, with their sessions.
const wrapped = (a: App) => a.wrap().map((row) => `${row.key}: ${row.wrap.sessions.map((session) => session.id).join(",")}`);

// My PRs #90 and #91, and #103 asking for my review.
function threeCards() {
  site.pr(90);
  site.pr(91);
  site.pr(103, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
}
const agent = (id: string, workspaceId: string, fields: Partial<PaseoAgentEntry> = {}) => paseoAgent(id, { workspaceId, updatedAt: "2026-11-02T00:00:00Z", ...fields });
const started = (id: string, key: string, workspaceId: string) => startedAgent(id, key, "fix", { workspaceId });

describe("a session Attention Span didn't start", () => {
  it("SES-08, SES-03: is on the PR Paseo linked its workspace to, of any kind, as a session to continue", async () => {
    threeCards();
    const a = await with_([paseoWorkspace("w1", "b", linkedTo(103)), paseoWorkspace("w2", "b", { workspaceKind: "checkout", ...linkedTo(90) })], [agent("a", "w1"), agent("b", "w2")]);
    expect([on(a, 103), on(a, 90), lines(a, 103)]).toEqual([["a"], ["b"], ["Continue session (a)"]]);
  });

  it("SES-08: a new chat in a session's worktree is on that session's item, unless Paseo linked the worktree to a PR", async () => {
    threeCards();
    const a = await with_(
      [paseoWorkspace("w1", "b"), paseoWorkspace("w2", "b", linkedTo(103))],
      [started("s", "acme/shop#90", "w1"), agent("a", "w1"), started("t", "acme/shop#91", "w2"), agent("b", "w2")],
    );
    expect([on(a, 90).toSorted(), on(a, 103), on(a, 91)]).toEqual([["a", "s"], ["b"], ["t"]]);
  });

  it("SES-08: never passes an item on in a main or local checkout, or a worktree with sessions for two items; counts one item once whatever its case", async () => {
    threeCards();
    const a = await with_(
      [paseoWorkspace("w1", "b", { workspaceKind: "checkout" }), paseoWorkspace("w2", "b", { workspaceKind: "local_checkout" }), paseoWorkspace("w3", "b"), paseoWorkspace("w4", "b")],
      [
        started("s1", "acme/shop#90", "w1"),
        agent("a1", "w1"),
        started("s2", "acme/shop#90", "w2"),
        agent("a2", "w2"),
        started("s3", "acme/shop#90", "w3"),
        started("t3", "acme/shop#91", "w3"),
        agent("a3", "w3"),
        started("s4", "acme/shop#91", "w4"),
        started("t4", "Acme/Shop#91", "w4"),
        agent("a4", "w4"),
      ],
    );
    expect([on(a, 90).toSorted(), on(a, 91).toSorted()]).toEqual([
      ["s1", "s2", "s3"],
      ["a4", "s4", "t3", "t4"],
    ]);
  });

  it("SES-08: isn't shown in a workspace of no item, nor archived, nor in a workspace being archived, nor when another agent started it", async () => {
    threeCards();
    const a = await with_(
      [paseoWorkspace("w1", "b", linkedTo(103)), paseoWorkspace("w2", "b", { ...linkedTo(103), archivingAt: "2026-11-02" }), paseoWorkspace("w9", "b")],
      [agent("a", "w1", { archivedAt: "2026-11-02" }), agent("b", "w2"), agent("c", "w1", { labels: { "paseo.parent-agent-id": "x" } }), agent("d", "w9")],
    );
    expect([on(a, 103), a.sessions()]).toEqual([[], []]);
  });

  it("SES-08: a session Attention Span started keeps its own item, wherever its worktree is linked", async () => {
    threeCards();
    const a = await with_([paseoWorkspace("w1", "b", linkedTo(103))], [started("s", "acme/shop#90", "w1")]);
    expect([on(a, 90), on(a, 103)]).toEqual([["s"], []]);
  });

  it("SES-08, SES-03: a PR's outside session shows on the issue it's under, as one to continue", async () => {
    site.issue(90, { assignees: ["me"] });
    site.pr(103, { closes: [90] });
    const a = await with_([paseoWorkspace("w1", "b", linkedTo(103))], [agent("a", "w1")]);
    expect([on(a, 90), lines(a, 90)]).toEqual([["a"], ["Continue session (a)"]]);
  });

  it.each([
    ["https://github.com/acme/shop/pull/103/files", "acme/shop#103"],
    ["https://github.com/acme/shop/pull/90", "acme/shop#90"],
    ["https://github.com/acme/shop/issues/90", null],
    ["https://gitlab.com/acme/shop/pull/90", null],
    ["https://git.example.com/group/app/-/merge_requests/12", "git.example.com/group/app!12"],
    ["https://git.example.com:8443/Group/sub/team/my.app/-/merge_requests/12/diffs#note_3", "git.example.com/Group/sub/team/my.app!12"],
    ["http://Git.Example.com:8443/group/app/-/merge_requests/12?tab=commits", "git.example.com/group/app!12"],
    ["https://git.example.com/group/app/-/issues/12", null],
    ["https://git.example.com/group/app/-/merge_requests", null],
    ["https://git.example.com/group/app/-/merge_requests/12abc", null],
    ["https://git.example.com/group/app/-/blob/main/-/merge_requests/12", null],
    ["https://git.example.com/group/-/merge_requests/12", null],
    ["https://github.com/acme/shop/-/merge_requests/12", null],
  ])("SES-08: in a workspace Paseo linked to %s, it's on %s", async (url, key) => {
    threeCards();
    const HOST = "git.example.com";
    const mr = (path: string, number: number) => changeModel(`${HOST}/${path}!${number}`, personAt("alice", HOST), { requested: [personAt("me", HOST)] });
    const has = { login: "me", live: { reviews: [mr("group/app", 12), mr("Group/sub/team/my.app", 12)], assigned: [issueModel(`${HOST}/group/app#12`)] } };
    const a = await with_([paseoWorkspace("w1", "b", { githubRuntime: { pullRequest: { url } } })], [agent("a", "w1")], {
      adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", HOST, Date.now, { has })] })],
    });
    const shown = a
      .view()
      .doing.flatMap((section) => section.items)
      .filter((item) => itemSessions(a.sessions(), item).length)
      .map((item) => item.key);
    expect(shown).toEqual(key ? [key] : []);
  });
});

describe("the sessions on a card", () => {
  it("SES-03: are those started on it or on a PR under it, whatever the case of their keys, one needing me first, then the most recent", async () => {
    site.issue(90, { assignees: ["me"] });
    site.pr(103, { closes: [90] });
    site.pr(7);
    const at = (id: string, key: string, updatedAt: string, requiresAttention = false) => startedAgent(id, key, "fix", { workspaceId: null, updatedAt, requiresAttention });
    const a = await with_(
      [],
      [
        at("old", "acme/shop#90", "2026-10-01T00:00:00Z", true),
        at("new", "acme/shop#103", "2026-10-05T00:00:00Z"),
        at("mid", "Acme/Shop#90", "2026-10-03T00:00:00Z"),
        at("other", "acme/shop#7", "2026-10-04T00:00:00Z"),
      ],
    );
    expect(on(a, 90)).toEqual(["old", "new", "mid"]);
  });

  it("SES-03: keep their item and kind, and what Paseo says of their worktree; archived ones are gone", async () => {
    site.pr(1);
    const a = await with_(
      [paseoWorkspace("w1", "fix-1", { gitRuntime: { currentBranch: "fix-1", isDirty: true, aheadOfOrigin: 2 } })],
      [started("a", "acme/shop#1", "w1"), { ...started("b", "acme/shop#1", "w1"), archivedAt: "2026-11-01" }],
    );
    expect(a.sessions()).toMatchObject([{ id: "a", itemKey: "acme/shop#1", kind: "fix", workspace: { kind: "worktree", branch: "fix-1", dirty: true, ahead: 2 } }]);
  });
});

describe("a session on my PR once it's done", () => {
  // My PRs, merged in that order, from these branches.
  async function merged(prs: { number: number; branch: string; repo?: string }[], workspaces: SessionWorkspaceEntry[], agents: PaseoAgentEntry[]) {
    for (const { number, branch, repo } of prs) site.pr(number, { headRefName: branch, ...(repo ? { repo } : {}) });
    const a = await app();
    for (const { number, repo } of prs) {
      site.closed(
        site.prs.find((one) => one.number === number && one.repo === (repo ?? "acme/shop"))!,
        "me",
        { merged: true },
      );
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await a.refresh();
    a.paseo.workspaces.push(...workspaces);
    a.paseo.agents.push(...agents);
    await a.listSessions();
    return a;
  }

  it("ATT-22, SES-08: a worktree Paseo no longer links finds it by its branch in its own repository, the latest merge winning; a local checkout doesn't", async () => {
    const a = await merged(
      [
        { number: 5, branch: "fix-1" },
        { number: 9, branch: "fix-1" },
        { number: 7, branch: "fix-2", repo: "acme/web" },
        { number: 8, branch: "spike" },
      ],
      [paseoWorkspace("w1", "fix-1"), paseoWorkspace("w2", "spike"), paseoWorkspace("w3", "fix-2"), paseoWorkspace("w4", "fix-1", { workspaceKind: "local_checkout" })],
      [agent("a", "w1"), agent("b", "w2"), agent("c", "w3"), agent("d", "w4")],
    );
    expect(wrapped(a).toSorted()).toEqual(["wrap:acme/shop#8: b", "wrap:acme/shop#9: a"]);
  });

  it("SES-08: Paseo's link, then a session beside it, win over the branch", async () => {
    site.pr(12, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    site.pr(3);
    const a = await merged(
      [{ number: 5, branch: "fix-1" }],
      [paseoWorkspace("w1", "fix-1", linkedTo(12)), paseoWorkspace("w2", "fix-1")],
      [agent("a", "w1"), started("s", "acme/shop#3", "w2"), agent("b", "w2")],
    );
    expect([on(a, 12), on(a, 3).toSorted(), wrapped(a)]).toEqual([["a"], ["b", "s"], []]);
  });

  it("ATT-22, SES-08: a branch an open PR of mine is on maps to nothing, and neither does a worktree two items share", async () => {
    site.pr(20, { headRefName: "fix-1" });
    site.pr(3);
    site.pr(4);
    const a = await merged(
      [
        { number: 5, branch: "fix-1" },
        { number: 6, branch: "fix-3" },
      ],
      [paseoWorkspace("w1", "fix-1"), paseoWorkspace("w2", "fix-3")],
      [agent("a", "w1"), started("s", "acme/shop#3", "w2"), started("t", "acme/shop#4", "w2"), agent("b", "w2")],
    );
    expect([on(a, 20), on(a, 3), on(a, 4), wrapped(a)]).toEqual([[], ["s"], ["t"], []]);
  });

  it.each([
    ["git@github.com:acme/shop.git", true],
    ["git@github.com:acme/shop", true],
    ["https://github.com/acme/shop", true],
    ["https://github.com/acme/shop.git/", true],
    ["https://github.com/acme/shop/", true],
    ["https://me:token@github.com/acme/shop.git", true],
    ["ssh://git@github.com/acme/shop.git", true],
    ["https://GitHub.com/Acme/Shop", true],
    ["ssh://git@ssh.github.com:443/acme/shop.git", true],
    ["git@gitlab.com:acme/shop.git", false],
    ["ssh://git@altssh.gitlab.com:443/acme/shop.git", false],
    ["ssh://git@altssh.bitbucket.org:443/acme/shop.git", false],
    ["https://git.example.com:8443/acme/shop.git", false],
    ["/srv/git/shop.git", false],
    ["https://github.com/acme", false],
    ["", false],
  ])("ATT-22: from a worktree whose remote is %s, it's wrapped up: %s", async (remoteUrl, found) => {
    const a = await merged([{ number: 5, branch: "fix-1" }], [paseoWorkspace("w1", "fix-1", { gitRuntime: { currentBranch: "fix-1", remoteUrl } })], [agent("a", "w1")]);
    expect(wrapped(a)).toEqual(found ? ["wrap:acme/shop#5: a"] : []);
  });

  it("ATT-22: a PR merged under its closed issue is found by its branch, by its own merge; others' PRs I reviewed aren't", async () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
    site.issue(40, { assignees: ["me"] });
    site.pr(41, { headRefName: "issue-40", baseRefName: "develop", closes: [40] });
    site.pr(42, { headRefName: "issue-40" });
    site.pr(50, { author: "alice", headRefName: "theirs", reviews: [site.review("me", "APPROVED")] });
    const a = await app();
    // #42 reused #41's branch and merged after it; the issue closed after both.
    for (const number of [41, 42]) {
      site.closed(pull(number), "me", { merged: true });
      await tick();
    }
    site.closed(site.issues[0], "me");
    site.closed(pull(50), "alice", { merged: true });
    await a.refresh();
    a.paseo.workspaces.push(paseoWorkspace("w1", "issue-40"), paseoWorkspace("w2", "theirs"));
    a.paseo.agents.push(agent("a", "w1"), agent("b", "w2"));
    await a.listSessions();
    expect(wrapped(a)).toEqual(["wrap:acme/shop#42: a"]);
  });
});
