import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { GITHUB_HOST } from "../shared/identity";
import { changeModel, endedModel, personAt } from "../shared/test-builders";
import { mockHost } from "./mock/source";
import { createStore, STATE_VERSION, type Store } from "./store";
import { at, doing, harness, HOST, inFiles, MINUTE, notes, ours, settle } from "./test-harness";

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

// What shows after a start from state.json as another version saved it, on GitHub and a mock GitLab, each with two PRs of
// mine, #5 and #7, and #6 merged by dave an hour ago.
describe("a state saved by another version", () => {
  const world = (host: string, key: (key: string) => string) => ({
    login: "me",
    live: {
      mine: [5, 7].map((number) => changeModel(key(`acme/shop#${number}`), personAt("me", host), { id: `${host}-${number}` })),
      ended: [endedModel(key("acme/shop#6"), personAt("dave", host), { id: `${host}-6`, mergedAt: at(-60 * MINUTE), closedAt: at(-60 * MINUTE) })],
    },
  });
  const setUp = (files: Store) => harness({ refreshMinutes: 60 }, { gitHub: world(GITHUB_HOST, (key) => key), mocks: (clock) => [mockHost("gitlab", HOST, clock, { has: world(HOST, ours) })], files });
  const started = async (files: Store) => {
    const h = setUp(files);
    await h.start();
    return h;
  };
  const shown = (view: AttentionView) => ({
    doing: doing(view),
    unread: notes(view).map((note) => note.change?.key),
    kept: view.kept?.map((row) => row.name),
  });
  const WEEK = 7 * 24 * 60 * MINUTE;
  const fixture = async () => JSON.parse(await readFile(join(import.meta.dirname, "fixtures", "state-version-1.json"), "utf8")) as unknown;

  it("PRIV-01, ATT-08, HIS-07, ATT-22: version 1's dismissals, Got its and kept rows hold on each host once its lists are fetched again, and after a restart", async () => {
    const h = await started(await inFiles(await fixture()));
    const kept = { doing: ["acme/shop#7", ours("acme/shop#7")], unread: [], kept: ["tax-tables", "rates"] };
    expect(shown(await h.service.get("live"))).toEqual(kept);
    const again = h.restarted();
    await again.start();
    expect(shown(await again.get("live"))).toEqual(kept);
  });

  it("PRIV-01, ATT-08: version 1's dismissals older than History's weeks are still mine after another account signed in first", async () => {
    const h = setUp(await inFiles(await fixture()));
    h.jump(6 * WEEK);
    const hosts = [h.github, ...h.mocks];
    const mine = hosts.map((host) => host.has.live);
    for (const host of hosts) Object.assign(host.has, { login: "someone", live: {} });
    await h.start();
    expect(doing(await h.service.get("live"))).toEqual([]);
    hosts.forEach((host, at) => Object.assign(host.has, { login: "me", live: mine[at] }));
    await h.service.get("live");
    await settle();
    expect(doing(await h.service.get("live"))).toEqual(["acme/shop#7", ours("acme/shop#7")]);
  });

  it.each([
    ["a newer version's", { version: STATE_VERSION + 1, hosts: { [GITHUB_HOST]: { dismissed: { "acme/shop#5": { at: "9999", section: "ready" } } } } }],
    ["one from before versions", { dismissed: { "acme/shop#5": { at: "9999", section: "ready" } } }],
    ["one that isn't an object", ["acme/shop#5"]],
  ])("PRIV-01: %s starts fresh", async (_what, file) => {
    const h = await started(await inFiles(file));
    expect(shown(await h.service.get("live"))).toEqual({ doing: ["acme/shop#5", "acme/shop#7", ours("acme/shop#5"), ours("acme/shop#7")], unread: ["acme/shop#6", ours("acme/shop#6")], kept: [] });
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
