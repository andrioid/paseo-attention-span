import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { mockAdapter, mockHost } from "../server/mock/source";
import { checklistIntro, chooseLabel, coverageTitle, feedLine, hostLines, hostRows, projectsLine } from "../shared/hosts";
import { remoteProjects } from "./sessions";
import { type App, type AppOptions, app } from "./test-app";

// What Settings and the setup checklist say of each host, and the line above the lists, from what the plugin's server says
// of gh, a made-up GitLab and config.json [SRC-07, SET-01, FRESH-01].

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

const HOST = "git.example.com";
// The app with GitLab at git.example.com beside GitHub, as config.json says.
const withGitLab = (config: Record<string, unknown> = {}, options: AppOptions = {}) =>
  app({ config, adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", HOST, Date.now, { has: { login: "me" } })] })], ...options });
const signedOut = () => void (site.me = null);
const noGh = () => void (site.missing = true);

// Settings' rows, with these opened.
const rows = async (a: App, ...opened: string[]) => hostRows((await a.calls.setupStatus({})).hosts, await a.calls.getCoverage({}), new Set(opened));
const texts = async (a: App) => (await rows(a)).map((row) => row.text);
const checklist = async (a: App) => {
  const status = await a.calls.setupStatus({});
  return { lines: hostLines(status), intro: checklistIntro(status), covering: coverageTitle(status), choose: chooseLabel(status), status };
};

describe("settings' hosts", () => {
  it("SRC-07: a row says the sign-in and what's covered there, in its system's words", async () => {
    expect(await texts(await app({ config: { orgs: ["acme"], repos: ["acme/web"] } }))).toEqual(["Signed in as me with gh · 1 organization, 1 repository"]);
    expect(await texts(await app({ config: { repos: ["acme/a", "acme/b"] } }))).toEqual(["Signed in as me with gh · 2 repositories"]);
    expect(await texts(await withGitLab({ orgs: ["acme"] }))).toEqual(["Signed in as me with gh · 1 organization", "Signed in as me with glab · everything that involves you"]);
    expect((await texts(await withGitLab({ gitlab: { groups: ["acme"], projects: ["ops/infra", "ops/app"] } })))[1]).toBe("Signed in as me with glab · 1 group, 2 projects");
  });

  it("SRC-07: a lone host is open and can't fold; of several none is until I open it", async () => {
    expect(await rows(await app())).toMatchObject([{ open: true, folds: false }]);
    const a = await withGitLab();
    expect(await rows(a)).toMatchObject([
      { open: false, folds: true },
      { open: false, folds: true },
    ]);
    expect(await rows(a, "github.com")).toMatchObject([{ open: true }, { open: false }]);
  });

  it("SRC-07: one switched off says so and folds away, and can be switched on", async () => {
    expect((await rows(await withGitLab({ hostsOff: [HOST] }), HOST))[1]).toMatchObject({ text: "Off. Nothing from here is shown or fetched", help: null, on: false, open: false, folds: false });
  });

  it("SRC-07: signed out, or without its CLI, it says why and how, can be switched off, and adds nothing", async () => {
    const a = await app();
    expect(await rows(a)).toMatchObject([{ help: null, on: true, canAdd: true }]);
    signedOut();
    const [out] = await rows(a);
    expect(out).toMatchObject({ help: { label: "Copy command", command: "gh auth login" }, on: true, open: true, canAdd: false });
    expect(out.text).toMatch(/gh auth login/);
    noGh();
    expect(await rows(a)).toMatchObject([{ help: { label: "cli.github.com ↗", url: "https://cli.github.com" }, on: true, open: true, canAdd: false }]);
  });
});

describe("the line above the lists", () => {
  it("FRESH-01: says nothing when the refresh worked; else whether it failed or went without something, each problem behind Details", async () => {
    const a = await app();
    expect(feedLine(a.view().feeds.live)).toBeNull();
    site.breaks = [{ of: site.pr(5), kept: true, type: "INSUFFICIENT_SCOPES", message: "no read:project" }];
    await a.refresh();
    const partly = feedLine(a.view().feeds.live);
    expect(partly).toMatchObject({ text: "Partly updated", lacked: [], plain: [] });
    expect(partly?.problems).toContain("Couldn't tell whether it can merge: acme/shop#5.");
    // The next fails outright: what the last one went without is still missing.
    site.breaks = [{ whole: true, message: "Bad gateway" }];
    await a.refresh();
    const failed = feedLine(a.view().feeds.live);
    expect(failed).toMatchObject({ text: "Couldn't update", problems: ["Bad gateway"], plain: [] });
    expect(failed?.lacked).toContain("Couldn't tell whether it can merge: acme/shop#5.");
  });

  it("SET-01: says without a tap why a feed never loaded, and what to do where I'm signed out or have no CLI; nothing of a host that's off", async () => {
    site.breaks = [{ whole: true, message: "Bad gateway" }];
    const a = await withGitLab();
    const line = async () => feedLine(a.view().feeds.live, await a.calls.setupStatus({}));
    expect((await line())?.plain).toEqual(["github.com: Bad gateway"]);
    site.breaks = [];
    await a.refresh();
    signedOut();
    await a.refresh();
    expect((await line())?.plain.join()).toContain("run gh auth login");
    noGh();
    await a.refresh();
    expect((await line())?.plain.join()).toContain("Install the GitHub CLI");
    const gitLab = mockHost("gitlab", HOST, Date.now, { has: { login: "me" } });
    const off = await app({ config: { hostsOff: ["github.com"] }, adapters: [mockAdapter("gitlab", Date.now, { hosts: [gitLab] })] });
    gitLab.has.down = { live: "GitLab is down" };
    await off.refresh();
    expect(feedLine(off.view().feeds.live, await off.calls.setupStatus({}))).toMatchObject({ text: "Couldn't update", plain: [] });
  });
});

describe("the checklist", () => {
  it("SET-01: says what's missing on a host and how to fix it", async () => {
    const a = await app();
    expect((await checklist(a)).lines).toMatchObject([
      { state: "done", title: "GitHub CLI installed" },
      { state: "done", title: "Signed in to GitHub as me" },
    ]);
    signedOut();
    expect((await checklist(a)).lines).toMatchObject([{ state: "done" }, { state: "missing", title: "Sign in to GitHub", help: { command: "gh auth login" } }]);
    expect((await checklist(a)).intro).toBe("A few things are needed before it can show what's waiting on you.");
    noGh();
    expect((await checklist(a)).lines).toMatchObject([{ state: "missing", title: "Install the GitHub CLI", help: { url: "https://cli.github.com" } }]);
  });

  it("SET-01, SRC-07: a host that's off isn't said while another is on; with every host off, each can be switched on there, and nothing has failed", async () => {
    expect((await checklist(await withGitLab({ hostsOff: ["github.com"] }))).lines.map(({ title }) => title)).not.toContain("github.com is switched off");
    const off = await checklist(await withGitLab({ hostsOff: ["github.com", HOST] }));
    expect(off.lines).toMatchObject(["github.com", HOST].map((host) => ({ state: "optional", title: `${host} is switched off`, help: { label: "Switch on", switchOn: host } })));
    expect(off.intro).toBe("Every host is switched off, so there's nothing to show.");
  });

  it("SET-01: says what's covered on each host that's on, and anything not chosen is covered whole", async () => {
    const covering = async (config: Record<string, unknown>, gitLab = true) => (await checklist(gitLab ? await withGitLab(config) : await app({ config }))).covering;
    expect(await covering({}, false)).toBe("Covering everything on GitHub that involves you");
    expect(await covering({ orgs: ["acme"], repos: ["acme/web"] }, false)).toBe("Covering acme, acme/web");
    expect(await covering({ orgs: ["acme"], repos: ["acme/web"] })).toBe("Covering acme, acme/web, and everything on git.example.com that involves you");
    expect(await covering({ orgs: ["acme"], repos: ["acme/web"], hostsOff: [HOST] })).toBe("Covering acme, acme/web");
    expect(await covering({ orgs: ["acme"], repos: ["acme/web"], gitlab: { groups: ["ops"] } })).toBe("Covering acme, acme/web, ops on git.example.com");
    expect(await covering({ gitlab: { groups: ["ops"] } })).toBe("Covering ops on git.example.com, and everything on GitHub that involves you");
    expect(await covering({ orgs: ["acme"], hostsOff: ["github.com"] })).toBe("Covering everything on git.example.com that involves you");
  });

  it("SET-01: the way to settings names what's chosen there in the words of the one system that's on", async () => {
    expect([(await checklist(await app())).choose, (await checklist(await withGitLab())).choose, (await checklist(await withGitLab({ hostsOff: ["github.com"] }))).choose]).toEqual([
      "Choose orgs and repos",
      "Choose what's covered",
      "Choose groups and projects",
    ]);
  });

  it("SET-01: counts Paseo's projects on any host that's on, and none on a host that's off", async () => {
    const says = async (a: App) =>
      projectsLine(
        await a.calls.setupStatus({}),
        (await remoteProjects(a.paseo.api as never)).map(({ repo }) => repo),
      );
    expect(await says(await app({ projects: ["acme/shop", `${HOST}/acme/shop`] }))).toMatchObject({ state: "done", title: "1 Paseo project with a GitHub remote" });
    expect(await says(await withGitLab({}, { projects: [`${HOST}/acme/shop`] }))).toMatchObject({
      state: "done",
      title: expect.stringMatching(/^1 Paseo project with .*github\.com or git\.example\.com/),
    });
    expect(await says(await withGitLab({ hostsOff: ["github.com"] }, { projects: ["acme/shop"] }))).toMatchObject({
      state: "optional",
      title: "No Paseo projects with a remote on git.example.com yet",
    });
  });
});
