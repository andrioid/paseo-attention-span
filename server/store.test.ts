import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { changeModel, issueModel, personAt } from "../shared/test-builders";
import type { AttentionService } from "./service";
import { CACHE_VERSION, createStore, type Store } from "./store";
import { doing, finished, harness, notedOn, notes, now, onMock, savedBy, START } from "./test-harness";

let home: string;
let store: Store;
const oldDir = () => join(home, ".config", "paseo-github-attention");
const newDir = () => join(home, ".config", "paseo-attention-span");

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "attention-span-home-"));
  store = createStore(newDir(), oldDir());
  return () => rm(home, { recursive: true, force: true });
});

describe("local files", () => {
  it("PRIV-01: moves the files from before the rename once", async () => {
    await mkdir(oldDir(), { recursive: true });
    await writeFile(join(oldDir(), "config.json"), JSON.stringify({ orgs: ["acme"] }));
    await store.moveOldFiles();
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8"))).toEqual({ orgs: ["acme"] });
    expect((await store.loadConfig()).orgs).toEqual(["acme"]);
  });

  it("PRIV-01: leaves the old folder alone once the new one exists", async () => {
    await mkdir(oldDir(), { recursive: true });
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(oldDir(), "config.json"), JSON.stringify({ orgs: ["old"] }));
    await store.moveOldFiles();
    expect(JSON.parse(await readFile(join(oldDir(), "config.json"), "utf8"))).toEqual({ orgs: ["old"] });
    expect((await store.loadConfig()).orgs).toEqual([]);
  });
});

// What shows after a start from state.json as an earlier version saved it, read from server/fixtures.
describe("a state saved by an earlier version", () => {
  // The service started on GitHub with the whole fixture, signed in as `login`, from `files`, while no fetch answers.
  async function upgraded(files: Store, { login = "me" } = {}) {
    const h = harness({}, { files });
    Object.assign(h.github.has, { login });
    const held = [h.github.hold("live"), h.github.hold("history")];
    await h.start();
    return { ...h, held };
  }
  const keys = (items: { key: string }[] = []) => items.map((item) => item.key);

  it("PRIV-01, ATT-08, FRESH-02, HIS-07: one from before versions shows everything it kept before any fetch works, and after a restart", async () => {
    const h = await upgraded(await savedBy("before-hosts"));
    const shown = async (service: AttentionService) => {
      const view = await now(service);
      return {
        doing: doing(view),
        dismissed: view.dismissed.doing,
        // Merged a moment ago, closed when asked, fetched; #179's handover is cleared, so it's in its week.
        history: keys(view.history.filter((item) => item.section !== "changed")).toSorted(),
        notes: notes(view).map((note) => note.change?.key),
        closeAsks: keys(view.closeAsks),
        nextUp: [keys(view.assigned), keys(view.unclaimed)],
        kept: view.kept?.map((row) => row.name),
        filters: [view.scopes, view.sources, view.historyFilter, view.unclaimedByRepo, view.newIssue?.repo, view.newIssue?.profileId],
        group: service.groupKeysOf("acme/shop#103").includes("acme/shop#90"),
      };
    };
    const before = await shown(h.service);
    expect(before).toEqual({
      doing: ["acme/shop#122"],
      dismissed: 1,
      history: ["acme/shop#109", "acme/shop#153", "acme/shop#183", "handed:handed:acme/shop#179"].toSorted(),
      notes: ["acme/shop#183"],
      closeAsks: ["acme/shop#154"],
      nextUp: [["acme/shop#201"], ["acme/shop#202"]],
      kept: ["tax-tables"],
      filters: [["Mobile app"], ["repo:acme/shop"], ["reviewed"], true, "acme/shop", "profile"],
      group: true,
    });
    await h.service.setScopes(["Mobile app"]);
    for (const feed of ["live", "history"] as const) h.github.hold(feed);
    const again = h.restarted();
    await again.start();
    expect(await shown(again)).toEqual(before);
  });

  it.each([
    ["a newer version's", true, (state: Record<string, unknown>) => ({ ...state, cacheVersion: CACHE_VERSION + 1 })],
    ["version 0's", true, (state: Record<string, unknown>) => ({ ...state, cacheVersion: 0 })],
    ["an unknown version's", true, (state: Record<string, unknown>) => ({ ...state, cacheVersion: "new" })],
    ["an older shape's", false, (state: Record<string, unknown>) => ({ ...state, cacheVersion: CACHE_VERSION, live: { fetchedAt: "x", inbox: { unclaimed: [] } } })],
    [
      "a section that's gone's",
      false,
      (state: Record<string, unknown>) => {
        const old = { key: "acme/shop#1", section: "too_long" };
        return { ...state, cacheVersion: CACHE_VERSION, live: { fetchedAt: "x", partly: [], attention: { items: [old], assigned: [], unclaimed: [] } }, history: { fetchedAt: "x", items: [old] } };
      },
    ],
  ])("PRIV-01, ATT-08, ATT-11: %s feeds are fetched again, not shown, and nothing else is lost; whose they were, where it says", async (_what, says, change) => {
    // What shows as someone's first fetch runs, and once it's in.
    const shown = async (login: string) => {
      const h = await upgraded(await savedBy("before-hosts", change), { login });
      const first = await now(h.service);
      h.held[0].release();
      return [first, await h.service.get("live")];
    };
    const [first, fetched] = await shown("me");
    expect(first).toMatchObject({ doing: [], assigned: [], scopes: ["Mobile app"], kept: [{ name: "tax-tables" }] });
    expect(first.history.map((item) => item.key)).toContain("acme/shop#153"); // closed when asked, noted, not cached
    expect(notes(first)).not.toEqual([]);
    expect(fetched.dismissed.doing).toBe(1);
    // Whose that was is still known, where the feed said; with none known, nothing is lost.
    expect(notes((await shown("someone"))[1]).length > 0).toBe(!says);
  });

  it("PRIV-01: another account than the saved list's is shown nothing of the last one's; with none known nothing is lost", async () => {
    const as = async (change?: (state: Record<string, unknown>) => unknown) => {
      const h = harness({}, { files: await savedBy("before-hosts", change) });
      Object.assign(h.github.has, { login: "someone", down: { history: "down" } });
      await h.start();
      return h.service.get("live");
    };
    const changed = await as();
    expect(changed).toMatchObject({ login: "someone", pending: 0, history: [] });
    expect(changed.kept).toHaveLength(1);
    const unknown = await as((state) => ({ ...state, live: null }));
    expect(finished(unknown)).toContain("acme/shop#183");
    expect(notedOn(unknown)).not.toEqual([]);
  });

  it("ATT-08, FRESH-02: one keeping dismissals by a card's leader, and what I just did by its card, shows them on every change they were on, as those move, and Undo finds what I did", async () => {
    const REPO = "acme/shop";
    const key = (number: number) => `${REPO}#${number}`;
    const daysAgo = (days: number) => new Date(START - days * 86_400_000).toISOString();
    // As the earlier version saw them: pushed a day ago, passing, nobody asked.
    const pr = (number: number, issue: number) =>
      changeModel(key(number), personAt("me"), {
        id: `PR_${number}`,
        title: `PR ${number}`,
        createdAt: daysAgo(2),
        updatedAt: daysAgo(1),
        head: `branch-${number}`,
        headCommit: `oid${number}`,
        lastCommitAt: daysAgo(1),
        pushedAt: daysAgo(1),
        checks: "passing",
        decision: "undecided",
        linkedIssues: [{ key: key(issue), repo: REPO, number: issue, title: `Issue ${issue}`, url: `https://github.com/${REPO}/issues/${issue}` }],
      });
    // As it was saved: #101 and #102 under #90, dismissed; #103 and #104 under #91, and #105 and #106 under #92, updating the
    // first of each; #107 under #93, which was claimed.
    const was = [pr(101, 90), pr(102, 90), pr(103, 91), pr(104, 91), pr(105, 92), pr(106, 92), pr(107, 93)];
    // Before any fetch works, as it was saved.
    expect(doing(await now((await upgraded(await savedBy("earlier"))).service))).toEqual([key(91), key(92), key(93)]);
    const h = await onMock({ mine: was, unclaimed: [issueModel(key(93), { id: "I_93" })] }, { files: await savedBy("earlier") });
    const updating = (view: AttentionView) =>
      view.doing
        .flatMap((section) => section.items)
        .filter((item) => item.chips.some((chip) => chip.text === "updating"))
        .map((item) => item.number);
    const view = await now(h.service);
    expect([doing(view), updating(view), view.assigned.map((issue) => issue.number), view.unclaimed]).toEqual([[key(91), key(92), key(93)], [91, 92], [93], []]);
    // Each change led by another issue now: the dismissed ones stay so, and what I did moves with its change.
    const moved = await h.refresh({ mine: [pr(101, 94), pr(102, 94), pr(103, 95), pr(104, 91), pr(105, 96), pr(106, 92), pr(107, 93)], unclaimed: [issueModel(key(93), { id: "I_93" })] });
    const sorted = <T>(list: T[]) => list.map(String).toSorted((a, b) => a.localeCompare(b));
    expect([sorted(doing(moved)), sorted(updating(moved))]).toEqual([
      [key(91), key(92), key(93), key(95), key(96)],
      ["95", "96"],
    ]);
    // And it's taken back where it is now.
    expect(updating(await h.service.act(key(95), async () => {}, null, { key: key(103), repo: REPO }))).toEqual([96]);
  });
});

describe("settings", () => {
  it("SRC-02: saving orgs and repos keeps the rest of config.json", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ orgs: ["old"], nextUp: { repos: ["acme/shop"] }, extra: 1 }));
    await store.saveCoverage(["acme"], ["me/tool"]);
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8"))).toEqual({ orgs: ["acme"], repos: ["me/tool"], nextUp: { repos: ["acme/shop"] }, extra: 1 });
  });

  it("SRC-01: hosts switched off stay so when anything else is saved", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ hostsOff: ["git.example.com"] }));
    for (const save of [() => store.saveCoverage(["acme"], []), () => store.saveFollowThreads(true), () => store.saveNextUpFields({ scope: null })]) {
      await save();
      expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8")).hostsOff).toEqual(["git.example.com"]);
    }
  });

  it("SRC-07, FRESH-04: quick saves lose nothing of each other's, and a read asked for before one doesn't answer after it", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ hostsOff: ["GIT.example.com "], extra: 1 }));
    const order: string[] = [];
    const turns = [store.loadConfig(), store.saveHost("github.com", false), store.saveFollowThreads(true), store.saveHost("git.example.com", true), store.loadConfig()];
    await Promise.all(turns.map((turn, at) => turn.then(() => order.push(String(at)))));
    expect(order.join("")).toBe("01234");
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8"))).toEqual({ hostsOff: ["github.com"], followThreads: true, extra: 1 });
  });

  it("NXT-04: choosing fields keeps a field's hand-written order, and None is saved as null", async () => {
    await mkdir(newDir(), { recursive: true });
    const effort = { field: "Effort", order: ["Tiny", "Large"] };
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ nextUp: { repos: ["acme/shop"], effort, priority: { field: "Prio", order: ["A"] } } }));
    await store.saveNextUpFields({ priority: "Priority", effort: "effort", scope: null });
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8")).nextUp).toEqual({
      repos: ["acme/shop"],
      priority: { field: "Priority" },
      effort: { field: "effort", order: ["Tiny", "Large"] },
      scope: null,
    });
  });

  it("NXT-04: choosing one field leaves the others as they are, so one never chosen is still found by its name", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ nextUp: { effort: { field: "Size" } } }));
    await store.saveNextUpFields({ scope: "Team" });
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8")).nextUp).toEqual({ effort: { field: "Size" }, scope: { field: "Team" } });
  });

  it("SRC-02: leaves a config.json that doesn't parse alone", async () => {
    await mkdir(newDir(), { recursive: true });
    for (const broken of ["{ not json", JSON.stringify({ refreshMinutes: "soon" })]) {
      await writeFile(join(newDir(), "config.json"), broken);
      await expect(store.saveCoverage(["acme"], [])).rejects.toThrow();
      expect(await readFile(join(newDir(), "config.json"), "utf8")).toBe(broken);
    }
  });
});
