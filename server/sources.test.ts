import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { blocks, checklistIntro, coverageTitle, hostLines, hostNotice, hostRows, projectsLine } from "../shared/hosts";
import { modeAt, sourcesAt, sourceSummary } from "../shared/sources";
import { issueOffers } from "../shared/item-view";
import { changeModel, closedIssueModel, issueModel, mergedChangeModel, personAt } from "../shared/test-builders";
import { COVERAGE_QUERY_KEY, checkedName, settingsSaving } from "../client/settings-save";
import { SETUP_QUERY_KEY, switchHostMutation } from "../client/host-switch";
import { remoteProjects } from "../client/sessions";
import { type App, app, cards, nextUp } from "../client/test-app";
import { coverage } from "./mock/made-up";
import { mockAdapter, type MockHas, mockHost, type MockHost } from "./mock/source";
import { plugin, settle } from "./test-harness";
import type { ConfigStatus, SetupStatus } from "../shared/setup";

// Where it looks and what it says when it can't: hosts signed in to, what's covered, switching one off, the checklist
// [SRC-01…SRC-08, SET-01]. The app runs over a made-up GitHub, with a made-up host of another system beside it.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const HOST = "git.example.com";
const at = (host: string, provider: "gitlab" | "bitbucket" | "jira", live: MockHas["live"] = {}, history: MockHas["history"] = {}) => mockHost(provider, host, Date.now, { has: { live, history } });
const beside = (other: MockHost, config: object = {}, projects?: string[]) => app({ has: {}, config, projects, adapters: [mockAdapter(other.provider, Date.now, { hosts: [other] })] });
const status = (a: App) => a.calls.setupStatus({});
const rows = async (a: App) => hostRows((await status(a)).hosts, await a.calls.getCoverage({}), new Set()).map(({ text }) => text);
const again = (a: App, other: MockHost) => plugin({ dir: a.server.dir, adapters: [mockAdapter("github", Date.now, { hosts: [a.github] }), mockAdapter(other.provider, Date.now, { hosts: [other] })] });

it("SRC-01, SRC-02: a name is checked where it lives as it's added and kept by its name there, per host; a typo or one listed already is said and not saved", async () => {
  const lab = at(HOST, "gitlab");
  const a = await beside(lab);
  a.github.source.checkCoverage = coverage({ org: ["acme"], repo: ["acme/shop"] }, (_kind, name) => `${name} isn't on GitHub`);
  await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
  const save = settingsSaving(a.queryClient, () => a.calls);
  const add = async (place: { host: string; provider: "github" | "gitlab" }, text: string, listed: string[]) => {
    const checked = await checkedName(a.calls, place, "repo", text, listed);
    return "error" in checked ? checked.error : (await save.at(place).addRepo(checked.name), null);
  };
  const github = { host: "github.com", provider: "github" as const };
  expect(await add(github, "ACME/Shop", [])).toBeNull();
  expect([await add(github, "acme/nope", ["acme/shop"]), await add(github, "ACME/shop", ["acme/shop"])]).toEqual(["acme/nope isn't on GitHub", "acme/shop is already in the list"]);
  expect(await add({ host: HOST, provider: "gitlab" }, "ops/infra", [])).toBeNull();
  const kept = await (await again(a, lab)).ask<ConfigStatus>("config.coverage");
  expect([kept.repos, JSON.stringify(kept)]).toEqual([["acme/shop"], expect.stringContaining('"ops/infra"')]);
});

it("SRC-07: each host's row says who's signed in and what's covered, in its system's words; signed out, how to sign in", async () => {
  const a = await beside(at(HOST, "gitlab"), { orgs: ["acme"], gitlab: { groups: ["ops"], projects: ["ops/infra", "ops/app"] } });
  expect(await rows(a)).toEqual(["Signed in as me with gh · 1 organization", "Signed in as me with glab · 1 group, 2 projects"]);
  a.github.has.login = null;
  expect((await rows(a))[0]).toMatch(/gh auth login/);
});

it("SET-02: each source shows once, saying what shows from it, whether Next up suggests from it and where its code lives, whichever lists name it", async () => {
  const config = { orgs: ["acme"], repos: ["solo/app"], nextUp: { repos: ["acme/issues"] }, codeRepos: { "acme/issues": ["acme/shop", "acme/web"] } };
  const a = await beside(at(HOST, "gitlab"), config);
  const sources = async (from: App) => {
    const [{ hosts }, coverage] = [await status(from), await from.calls.getCoverage({})];
    const github = hosts.find(({ host }) => host === "github.com")!;
    return sourcesAt(github, coverage).map((source) => [source.name, sourceSummary(source, github, modeAt(github, coverage))]);
  };
  expect(await sources(a)).toEqual([
    ["acme", "Involving me"],
    ["solo/app", "Involving me"],
    ["acme/issues", "Via acme · Next up · 2 code repos"],
  ]);
  await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
  const save = settingsSaving(a.queryClient, () => a.calls);
  await save.codeRepo("acme/issues", "acme/web", true);
  await save.at({ host: "github.com", provider: "github" }).mode("coverage");
  expect((await sources(a)).at(-1)).toEqual(["acme/issues", "Via acme · Next up · Code in acme/shop"]);
  expect((await sources(a))[1]).toEqual(["solo/app", "Involving me · Next up"]);
});

it("NXT-16: taking the last listed source off, in a file from before Next up had a mode, leaves it suggesting none, after a restart too", async () => {
  const lab = at(HOST, "gitlab");
  const a = await beside(lab, { orgs: ["acme"], nextUp: { repos: ["acme/api"] } });
  await a.queryClient.fetchQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => a.calls.getCoverage({}) });
  await settingsSaving(a.queryClient, () => a.calls)
    .at({ host: "github.com", provider: "github" })
    .removeNextUpRepo("acme/api");
  const github = (setup: SetupStatus, coverage: ConfigStatus) =>
    modeAt(
      setup.hosts.find(({ host }) => host === "github.com")!,
      coverage,
    );
  const restarted = await again(a, lab);
  const after = github(await restarted.ask<SetupStatus>("setup.status"), await restarted.ask<ConfigStatus>("config.coverage"));
  expect([github(await status(a), await a.calls.getCoverage({})), after]).toEqual(["listed", "listed"]);
});

it("SET-03: a broken connection that's on is what needs me, with how to fix it; nothing does while every one works, or once it's switched off", async () => {
  const a = await beside(at(HOST, "gitlab"));
  const needs = async () => hostRows((await status(a)).hosts, await a.calls.getCoverage({}), new Set()).flatMap(({ host, on, help }) => (on && help ? [[host, help.label]] : []));
  expect(await needs()).toEqual([]);
  a.github.has.login = null;
  expect(await needs()).toEqual([["github.com", "Copy command"]]);
  await a.calls.setHost({ host: "github.com", on: false });
  expect(await needs()).toEqual([]);
});

it("SRC-07: switched off, nothing from a host is shown or fetched and what's chosen there is kept; on again, it's back", async () => {
  const lab = at(HOST, "gitlab", { mine: [changeModel(`${HOST}/ops/app#1`, personAt("me", HOST))] });
  const a = await beside(lab, { gitlab: { groups: ["ops"] } });
  const theirs = () => cards(a.view()).filter((item) => item.repo.startsWith(HOST)).length;
  await a.calls.setHost({ host: HOST, on: false });
  const fetched = vi.spyOn(lab.source, "live");
  await a.refresh();
  expect([theirs(), fetched.mock.calls.length, (await rows(a))[1]]).toEqual([0, 0, "Off. Nothing from here is shown or fetched"]);
  await a.calls.setHost({ host: HOST, on: true });
  await a.refresh();
  expect([theirs(), (await rows(a))[1]]).toEqual([1, "Signed in as me with glab · 1 group"]);
});

it("SRC-07: a switch stays where it is while saving and moves once the server says so; a quick tap isn't sent while one is held, and the last tap is what's left (#113)", async () => {
  const a = await app({ has: {} });
  await a.queryClient.fetchQuery({ queryKey: SETUP_QUERY_KEY, queryFn: () => status(a) });
  const mutation = switchHostMutation(a.queryClient, (tap) => a.calls.setHost(tap));
  const tap = (on: boolean) => a.queryClient.getMutationCache().build(a.queryClient, mutation).execute({ host: "github.com", on });
  const shown = () => a.queryClient.getQueryData<SetupStatus>(SETUP_QUERY_KEY)!.hosts[0].off;
  const onServer = async () => (await a.server.ask<SetupStatus>("setup.status")).hosts[0].off;
  const release = a.hold("config.set-host", "answered");
  const first = tap(false);
  const second = tap(true);
  await vi.waitFor(async () => expect(await onServer()).toBe(true));
  await settle();
  expect([shown(), await onServer()]).toEqual([false, true]);
  release();
  await Promise.all([first, second]);
  expect([shown(), await onServer()]).toEqual([false, false]);
});

it("SRC-07, SET-01: with every host off there's nowhere to look, nothing is calm, and the checklist offers to switch each on", async () => {
  const a = await beside(at(HOST, "gitlab"), { hostsOff: ["github.com", HOST] });
  const off = await status(a);
  expect([blocks(off), checklistIntro(off)]).toEqual([true, "Every host is switched off, so there's nothing to show."]);
  expect(hostLines(off).map(({ help }) => help && "switchOn" in help && help.switchOn)).toEqual(["github.com", HOST]);
  expect(a.screen().calm.doing).toBe(false);
});

it("SRC-07: a host signed in to since is named once; Got it is for good, also after a restart", async () => {
  const lab = mockHost("gitlab", HOST, Date.now, { has: { login: null } });
  const a = await beside(lab);
  const notice = async () => ((await a.poll()).newHost ? hostNotice(a.view().newHost!) : null);
  lab.has.login = "me";
  await status(a);
  expect(await notice()).toBe(`Attention Span now shows your work on ${HOST} too, with the sign-in glab has.`);
  await a.calls.gotItHost({ host: HOST });
  const restarted = await again(a, lab);
  expect([await notice(), (await restarted.ask<{ newHost?: unknown }>("attention.get", { cached: true })).newHost]).toEqual([null, undefined]);
});

it("SET-01: says what's missing and how to fix it, and a config.json that can't be read, still saying who I am", async () => {
  const a = await app({ has: {} });
  a.github.has.login = null;
  expect(hostLines(await status(a)).map(({ title, help }) => `${title}${help && "command" in help ? `: ${help.command}` : ""}`)).toEqual(["GitHub CLI installed", "Sign in to GitHub: gh auth login"]);
  a.github.has.login = "me";
  await writeFile(join(a.server.dir, "config.json"), "{ not json");
  const broken = await status(a);
  expect([blocks(broken), broken.config.error, hostLines(broken)[1].title]).toEqual([true, expect.stringMatching(/Can't read .*config\.json/), "Signed in to GitHub as me"]);
});

it("SET-01: says what it covers on each host that's on, and how many of my Paseo projects are there", async () => {
  const a = await beside(at(HOST, "gitlab"), { orgs: ["acme"], gitlab: { groups: ["ops"] } }, ["acme/shop", `${HOST}/ops/app`, "elsewhere.example/x/y"]);
  const now = await status(a);
  const repos = (await remoteProjects(a.paseo.api as never)).map(({ repo }) => repo);
  expect([coverageTitle(now), projectsLine(now, repos).title]).toEqual([`Covering acme, ops on ${HOST}`, `2 Paseo projects with a remote on github.com or ${HOST}`]);
});

it("SET-01: a Jira site isn't offered as where a project's remote can be", async () => {
  const a = await beside(at("acme.atlassian.net", "jira"), {}, ["acme/shop"]);
  const repos = (await remoteProjects(a.paseo.api as never)).map(({ repo }) => repo);
  expect(projectsLine(await status(a), repos).title).toBe("1 Paseo project with a GitHub remote");
  await a.calls.setHost({ host: "github.com", on: false });
  expect(projectsLine(await status(a), repos)).toMatchObject({ state: "optional", title: "No host with code is on" });
});

it("SRC-06: Bitbucket's pull requests of mine and those asking for my review show in Doing and Waiting, and my merged ones in History", async () => {
  const [me, bob] = [personAt("me", "bitbucket.org"), personAt("bob", "bitbucket.org")];
  const key = (number: number) => `bitbucket.org/acme/shop#${number}`;
  const mine = [changeModel(key(1), me, { decision: "approved" }), changeModel(key(2), me, { decision: "undecided", requested: [bob] })];
  const bitbucket = at("bitbucket.org", "bitbucket", { mine, reviews: [changeModel(key(3), bob, { requested: [me] })] }, { merged: [mergedChangeModel(key(4), new Date().toISOString())] });
  const view = (await beside(bitbucket)).view();
  const where = (items: { key: string; section: string }[]) => items.map(({ key, section }) => `${key.split("#")[1]}:${section}`).join();
  const shown = [view.doing.flatMap(({ items }) => items), view.waiting.flatMap(({ items }) => items), view.history].map(where);
  expect(shown).toEqual(["3:review,1:ready", expect.stringMatching(/^2:/), "4:done"]);
});

it("SRC-08: Jira's issues assigned to me and the unclaimed ones are in Next up, with Claim or Unclaim, and those I finished in History", async () => {
  const SITE = "acme.atlassian.net";
  const jira = at(SITE, "jira", { assigned: [issueModel(`${SITE}/OPS-1`, { title: "Mine" })], unclaimed: [issueModel(`${SITE}/OPS-2`, { title: "Free" })] });
  jira.has.history = { closed: [closedIssueModel(`${SITE}/OPS-3`, new Date().toISOString(), { title: "Done" })] };
  const view = (await beside(jira)).view();
  const offers = nextUp(view).map((issue) => `${issue.title}: ${issueOffers(issue, view.unclaimed.includes(issue), view).claims ? "Claim" : "Unclaim"}`);
  expect([offers, view.history.map(({ title }) => title)]).toEqual([["Mine: Unclaim", "Free: Claim"], ["Done"]]);
});
