import { describe, expect, it } from "vitest";
import { GH } from "../server/setup";
import { checklistIntro, hostLines, hostRows } from "./hosts";
import type { CliStatus, HostStatus, SetupStatus } from "./setup";

const IN: CliStatus = { found: true, login: "me", error: null };
const OUT: CliStatus = { found: true, login: null, error: "not logged in" };
const NONE: CliStatus = { found: false, login: null, error: "no gh" };
const github = (status: CliStatus | null = IN, off = false): HostStatus => ({ host: "github.com", off, cli: GH, status, covers: true });
const forge = (off = false): HostStatus => ({ host: "git.example.com", off, cli: { ...GH, name: "forge" }, status: off ? null : IN, covers: false });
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

  it("SRC-07: a lone host is open and can't be folded; of several none is until I open it", () => {
    expect(rows([github()])).toMatchObject([{ open: true, folds: false }]);
    expect(rows([github(), forge()])).toMatchObject([{ open: false, folds: true }, { open: false, folds: false }]);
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

describe("the checklist's hosts", () => {
  it("SET-01: says what's missing and how to fix it", () => {
    expect(hostLines(setup(github()))).toMatchObject([{ state: "done", title: "GitHub CLI installed" }, { state: "done", title: "Signed in to GitHub as me" }]);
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
