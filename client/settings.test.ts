import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { gitHubOnGh } from "../server/github/source";
import { plugin } from "../server/test-harness";
import type { ConfigStatus } from "../shared/setup";
import { checkedName, COVERAGE_QUERY_KEY, settingsSaving } from "./settings-save";
import { type App, app, cards } from "./test-app";

// Saving in Settings: what's checked on the host first, what config.json keeps after a restart, and what Settings shows
// once saving's done [SRC-02, NXT-04].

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

const GITHUB = { host: "github.com", provider: "github" as const };

// Settings open on the app, as it reads them.
async function settings(config: object = {}) {
  const a = await app({ config });
  await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
  return { ...a, save: settingsSaving(a.queryClient, () => a.calls), at: settingsSaving(a.queryClient, () => a.calls).at(GITHUB) };
}
// What Settings shows.
const shows = (a: App) => a.queryClient.getQueryData<ConfigStatus>(COVERAGE_QUERY_KEY)!;
// What config.json says after a restart.
async function restarted(a: App): Promise<ConfigStatus> {
  return (await plugin({ dir: a.server.dir, adapters: [gitHubOnGh(Date.now)] })).ask<ConfigStatus>("config.coverage");
}
// A name as it's added: checked on GitHub, then saved by the name it has there.
async function add(a: Awaited<ReturnType<typeof settings>>, kind: "org" | "repo", text: string) {
  const checked = await checkedName(a.calls, GITHUB, kind, text, kind === "org" ? shows(a).orgs : shows(a).repos);
  if ("error" in checked) return checked.error;
  await (kind === "org" ? a.at.addOrg(checked.name) : a.at.addRepo(checked.name));
  return null;
}

describe("what the lists cover", () => {
  it("SRC-02: a repository added is checked on GitHub and kept by GitHub's name; the lists then cover only it, also after a restart", async () => {
    site.pr(1);
    site.pr(2, { repo: "acme/web" });
    const a = await settings();
    expect(await add(a, "repo", "github.com/ACME/Shop")).toBeNull();
    expect([shows(a).repos, (await restarted(a)).repos]).toEqual([["acme/shop"], ["acme/shop"]]);
    await a.refresh();
    expect(cards(a.view()).map((item) => item.repo)).toEqual(["acme/shop"]);
  });

  it("SRC-02: removing one keeps the others, and only them", async () => {
    const a = await settings({ orgs: ["acme"], repos: ["acme/shop", "acme/web"] });
    await a.at.removeRepo("acme/web");
    expect([shows(a).repos, (await restarted(a)).repos]).toEqual([["acme/shop"], ["acme/shop"]]);
    await a.at.removeOrg("acme");
    expect([shows(a).orgs, shows(a).repos]).toEqual([[], ["acme/shop"]]);
    expect(await restarted(a)).toMatchObject({ orgs: [], repos: ["acme/shop"] });
  });

  it("SRC-02: a name GitHub doesn't have, or one already listed, is said, and nothing's saved", async () => {
    const a = await settings({ repos: ["acme/shop"] });
    expect(await add(a, "repo", "acme/nope")).toEqual(expect.any(String));
    expect(await add(a, "repo", "ACME/shop")).toBe("acme/shop is already in the list");
    expect([shows(a).repos, (await restarted(a)).repos]).toEqual([["acme/shop"], ["acme/shop"]]);
  });

  it("SRC-02: a save that fails says why, and Settings still shows what config.json has", async () => {
    const a = await settings({ repos: ["acme/shop"] });
    await writeFile(join(a.server.dir, "config.json"), "{ not json");
    await expect(a.at.addRepo("acme/web")).rejects.toThrow();
    expect(shows(a).repos).toEqual(["acme/shop"]);
  });
});

describe("where Next up looks", () => {
  it("NXT-04: my own repositories, an org and a repository are each saved, and removing the org keeps the rest", async () => {
    const a = await settings();
    await a.at.nextUpMine(true);
    await a.at.addNextUpOrg("acme");
    await a.at.addNextUpRepo("acme/web");
    expect([shows(a).nextUp, (await restarted(a)).nextUp]).toEqual([
      { mine: true, orgs: ["acme"], repos: ["acme/web"] },
      { mine: true, orgs: ["acme"], repos: ["acme/web"] },
    ]);
    await a.at.removeNextUpOrg("acme");
    expect((await restarted(a)).nextUp).toEqual({ mine: true, orgs: [], repos: ["acme/web"] });
    expect(shows(a).nextUp).toEqual({ mine: true, orgs: [], repos: ["acme/web"] });
  });

  it("NXT-04: a field picked for a role is kept, and turning one off keeps the other's", async () => {
    const a = await settings();
    await a.at.field("priority", "Priority");
    await a.at.field("effort", null);
    expect([shows(a).fields, (await restarted(a)).fields]).toEqual([
      { priority: "Priority", effort: null },
      { priority: "Priority", effort: null },
    ]);
  });
});

describe("what applies to every host", () => {
  it("ATT-17, WAI-01: following threads and only questions waiting are saved", async () => {
    const a = await settings();
    await a.save.followThreads(true);
    await a.save.onlyQuestionsWait(true);
    expect([shows(a), await restarted(a)]).toEqual([
      expect.objectContaining({ followThreads: true, onlyQuestionsWait: true }),
      expect.objectContaining({ followThreads: true, onlyQuestionsWait: true }),
    ]);
  });
});
