import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SECTIONS } from "../shared/attention";
import { CACHE_VERSION, createStore, State, type Store } from "./store";
import { builders, fixture } from "./fixture";
import { deferred, fixtureHost, harness, never, notes, now, settle, START, stateBefore } from "./test-harness";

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

  it("ATT-08: an outdated cache is dropped without losing dismissals", async () => {
    await mkdir(newDir(), { recursive: true });
    const dismissed = { "acme/shop#1": { at: "2026-10-01T00:00:00Z", section: "reply" } };
    await writeFile(join(newDir(), "state.json"), JSON.stringify({ dismissed, live: { fetchedAt: "x", inbox: { unclaimed: [] } } }));
    const state = await store.loadState();
    expect(state.dismissed).toEqual(dismissed);
    expect(state.live).toBeNull();
  });

  it("ATT-11: a cache with an item in a section that's gone is dropped, so it can't break the screen", async () => {
    await mkdir(newDir(), { recursive: true });
    const old = { key: "acme/shop#1", section: "too_long" };
    const live = { fetchedAt: "x", attention: { login: "me", items: [old], assigned: [], unclaimed: [] } };
    await writeFile(join(newDir(), "state.json"), JSON.stringify({ live, history: { fetchedAt: "x", items: [{ ...old, section: "done" }, old] } }));
    const state = await store.loadState();
    expect([state.live, state.history]).toEqual([null, null]);
    const fine = { ...live, attention: { ...live.attention, items: [{ ...old, section: "wait_review" }] } };
    expect(State.parse({ live: fine }).live).toEqual(fine);
  });
});

describe("a state saved by another version", () => {
  const load = async (saved: unknown) => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "state.json"), JSON.stringify(saved));
    return store.loadState();
  };

  it("PRIV-01: one from before versions keeps everything, its feeds too", async () => {
    const loaded = await load(stateBefore);
    expect(loaded).toEqual({ ...stateBefore, cacheVersion: CACHE_VERSION, hosts: {}, announced: [] });
  });

  // The version from before hosts reads GitHub's part at the top, strictly: feeds as they are here, the rest as it was.
  it("PRIV-01: one from before hosts can read what's saved now", async () => {
    const { service, start, saved, github } = harness({}, undefined, { state: stateBefore, mocks: (clock) => [fixtureHost("git.example.com", clock)] });
    // carol has it still.
    github.live.mockImplementation(async (_config, at) => {
      const { data, details } = fixture(at);
      const theirs = builders(at).pr(1, { id: "PR_1", assignees: { nodes: [{ login: "carol" }] } });
      return { data: { ...data, mine: { nodes: [...data.mine.nodes, theirs] } }, details };
    });
    await start();
    await service.get("live");
    await service.get("history");
    const { live, history, groups, ...rest } = JSON.parse(JSON.stringify(saved.at(-1))) as typeof stateBefore;
    const { live: _live, history: _history, groups: _groups, ...before } = stateBefore;
    expect(rest).toMatchObject(before);
    expect(JSON.stringify([live, history, groups, { ...rest, hosts: {} }])).not.toContain("git.example.com");
    expect(groups["acme/shop#103"]).toEqual({ keys: expect.arrayContaining(["acme/shop#90"]), at: expect.any(String) });
    expect(live).toMatchObject({ fetchedAt: expect.any(String), attention: { login: "me", items: expect.any(Array), assigned: expect.any(Array) } });
    expect(live.attention.items.length * live.attention.unclaimed.length).toBeGreaterThan(0);
    for (const issue of live.attention.unclaimed) expect(issue).toMatchObject({ sources: expect.any(Array), openPrs: expect.any(Array) });
    expect(history).toMatchObject({ fetchedAt: expect.any(String), items: expect.any(Array), asks: [{ key: "acme/shop#152", prs: expect.any(Array) }] });
    expect([...live.attention.items, ...history.items].every((item) => Object.hasOwn(SECTIONS, item.section))).toBe(true);
  });

  it.each([CACHE_VERSION + 1, 0, "new"])("PRIV-01: feeds of version %j are fetched again, and nothing else is lost", async (cacheVersion) => {
    // What shows as someone's first fetch runs, and once it's in.
    const shown = async (login: string) => {
      const { service, github, start } = harness({}, never, { state: await load({ ...stateBefore, cacheVersion }) });
      const held = deferred<ReturnType<typeof fixture>>();
      github.live.mockImplementation(() => held.promise);
      await start();
      const first = await now(service);
      const { data, details } = fixture(new Date(START));
      held.resolve({ data: { ...data, viewer: { ...data.viewer, login } }, details });
      await settle();
      return [first, await now(service)];
    };
    const [first, fetched] = await shown("me");
    expect(first).toMatchObject({ doing: [], assigned: [], scopes: stateBefore.scopes, kept: stateBefore.kept });
    expect(first.history.map((item) => item.key)).toContain("acme/shop#153"); // closed when asked, noted, not cached
    expect(notes(first)).not.toEqual([]);
    expect(fetched.dismissed.doing).toBe(1);
    // It's still known whose that was.
    expect(notes((await shown("someone"))[1])).toEqual([]);
  });
});

describe("settings", () => {
  it("SRC-02: saving orgs and repos keeps the rest of config.json", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ orgs: ["old"], nextUp: { repos: ["acme/shop"] }, extra: 1 }));
    const config = await store.saveCoverage(["acme"], ["me/tool"]);
    expect([config.orgs, config.repos]).toEqual([["acme"], ["me/tool"]]);
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8"))).toEqual({ orgs: ["acme"], repos: ["me/tool"], nextUp: { repos: ["acme/shop"] }, extra: 1 });
  });

  it("SRC-01: hosts switched off stay so when anything else is saved", async () => {
    await mkdir(newDir(), { recursive: true });
    await writeFile(join(newDir(), "config.json"), JSON.stringify({ hostsOff: ["git.example.com"] }));
    for (const save of [() => store.saveCoverage(["acme"], []), () => store.saveFollowThreads(true), () => store.saveNextUpFields({ scope: null })])
      expect((await save()).hostsOff).toEqual(["git.example.com"]);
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
    const config = await store.saveNextUpFields({ priority: "Priority", effort: "effort", scope: null });
    expect(config.nextUp).toMatchObject({ repos: ["acme/shop"], priority: { field: "Priority" }, effort: { field: "effort", order: ["Tiny", "Large"] }, scope: null });
    expect(JSON.parse(await readFile(join(newDir(), "config.json"), "utf8")).nextUp.priority).toEqual({ field: "Priority" });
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
