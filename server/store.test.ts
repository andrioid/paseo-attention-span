import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createStore, type Store } from "./store";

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
