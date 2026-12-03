import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { type ArchiveOutcome, type ArchiveTarget, keptText, sheetLines, type UnsavedSession, unsavedWords } from "../shared/archive";
import { GITHUB_HOST } from "../shared/identity";
import { mockAdapter, mockHost } from "./mock/source";
import { plugin } from "./test-harness";

type Paseo = PluginHandlerContext["paseo"];

interface FakeWorkspace {
  id: string;
  workspaceKind: string;
  workspaceDirectory?: string;
  title?: string;
  gitRuntime?: { isDirty: boolean | null; aheadOfOrigin: number | null; currentBranch: string };
}

// Archiving from Wrap up, as the app asks the plugin: a row's sessions, or a worktree that stayed tried again on its own
// [ATT-22]. Paseo is made up; git is real.

// Paseo's agents, workspaces and terminals, as far as archiving uses them, recording what it archived.
// Terminals are "id" in w1, or "id@w2" in another workspace.
// An agent's `parent` is the session that started it, as Paseo labels it. Lists come `pageSize` agents a page, archived ones
// only when asked for, and an agent archived here is listed as archived from then on.
type FakeAgent = { id: string; workspaceId?: string; status?: string; title?: string; parent?: string; archivedAt?: string; requiresAttention?: boolean; attentionReason?: string };
function paseoFor(agents: FakeAgent[], workspaces: FakeWorkspace[], terminals: string[] = [], pageSize = 100) {
  const archivedAgents: string[] = [];
  const archivedWorkspaces: string[] = [];
  const api = {
    projects: { list: async () => ({ projects: [] }) },
    agents: {
      list: async (options?: { filter?: { includeArchived?: boolean }; page?: { cursor?: string } }) => {
        const listed = agents.filter((agent) => options?.filter?.includeArchived || !agent.archivedAt);
        const start = Number(options?.page?.cursor ?? 0);
        const more = start + pageSize < listed.length;
        return {
          entries: listed.slice(start, start + pageSize).map(({ parent, ...agent }) => ({
            agent: { status: "idle", requiresAttention: false, title: "Session", archivedAt: null, ...agent, labels: parent ? { "paseo.parent-agent-id": parent } : {} },
          })),
          pageInfo: { hasMore: more, nextCursor: more ? String(start + pageSize) : null },
        };
      },
      ref: (id: string) => ({
        archive: async () => {
          archivedAgents.push(id);
          const agent = agents.find((other) => other.id === id);
          if (agent) agent.archivedAt = "now";
          return { archivedAt: "now" };
        },
      }),
    },
    workspaces: {
      list: async () => ({ entries: workspaces.map((workspace) => ({ gitRuntime: { isDirty: false, aheadOfOrigin: 0, currentBranch: "b" }, ...workspace })) }),
      archive: async (id: string) => (archivedWorkspaces.push(id), { archivedAt: "now", error: null, workspaceId: id, requestId: "r" }),
    },
    terminals: {
      list: async ({ workspaceId }: { workspaceId: string }) => ({
        entries: terminals
          .map((spec) => ({ id: spec.split("@")[0], workspaceId: spec.split("@")[1] ?? "w1" }))
          .filter((terminal) => terminal.workspaceId === workspaceId)
          .map(({ id }) => ({ id, workspaceId, cwd: "/tmp", name: `${id} shell` })),
        requestId: "r",
      }),
    },
  };
  // Opens a terminal, as if from Paseo, between calls.
  const open = (id: string) => terminals.push(id);
  return { paseo: api as unknown as Paseo, archivedAgents, archivedWorkspaces, open };
}

// Throwaway git repos: a bare "origin" and a clone tracking it, so ahead and uncommitted are real git answers.
const root = mkdtempSync(join(tmpdir(), "attention-span-archive-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" }).toString();
let repos = 0;
function clone(): string {
  const name = `r${repos++}`;
  const origin = join(root, `${name}.git`);
  const work = join(root, name);
  git(root, "init", "--bare", origin);
  git(root, "clone", origin, work);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "first");
  git(work, "push", "-u", "origin", "HEAD");
  return work;
}
// The plugin, once per test, on a GitHub with nothing on it.
const onGitHub = () => plugin({ adapters: [mockAdapter("github", Date.now, { hosts: [mockHost("github", GITHUB_HOST, Date.now)] })] });
let started: ReturnType<typeof plugin> | undefined;
beforeEach(() => void (started = undefined));
const row = (agentIds: string[]): ArchiveTarget => ({ itemKey: "acme/shop#7", agentIds, keys: ["acme/shop#7"], title: "Split invoice PDF", repo: "acme/shop", number: 7, kind: "pr" });
// What Archive on a Wrap up row with these sessions answers, confirmed or not, with the terminals the sheet named; or on
// the kept worktree, where one is given. And the kept rows Wrap up shows after.
async function archive(paseo: Paseo, agentIds: string[], confirm: boolean, terminals: string[] = [], [workspaceId]: string[] = []) {
  const { ask } = await (started ??= onGitHub());
  const { view: _, ...outcome } = workspaceId
    ? await ask<ArchiveOutcome>("attention.archive-worktree", { workspaceId, confirm, terminals }, paseo)
    : await ask<ArchiveOutcome>("attention.archive", { targets: [row(agentIds)], confirm, terminals }, paseo);
  return outcome;
}
const keptRows = async (paseo: Paseo) =>
  ((await (await started!).ask<AttentionView>("attention.get", { cached: true }, paseo)).kept ?? []).map(({ workspaceId, reason, detail, itemKey }) => ({ workspaceId, reason, detail, itemKey }));
// What Wrap up says of it: the confirm sheet's lines under each session, or each kept worktree's row.
const said = (outcome: Awaited<ReturnType<typeof archive>>) =>
  outcome.ok ? outcome.kept.map(keptText) : outcome.reason === "unsaved" ? outcome.sessions.map((session: UnsavedSession) => sheetLines(session)) : outcome;
// What a session's row says is unsaved, as Wrap up words it.
const unsaved = (outcome: Awaited<ReturnType<typeof archive>>) => (!outcome.ok && outcome.reason === "unsaved" ? outcome.sessions.map(unsavedWords) : outcome);
const commit = (work: string, file: string) => (writeFileSync(join(work, file), file), git(work, "add", "."), git(work, "commit", "-m", file));

describe("what git says archiving would lose", () => {
  // What archiving the session in this checkout asks about first, with Paseo's snapshot saying it's clean: nothing when git
  // agrees.
  async function asks(directory: string) {
    const { paseo } = paseoFor([{ id: "a1", workspaceId: "w1" }], [{ id: "w1", workspaceKind: "worktree", workspaceDirectory: directory }]);
    const outcome = await archive(paseo, ["a1"], false);
    return outcome.ok ? null : outcome.reason === "unsaved" ? outcome.sessions[0] : outcome;
  }

  it("ATT-22: a clean clone is clean", async () => {
    expect(await asks(clone())).toBeNull();
  });

  it("ATT-22: uncommitted files and unpushed commits are counted", async () => {
    const work = clone();
    commit(work, "d.txt");
    writeFileSync(join(work, "b.txt"), "b\n");
    writeFileSync(join(work, "a.txt"), "changed\n");
    expect(await asks(work)).toMatchObject({ agentId: "a1", files: 2, commits: 1 });
    expect(await asks(work)).not.toHaveProperty("unknown");
    const { paseo } = paseoFor([{ id: "a1", workspaceId: "w1" }], [{ id: "w1", workspaceKind: "worktree", workspaceDirectory: work }]);
    const outcome = await archive(paseo, ["a1"], false);
    expect([unsaved(outcome), said(outcome)]).toEqual([["2 uncommitted files and 1 unpushed commit on b"], [["Uncommitted changes: 2 files (+1 −1)", "1 unpushed commit"]]]);
  });

  it("ATT-22: with no upstream, commits no remote has are counted, and none is clean", async () => {
    const work = clone();
    git(work, "switch", "-c", "local-only");
    expect(await asks(work)).toBeNull();
    commit(work, "e.txt");
    expect(await asks(work)).toMatchObject({ commits: 1 });
  });

  it("ATT-22: a directory git can't read is unknown, never clean", async () => {
    expect(await asks(join(root, "missing"))).toMatchObject({ unknown: true });
  });
});

describe("archive safety", () => {
  const worktree = (fields: Partial<FakeWorkspace> = {}): FakeWorkspace => ({ id: "w1", workspaceKind: "worktree", ...fields });

  it("ATT-22: a clean single session archives its agent and its own worktree", async () => {
    const { paseo, archivedAgents, archivedWorkspaces } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: clone() })]);
    expect(await archive(paseo, ["a1"], false)).toEqual({ ok: true, kept: [], archivedAgents: ["a1"], archivedWorkspaces: ["w1"] });
    expect(archivedAgents).toEqual(["a1"]);
    expect(archivedWorkspaces).toEqual(["w1"]);
  });

  it("ATT-22: git beats a snapshot that says clean: unsaved work asks first, counting lines, and archives only once confirmed", async () => {
    const work = clone();
    writeFileSync(join(work, "a.txt"), "changed\nand more\n");
    writeFileSync(join(work, "late.txt"), "edited after Paseo looked\n");
    const { paseo, archivedAgents } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: work, title: "Split invoice PDF" })]);
    expect(await archive(paseo, ["a1"], false)).toMatchObject({
      ok: false,
      reason: "unsaved",
      sessions: [{ agentId: "a1", files: 2, added: 2, deleted: 1 }],
      leaving: ["Split invoice PDF"],
    });
    expect(said(await archive(paseo, ["a1"], false))).toEqual([["Uncommitted changes: 2 files (+2 −1)"]]);
    expect(archivedAgents).toEqual([]);
    expect(await archive(paseo, ["a1"], true)).toEqual({ ok: true, kept: [], archivedAgents: ["a1"], archivedWorkspaces: ["w1"] });
    expect(archivedAgents).toEqual(["a1"]);
  });

  it("ATT-22: without a directory, Paseo's snapshot decides, and an unknown ahead count asks first", async () => {
    const unknownAhead = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ gitRuntime: { isDirty: false, aheadOfOrigin: null, currentBranch: "b" } })]);
    expect(await archive(unknownAhead.paseo, ["a1"], false)).toMatchObject({ ok: false, reason: "unsaved", sessions: [{ unknown: true }] });
    expect(said(await archive(unknownAhead.paseo, ["a1"], false))).toEqual([["Couldn't check for unsaved changes"]]);
    const snapshot = async (isDirty: boolean, aheadOfOrigin: number) =>
      archive(paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ gitRuntime: { isDirty, aheadOfOrigin, currentBranch: "split-invoice-pdf" } })]).paseo, ["a1"], false);
    const [both, ahead] = [await snapshot(true, 1), await snapshot(false, 3)];
    expect([unsaved(both), said(both)]).toEqual([["uncommitted changes and 1 unpushed commit on split-invoice-pdf"], [["Uncommitted changes", "1 unpushed commit"]]]);
    expect([unsaved(ahead), said(ahead)]).toEqual([["3 unpushed commits on split-invoice-pdf"], [["3 unpushed commits"]]]);
    expect(unknownAhead.archivedAgents).toEqual([]);
  });

  it("ATT-22: a local checkout's workspace is never archived", async () => {
    const { paseo, archivedAgents, archivedWorkspaces } = paseoFor([{ id: "a1", workspaceId: "w1" }], [{ id: "w1", workspaceKind: "local_checkout" }]);
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ archivedAgents: ["a1"], archivedWorkspaces: [] });
    expect(archivedAgents).toEqual(["a1"]);
    expect(archivedWorkspaces).toEqual([]);
  });

  it("ATT-22: a worktree another session lives in stays, naming the workspace and the session that kept it", async () => {
    const shared = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "a2", workspaceId: "w1", title: "Fix flaky test" },
      ],
      [worktree({ title: "Round prices" })],
    );
    expect(await archive(shared.paseo, ["a1"], false)).toEqual({
      ok: true,
      kept: [{ workspaceId: "w1", name: "Round prices", reason: "session", detail: "Fix flaky test", agentId: "a2", sessionIds: ["a1"] }],
      archivedAgents: ["a1"],
      archivedWorkspaces: [],
    });
    expect(shared.archivedAgents).toEqual(["a1"]);
    expect(shared.archivedWorkspaces).toEqual([]);
    expect(await keptRows(shared.paseo)).toEqual([{ workspaceId: "w1", reason: "session", detail: "Fix flaky test", itemKey: "acme/shop#7" }]);
    expect((await keptRows(shared.paseo)).map(keptText)).toEqual(["Fix flaky test still in it"]);
  });

  it("ATT-22: a session's sub-agents, and theirs, go with it and don't keep its worktree", async () => {
    const { paseo, archivedAgents, archivedWorkspaces } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "review", workspaceId: "w1", parent: "a1" },
        { id: "nested", workspaceId: "w1", parent: "review" },
        { id: "elsewhere", workspaceId: "w2", parent: "a1" },
      ],
      [worktree({ workspaceDirectory: clone() }), { id: "w2", workspaceKind: "worktree" }],
    );
    const outcome = await archive(paseo, ["a1"], false);
    expect(outcome).toMatchObject({ ok: true, kept: [], archivedWorkspaces: ["w1"] });
    expect(outcome.ok && outcome.archivedAgents.sort()).toEqual(["a1", "elsewhere", "nested", "review"]);
    expect(archivedAgents.sort()).toEqual(["a1", "elsewhere", "nested", "review"]);
    // A sub-agent in another workspace is archived, and that workspace stays.
    expect(archivedWorkspaces).toEqual(["w1"]);
  });

  it("ATT-22: every page of agents counts: another session on a later page keeps the worktree", async () => {
    const { paseo, archivedWorkspaces } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "x", workspaceId: "w9" },
        { id: "a2", workspaceId: "w1", title: "Fix flaky test" },
      ],
      [worktree()],
      [],
      1,
    );
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ ok: true, kept: [{ reason: "session", agentId: "a2" }] });
    expect(archivedWorkspaces).toEqual([]);
  });

  it("ATT-22: an open sub-agent under an archived one is still found, and still working stops the archive", async () => {
    const { paseo, archivedAgents } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "review", workspaceId: "w1", parent: "a1", archivedAt: "earlier" },
        { id: "check", workspaceId: "w1", parent: "review", status: "running", title: "Run checks" },
      ],
      [worktree()],
    );
    expect(await archive(paseo, ["a1"], true)).toEqual({ ok: false, reason: "working", message: "Run checks is still working" });
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: a sub-agent that won't archive and stays open stops the archive before its session goes", async () => {
    const { paseo, archivedAgents } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "review", workspaceId: "w2", parent: "a1", title: "Review PR 46" },
      ],
      [worktree({ workspaceDirectory: clone() })],
    );
    const ref = paseo.agents.ref;
    paseo.agents.ref = ((id: string) =>
      id === "review"
        ? {
            archive: async () => {
              throw new Error("busy");
            },
          }
        : ref(id)) as typeof ref;
    await expect(archive(paseo, ["a1"], false)).rejects.toThrow("Couldn't archive Review PR 46: busy");
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: a finished sub-agent still flagged for attention doesn't stop the archive", async () => {
    const { paseo, archivedAgents } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "review", workspaceId: "w1", parent: "a1", requiresAttention: true, attentionReason: "finished" },
      ],
      [worktree({ workspaceDirectory: clone() })],
    );
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ ok: true, kept: [] });
    expect(archivedAgents.sort()).toEqual(["a1", "review"]);
  });

  it("ATT-22: a sub-agent starting, or idle but waiting on a permission, stops the archive", async () => {
    for (const busy of [{ status: "initializing" }, { status: "idle", requiresAttention: true, attentionReason: "permission" }, { status: "idle", requiresAttention: true }]) {
      const { paseo, archivedAgents } = paseoFor(
        [
          { id: "a1", workspaceId: "w1" },
          { id: "review", workspaceId: "w1", parent: "a1", title: "Review PR 46", ...busy },
        ],
        [worktree()],
      );
      expect(await archive(paseo, ["a1"], true)).toMatchObject({ ok: false, reason: "working", message: expect.stringMatching(/^Review PR 46 is (still working|waiting on a permission)$/) });
      expect(archivedAgents).toEqual([]);
    }
  });

  it("ATT-22: a sub-agent that starts during the checks stops the archive too", async () => {
    const agents = [
      { id: "a1", workspaceId: "w1" },
      { id: "review", workspaceId: "w1", parent: "a1", title: "Review PR 46", status: "idle" },
    ];
    const { paseo, archivedAgents } = paseoFor(agents, [worktree({ workspaceDirectory: clone() })]);
    const list = paseo.agents.list;
    let calls = 0;
    paseo.agents.list = (async (...args: Parameters<typeof list>) => {
      if (++calls > 1) agents[1].status = "running";
      return list(...args);
    }) as typeof list;
    expect(await archive(paseo, ["a1"], false)).toEqual({ ok: false, reason: "working", message: "Review PR 46 is working again" });
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: a sub-agent still working stops the archive, naming it", async () => {
    const { paseo, archivedAgents } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "review", workspaceId: "w1", parent: "a1", status: "running", title: "Review PR 46" },
      ],
      [worktree()],
    );
    expect(await archive(paseo, ["a1"], true)).toEqual({ ok: false, reason: "working", message: "Review PR 46 is still working" });
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: open terminals are named first, and close with the worktree once confirmed", async () => {
    const { paseo, archivedAgents, archivedWorkspaces } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: clone() })], ["t1", "t2"]);
    expect(await archive(paseo, ["a1"], false)).toEqual({
      ok: false,
      reason: "unsaved",
      sessions: [{ agentId: "a1", title: "Session", branch: "b", terminals: ["t1 shell", "t2 shell"] }],
      terminals: ["t1", "t2"],
      leaving: ["b"],
    });
    expect(said(await archive(paseo, ["a1"], false))).toEqual([["Closes terminals: t1 shell, t2 shell"]]);
    expect(archivedAgents).toEqual([]);
    expect(await archive(paseo, ["a1"], true, ["t1", "t2"])).toEqual({ ok: true, kept: [], archivedAgents: ["a1"], archivedWorkspaces: ["w1"] });
    expect(archivedAgents).toEqual(["a1"]);
    expect(archivedWorkspaces).toEqual(["w1"]);
  });

  it("ATT-22: unsaved work and open terminals share one sheet", async () => {
    const work = clone();
    writeFileSync(join(work, "late.txt"), "late\n");
    const { paseo } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: work })], ["t1"]);
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ reason: "unsaved", sessions: [{ agentId: "a1", files: 1, terminals: ["t1 shell"] }], terminals: ["t1"] });
    expect(said(await archive(paseo, ["a1"], false))).toEqual([["Uncommitted changes: 1 file", "Closes terminal: t1 shell"]]);
  });

  it("ATT-22: a terminal opened after the sheet asks again, still naming the unsaved work", async () => {
    const work = clone();
    writeFileSync(join(work, "late.txt"), "late\n");
    const { paseo, archivedAgents, open } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: work })], ["t1"]);
    await archive(paseo, ["a1"], false);
    open("t2");
    expect(await archive(paseo, ["a1"], true, ["t1"])).toMatchObject({
      reason: "unsaved",
      sessions: [{ files: 1, terminals: ["t1 shell", "t2 shell"] }],
      terminals: ["t1", "t2"],
    });
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: a terminal opened while the sessions were archived keeps its worktree, and says so", async () => {
    const { paseo, archivedAgents, archivedWorkspaces, open } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: clone() })], ["t1"]);
    const ref = paseo.agents.ref;
    paseo.agents.ref = (id: string) => (open("t2"), ref(id));
    const outcome = await archive(paseo, ["a1"], true, ["t1"]);
    expect(said(outcome)).toEqual(["t2 shell opened meanwhile"]);
    expect(outcome).toEqual({
      ok: true,
      kept: [{ workspaceId: "w1", name: "b", reason: "terminal", detail: "t2 shell", sessionIds: ["a1"] }],
      archivedAgents: ["a1"],
      archivedWorkspaces: [],
    });
    expect(archivedAgents).toEqual(["a1"]);
    expect(archivedWorkspaces).toEqual([]);
  });

  it("ATT-22: terminals that can't be listed don't keep the worktree", async () => {
    const { paseo, archivedWorkspaces } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: clone() })]);
    paseo.terminals.list = async () => {
      throw new Error("no terminals");
    };
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ ok: true, kept: [], archivedWorkspaces: ["w1"] });
    expect(archivedWorkspaces).toEqual(["w1"]);
  });

  it("ATT-22: only a worktree's own terminals are named, and one that stays names none", async () => {
    const { paseo } = paseoFor(
      [
        { id: "a1", workspaceId: "w1" },
        { id: "a2", workspaceId: "w2" },
        { id: "a3", workspaceId: "w2", title: "Fix flaky test" },
      ],
      [worktree(), { id: "w2", workspaceKind: "worktree" }],
      ["t1@w2"],
    );
    expect(await archive(paseo, ["a1", "a2"], false)).toMatchObject({ ok: true, kept: [{ workspaceId: "w2", reason: "session" }] });
  });

  it("ATT-22: a worktree Paseo won't remove stays, with Paseo's reason, after the sessions are put away", async () => {
    const { paseo, archivedAgents } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree()]);
    paseo.workspaces.archive = async () => {
      throw new Error("busy");
    };
    const outcome = await archive(paseo, ["a1"], false);
    expect(said(outcome)).toEqual(["Paseo: busy"]);
    expect(outcome).toEqual({
      ok: true,
      kept: [{ workspaceId: "w1", name: "b", reason: "refused", detail: "busy", sessionIds: ["a1"] }],
      archivedAgents: ["a1"],
      archivedWorkspaces: [],
    });
    expect(archivedAgents).toEqual(["a1"]);
  });

  it("ATT-22: a kept worktree is a row of Wrap up, and tried again on its own goes through the same checks, and goes", async () => {
    const { paseo, archivedWorkspaces, open } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree({ workspaceDirectory: clone(), title: "Cache tax tables" })]);
    const removes = paseo.workspaces.archive;
    paseo.workspaces.archive = async () => {
      throw new Error("busy");
    };
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ ok: true, kept: [{ reason: "refused" }] });
    expect(await keptRows(paseo)).toEqual([{ workspaceId: "w1", reason: "refused", detail: "busy", itemKey: "acme/shop#7" }]);
    paseo.workspaces.archive = removes;
    open("t1");
    expect(await archive(paseo, [], false, [], ["w1"])).toMatchObject({ ok: false, reason: "unsaved", sessions: [{ title: "Cache tax tables", terminals: ["t1 shell"] }] });
    expect(await keptRows(paseo)).toHaveLength(1);
    expect(await archive(paseo, [], true, ["t1"], ["w1"])).toEqual({ ok: true, kept: [], archivedAgents: [], archivedWorkspaces: ["w1"] });
    expect(archivedWorkspaces).toEqual(["w1"]);
    expect(await keptRows(paseo)).toEqual([]);
  });

  it("ATT-22: a session that is working never archives", async () => {
    const { paseo, archivedAgents } = paseoFor([{ id: "a1", workspaceId: "w1", status: "running" }], [worktree()]);
    expect(await archive(paseo, ["a1"], true)).toMatchObject({ ok: false, reason: "working" });
    expect(archivedAgents).toEqual([]);
  });

  it("ATT-22: a session that started working during the checks isn't archived", async () => {
    const { paseo, archivedAgents } = paseoFor([{ id: "a1", workspaceId: "w1" }], [worktree()]);
    const list = paseo.agents.list;
    let calls = 0;
    paseo.agents.list = (async (...args: Parameters<typeof list>) => {
      const result = await list(...args);
      calls += 1;
      return calls > 1 ? { ...result, entries: result.entries.map(({ agent }) => ({ agent: { ...agent, status: "running" } })) } : result;
    }) as typeof list;
    expect(await archive(paseo, ["a1"], false)).toMatchObject({ ok: false, reason: "working" });
    expect(archivedAgents).toEqual([]);
  });
});
