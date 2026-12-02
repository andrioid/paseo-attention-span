import { describe, expect, it } from "vitest";
import { GH } from "../server/github/setup";
import { checklistIntro, chooseLabel, coverageTitle, feedLine, hostLines, hostRows, projectsLine, waitHint } from "./hosts";
import { feed } from "./test-builders";
import type { CliStatus, HostStatus, SetupStatus } from "./setup";

const IN: CliStatus = { found: true, login: "me", error: null };
const OUT: CliStatus = { found: true, login: null, error: "not logged in" };
const NONE: CliStatus = { found: false, login: null, error: "no gh" };
const github = (status: CliStatus | null = IN, off = false): HostStatus => ({ host: "github.com", provider: "github", off, cli: GH, status, covers: true });
const forge = (off = false): HostStatus => ({ host: "git.example.com", provider: "gitlab", off, cli: { ...GH, name: "forge" }, status: off ? null : IN, covers: false });
const chosen = { orgs: ["acme"], repos: ["acme/web"] };
const rows = (hosts: HostStatus[], opened: string[] = [], config = chosen) => hostRows(hosts, config, new Set(opened));
const setup = (...hosts: HostStatus[]) => ({ hosts, config: { error: null } }) as SetupStatus;

describe("settings' hosts", () => {
  it("SRC-07: a row says the sign-in and the coverage", () => {
    const text = (config: typeof chosen) => rows([github()], [], config)[0].text;
    expect(text(chosen)).toBe("Signed in as me with gh · 1 organization, 1 repository");
    expect(text({ orgs: [], repos: ["acme/a", "acme/b"] })).toBe("Signed in as me with gh · 2 repositories");
    expect(text({ orgs: [], repos: [] })).toBe("Signed in as me with gh · everything that involves you");
    // What's chosen in config.json is GitHub's.
    expect(rows([github(), forge()])[1].text).toBe("Signed in as me with forge · everything that involves you");
  });

  it("SRC-07: what's chosen on GitLab is said of its host in its words, and can be opened, signed out too", () => {
    const gitlab = { orgs: ["acme"], repos: ["ops/infra", "ops/app"], nextUp: { mine: false, orgs: [], repos: [] }, fields: {} };
    const on = (status: CliStatus, config: Parameters<typeof hostRows>[1]) => hostRows([github(), { ...forge(), status, covers: true }], config, new Set(["git.example.com"]))[1];
    expect(on(IN, { ...chosen, gitlab }).text).toBe("Signed in as me with forge · 1 group, 2 projects");
    expect(on(IN, chosen).text).toBe("Signed in as me with forge · everything that involves you");
    expect(on(OUT, { ...chosen, gitlab })).toMatchObject({ open: true, canAdd: false });
  });

  it("SRC-07: a lone host is open and can't be folded; of several none is until I open it", () => {
    expect(rows([github()])).toMatchObject([{ open: true, folds: false }]);
    expect(rows([github(), forge()])).toMatchObject([
      { open: false, folds: true },
      { open: false, folds: false },
    ]);
    expect(rows([github(), forge()], ["github.com", "git.example.com"])).toMatchObject([{ open: true, folds: true }, { open: false }]);
  });

  it("SRC-07: one switched off says so and folds away, whatever its sign-in, and can be switched on", () => {
    expect(rows([github(null, true)], ["github.com"])).toMatchObject([{ text: "Off. Nothing from here is shown or fetched", help: null, on: false, open: false, folds: false }]);
  });

  it("SRC-07: signed out or without its CLI, it says why and how, can be switched off, and keeps what's chosen but adds nothing", () => {
    const [out] = rows([github(OUT)]);
    expect(out).toMatchObject({ help: { label: "Copy command", command: "gh auth login" }, on: true, open: true, canAdd: false });
    expect(out.text).toMatch(/Run gh auth login .*not logged in/);
    expect(rows([github(NONE)])).toMatchObject([{ help: { label: "cli.github.com ↗", url: "https://cli.github.com" }, on: true, open: true, canAdd: false }]);
    expect(rows([github()])).toMatchObject([{ help: null, on: true, canAdd: true }]);
  });
});

describe("the line above the lists", () => {
  const error = "GitHub didn't answer";
  const [failed, partly] = [feed({ error, problems: [error, "Couldn't look up acme/shop#1."], lacked: ["Couldn't look up acme/shop#1."] }), feed({ problems: ["Couldn't look up acme/shop#1."] })];

  it("FRESH-01: says in short whether the last refresh failed or went without something, each problem behind Details; nothing when it worked", () => {
    expect(feedLine(feed())).toBeNull();
    expect(feedLine(failed)).toEqual({ text: "Couldn't update", problems: [error], lacked: failed.lacked, plain: [] });
    expect(feedLine(partly)).toEqual({ text: "Partly updated", problems: partly.problems, lacked: [], plain: [] });
  });

  it("GH-01: says it's waiting where a provider asked for that, from a server that doesn't say who", () => {
    expect(feedLine(feed({ error, problems: [error], waiting: true }))?.text).toMatch(/waiting/i);
  });

  it("GH-01: says nothing when a host asking to wait is the only problem, and stays for the rest", () => {
    const wait = "Bitbucket: Bitbucket takes no requests for the next 40 s, as there were too many.";
    const sites = [{ name: "GitHub" }, { name: "Bitbucket", until: "2026-12-02T10:42:00Z" }];
    expect(feedLine(feed({ error: wait, problems: [wait], waiting: true, sites }))).toBeNull();
    expect(feedLine(feed({ error: wait, problems: [wait, "Couldn't look up acme/shop#1."], lacked: ["Couldn't look up acme/shop#1."], waiting: true, sites }))?.text).toMatch(/waiting/i);
    expect(feedLine(feed({ error: `${wait}; ${error}`, problems: [wait, error], sites }))?.text).toBe("Couldn't update");
  });

  it("SET-01: says without a tap why a feed never loaded, and what to do where I'm signed out", () => {
    expect(feedLine(feed({ error, fetchedAt: null }))?.plain).toEqual([error]);
    expect(feedLine(failed, setup(github(OUT), forge()))?.plain.join()).toContain("run gh auth login");
    expect(feedLine(failed, setup(github(NONE), forge()))?.plain.join()).toContain("Install the GitHub CLI");
    expect(feedLine(failed, setup(github(), forge(true)))?.plain).toEqual([]);
  });
});

describe("the header's warning", () => {
  const at = (hours: number, minutes: number) => new Date(2026, 11, 2, hours, minutes).toISOString();

  it("GH-01: names the host that asked to wait, until when in the device's time, and the hosts that update as usual", () => {
    const hint = waitHint(feed({ sites: [{ name: "GitHub" }, { name: "GitLab" }, { name: "Bitbucket", until: at(10, 42) }, { name: "Jira" }] }));
    expect(hint).toMatch(/^Bitbucket asked for no more requests until 10:42\b.*, so its cards may be behind\. GitHub, GitLab and Jira update as usual\.$/);
  });

  it("GH-01: names each host that asked to wait with its own time, and no others when none is left", () => {
    const hint = waitHint(
      feed({
        sites: [
          { name: "GitLab", until: at(9, 5) },
          { name: "Jira", until: at(9, 30) },
        ],
      }),
    );
    expect(hint).toMatch(/^GitLab asked for no more requests until 9:05\b.* and Jira until 9:30\b.*, so their cards may be behind\.$/);
  });

  it("GH-01: shows nothing while no host asked to wait, or from a server that doesn't say who", () => {
    expect(waitHint(feed())).toBeNull();
    expect(waitHint(feed({ error: "x", problems: ["x"], waiting: true }))).toBeNull();
  });
});

describe("the checklist's hosts", () => {
  it("SET-01: says what's missing and how to fix it", () => {
    expect(hostLines(setup(github()))).toMatchObject([
      { state: "done", title: "GitHub CLI installed" },
      { state: "done", title: "Signed in to GitHub as me" },
    ]);
    expect(hostLines(setup(github(OUT)))).toMatchObject([{ state: "done" }, { state: "missing", title: "Sign in to GitHub", help: { command: "gh auth login" } }]);
    expect(hostLines(setup(github(NONE)))).toMatchObject([{ state: "missing", title: "Install the GitHub CLI", help: { url: "https://cli.github.com" } }]);
    expect(hostLines(setup(github(null, true), forge())).map(({ title }) => title)).not.toContain("github.com is switched off");
  });

  it("SET-01, SRC-07: with every host off, each can be switched on there, and nothing has failed", () => {
    const off = setup(github(null, true), forge(true));
    expect(hostLines(off)).toMatchObject(["github.com", "git.example.com"].map((host) => ({ state: "optional", title: `${host} is switched off`, help: { label: "Switch on", switchOn: host } })));
    expect(checklistIntro(off)).toBe("Every host is switched off, so there's nothing to show.");
    expect(checklistIntro(setup(github(OUT)))).toBe("A few things are needed before it can show what's waiting on you.");
  });
});

describe("the checklist on what's covered", () => {
  const covering = (hosts: HostStatus[], config: typeof chosen) => coverageTitle({ hosts, config } as SetupStatus);
  const none = { orgs: [], repos: [] };

  it("SET-01: what's chosen is GitHub's; any other host is covered whole, and one that's off isn't said", () => {
    expect(covering([github()], none)).toBe("Covering everything on GitHub that involves you");
    expect(covering([github()], chosen)).toBe("Covering acme, acme/web");
    expect(covering([github(), forge()], chosen)).toBe("Covering acme, acme/web, and everything on git.example.com that involves you");
    expect(covering([github(), forge(true)], chosen)).toBe("Covering acme, acme/web");
    const gitlab = { ...none, orgs: ["ops"] } as never;
    expect(coverageTitle({ hosts: [github(), { ...forge(), covers: true }], config: { ...chosen, gitlab } } as unknown as SetupStatus)).toBe("Covering acme, acme/web, ops on git.example.com");
    expect(coverageTitle({ hosts: [github(), { ...forge(), covers: true }], config: { ...none, gitlab } } as unknown as SetupStatus)).toBe(
      "Covering ops on git.example.com, and everything on GitHub that involves you",
    );
    expect(covering([github(null, true), forge()], chosen)).toBe("Covering everything on git.example.com that involves you");
  });

  it("SET-01: a project counts on any host that's on, and what having none means is true there", () => {
    const says = (hosts: HostStatus[], ...repos: string[]) => projectsLine({ hosts }, repos);
    expect(says([github()], "acme/shop", "git.example.com/acme/shop")).toMatchObject({ state: "done", title: "1 Paseo project with a GitHub remote" });
    expect(says([github(), forge()], "git.example.com/acme/shop")).toMatchObject({ state: "done", title: expect.stringMatching(/^1 Paseo project with .*github\.com or git\.example\.com/) });
    expect(says([github(null, true), forge()], "acme/shop")).toMatchObject({ state: "optional", detail: expect.not.stringContaining("Next up") });
  });

  it("SET-01: the way to settings names what's chosen there in the words of the one system that's on", () => {
    expect(chooseLabel(setup(github()))).toBe("Choose orgs and repos");
    expect(chooseLabel(setup(github(), forge()))).toBe("Choose what's covered");
    expect(chooseLabel(setup(github(IN, true), forge()))).toBe("Choose groups and projects");
  });
});
