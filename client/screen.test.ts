import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { check, gitHub } from "../server/github/fake";
import { type MockHas, mockAdapter, mockHost } from "../server/mock/source";
import { QueryObserver } from "@tanstack/react-query";
import { type AttentionView, type Item, type ItemDetails, itemSessions } from "../shared/attention";
import { failingList, groupLabel, rerunHistory, summarizeRerun } from "../shared/checks";
import { linkList, shortValue } from "../shared/format";
import { placeText } from "../shared/places";
import { alsoWaitingOn, cardStack, cardWhen, copiesLink, nudgeLead, openLabels, rerunState, sessionBadge, sessionSignal, sheetPlan, soleStep, stackMetaChips, waitChips } from "../shared/item-view";
import { issueUrl } from "../shared/identity";
import { inProgressEntries, withInProgress } from "../shared/in-progress";
import type { PaseoAgentEntry } from "../shared/linked-sessions";
import { providerAt } from "../shared/systems";
import { changeModel, issueModel, paseoAgent, paseoWorkspace, personAt, startedAgent } from "../shared/test-builders";
import { closeReasons, numberOf } from "../shared/words";
import { fetchTarget, itemDetailsQueries } from "./details";
import { type App, type AppOptions, app, cards } from "./test-app";

// What the screen shows of the cards: their sheets' lines, their chips and times, Waiting's groups and nudges, and each
// tab's count [ATT-06, ATT-11, SES-03, WAI-01, ATT-09].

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

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const pull = (number: number) => site.prs.find((one) => one.number === number)!;
const shown = (a: App, number: number) => [...cards(a.view()), ...a.view().history].find((item) => item.number === number)!;
const sessionsOn = (a: App, item: Item) => itemSessions(a.sessions(), item);

// A card's sheet as it reads, top to bottom: a session's line names it, a question ends in "…", work kept apart is marked.
function sheet(a: App, number: number): string[] {
  const item = shown(a, number);
  return sheetPlan(item, sessionsOn(a, item), a.view()).map((step) => {
    switch (step.kind) {
      case "session":
        return `${step.label} (session ${step.agent.id})`;
      case "ask":
        return `${step.label}…`;
      case "rerun":
        return step.label;
      case "action":
        return step.housekeeping ? `${step.label} [apart]` : step.label;
      case "github":
        return step.pr ? `Open issue | Open PR #${step.pr.number}` : "Open on GitHub";
      case "start":
        return step.any ? "Start another session…" : "Start a session…";
      case "dismiss":
        return "Dismiss [apart]";
    }
  });
}
// What the sheet says under an action's line.
const detail = (a: App, number: number, label: string) =>
  sheetPlan(shown(a, number), [], a.view()).flatMap((step) => ((step.kind === "ask" || step.kind === "action") && step.label === label ? [step.detail] : []))[0];
// Starts the session `kind` from card #`number`, as its sheet's line does.
async function start(a: App, number: number, kind: "fix" | "review") {
  await a.listSessions();
  await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).act(shown(a, number), kind));
}

describe("a card's sheet", () => {
  it("SES-02, SES-03: an action that starts a session asks first, until its session runs; then the session takes its line", async () => {
    site.pr(5, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    const a = await app();
    expect(sheet(a, 5)).toEqual(["Fix CI…", "Rerun failed jobs", "Open on GitHub", "Start a session…", "Dismiss [apart]"]);
    await start(a, 5, "fix");
    expect(sheet(a, 5)).toEqual(["Fix CI (session a2)", "Rerun failed jobs", "Open on GitHub", "Start another session…", "Dismiss [apart]"]);
  });

  it("SES-03, ATT-07: sessions none of its actions would start lead, named for what started them", async () => {
    site.pr(5, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    const a = await app();
    a.paseo.agents.push(startedAgent("a0", "acme/shop#5", "start"), startedAgent("a2", "acme/shop#5", "rebase"));
    await a.listSessions();
    expect(sheet(a, 5).slice(0, 3)).toEqual(["Continue session (session a0)", "Rebase (session a2)", "Fix CI…"]);
  });

  it("ATT-04: a stack is reviewed and rebased as one, naming the PRs that ask for my review", async () => {
    site.pr(1, { author: "bob", headRefName: "a", reviewRequests: [{ reviewer: "me" }] });
    site.pr(2, { author: "bob", headRefName: "b", baseRefName: "a", reviewRequests: [{ reviewer: "me" }] });
    site.pr(3, { author: "bob", headRefName: "c", baseRefName: "b" });
    site.pr(7, { headRefName: "feature", behind: 1, mergeable: "CONFLICTING" });
    site.pr(8, { headRefName: "next", baseRefName: "feature" });
    site.pr(9, { behind: 1, mergeable: "CONFLICTING" });
    const a = await app();
    expect(sheet(a, 1)[0]).toBe("Review stack…");
    expect(detail(a, 1, "Review stack")).toBe("An agent reviews #1, #2 in a checkout of the stack's top and reports back. Nothing is posted");
    expect([sheet(a, 7)[0], detail(a, 7, "Rebase stack")]).toEqual(["Rebase stack…", "An agent rebases the stack onto main. It pushes only if there were no conflicts"]);
    expect(sheet(a, 9)[0]).toBe("Rebase…");
  });

  it("ATT-12: an issue opens on GitHub with the PR its actions apply to beside it, or in History the PR that closed it last", async () => {
    site.issue(7, { assignees: ["me"] });
    site.pr(103, { closes: [7], commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    site.issue(40, { assignees: ["me"] });
    site.pr(41, { closes: [40] });
    site.pr(42, { closes: [40] });
    const a = await app();
    site.closed(pull(41), "me", { merged: true, when: ago(3) });
    site.closed(pull(42), "me", { merged: true, when: ago(2) });
    await a.refresh();
    expect([sheet(a, 7), sheet(a, 40)]).toEqual([expect.arrayContaining(["Open issue | Open PR #103"]), ["Open issue | Open PR #42"]]);
  });

  it("SES-03, HIS-07, ATT-06, ATT-08: once it's done there's only GitHub, which its card shows in place of ›; a note is cleared with Got it, not dismissed", async () => {
    site.pr(5);
    site.pr(6);
    const a = await app();
    site.closed(pull(5), "me", { merged: true });
    site.closed(pull(6), "dave", { merged: true });
    await a.refresh();
    const note = a.view().history.find((item) => item.section === "changed")!;
    const noteLines = sheetPlan(note, [], a.view()).map((step) => step.kind);
    expect([sheet(a, 5), noteLines]).toEqual([["Open on GitHub"], ["action", "github"]]);
    expect(soleStep(sheetPlan(shown(a, 5), [], a.view()))?.kind).toBe("github");
    expect(soleStep(sheetPlan(note, [], a.view()))).toBeUndefined();
  });

  it("ATT-06, ATT-08: closing a draft and Dismiss sit apart below the work, in Doing and Waiting, whose cards keep ›", async () => {
    site.pr(5, { isDraft: true, updatedAt: ago(40 * 24) });
    site.pr(6, { reviewRequests: [{ reviewer: "bob" }] });
    const a = await app();
    expect(sheet(a, 5)).toEqual(["Refresh draft…", "Close draft [apart]", "Open on GitHub", "Start a session…", "Dismiss [apart]"]);
    expect(sheet(a, 6)).toEqual(["Open on GitHub", "Start a session…", "Dismiss [apart]"]);
    expect([5, 6].map((number) => soleStep(sheetPlan(shown(a, number), [], a.view())))).toEqual([undefined, undefined]);
  });
});

describe("review asked for again", () => {
  const before = () => ({ reviews: [site.review("me", "COMMENTED", ago(48), { commit: "old" })], reviewRequests: [{ reviewer: "me" }] });

  it("REV-02, SES-03: its Review says so, and what the agent will look at; a session it started keeps its line", async () => {
    site.pr(1, { author: "alice", ...before() });
    site.pr(2, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    const a = await app();
    expect([sheet(a, 1)[0], sheet(a, 2)[0]]).toEqual(["Review again…", "Review…"]);
    expect(detail(a, 1, "Review again")).toBe("An agent reviews what changed since your last review and checks your earlier comments. Nothing is posted");
    await start(a, 1, "review");
    expect(sheet(a, 1)[0]).toBe("Review again (session a2)");
  });

  it("REV-02, ATT-04: a stack with one of them asked again is reviewed again as one", async () => {
    site.pr(1, { author: "bob", headRefName: "a", ...before() });
    site.pr(2, { author: "bob", headRefName: "b", baseRefName: "a", reviewRequests: [{ reviewer: "me" }] });
    expect(sheet(await app(), 1)[0]).toBe("Review stack again…");
  });
});

describe("Rerun failed jobs", () => {
  // The line under Rerun once the sheet has the checks, as it reads, and its hint.
  async function line(a: App, number: number) {
    const item = shown(a, number);
    const state = rerunState({ isLoading: false, data: await fetchTarget(a.queryClient, itemDetailsQueries(item, a.calls.itemDetails)) });
    if (state.state !== "ready" && state.state !== "elsewhere") return state.detail;
    const summary = summarizeRerun(state.failing);
    const names = summary.prs.map(({ pr, groups }) => `${summary.prs.length > 1 ? `#${pr} ` : ""}${groups.map(groupLabel).join(", ")}`).join(" · ");
    return state.state === "elsewhere" ? `${state.detail} | ${failingList(state.failing)}` : `${summary.failed} failed · ${names} · ${rerunHistory(summary.reruns)} | ${failingList(state.failing)}`;
  }

  it("PRS-09: says it's checking until the checks are in", async () => {
    site.pr(5, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    const a = await app();
    const release = a.hold("item.details");
    const opened = new QueryObserver<ItemDetails>(a.queryClient, itemDetailsQueries(shown(a, 5), a.calls.itemDetails).target);
    const stop = opened.subscribe(() => {});
    const line = rerunState(opened.getCurrentResult());
    release();
    stop();
    expect(line.state === "checking" && line.detail).toBe("Checking which checks failed…");
  });

  it("PRS-09: groups a matrix's jobs by the name before the brackets, in their order; a job alone keeps its name; what can't rerun is said", async () => {
    const run = site.run();
    const jobs = ["lint", "e2e (chromium)", "e2e (firefox)", "unit (node 20)", "e2e (webkit)", "unit (node 22)", "deploy (preview)"].map((name) => check(name, "FAILURE", { run: run.id }));
    site.pr(5, { commits: [site.commit(undefined, [...jobs, check("deploy (prod)", "FAILURE", { kind: "StatusContext", state: "FAILURE" })])] });
    const a = await app();
    expect(await line(a, 5)).toBe(
      "8 failed · lint, e2e ×3, unit ×2, deploy (preview), deploy (prod) · not rerun | lint\ne2e (chromium)\ne2e (firefox)\nunit (node 20)\ne2e (webkit)\nunit (node 22)\ndeploy (preview)\ndeploy (prod) · not GitHub Actions, can't rerun",
    );
  });

  it("PRS-09: says how often the failing runs were rerun before", async () => {
    const run = site.run();
    run.attempt = 3;
    site.pr(5, { commits: [site.commit(undefined, [check("lint", "FAILURE", { run: run.id })])] });
    expect(await line(await app(), 5)).toMatch(/^1 failed · lint · rerun 2× \|/);
  });

  it("PRS-09: says why nothing can be rerun", async () => {
    site.pr(5, { commits: [site.commit(undefined, [check("deploy", "FAILURE", { kind: "StatusContext", state: "FAILURE" })])] });
    site.pr(6, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    const a = await app();
    expect(await line(a, 5)).toBe("1 failed, none in GitHub Actions, so none can be rerun here | deploy · not GitHub Actions, can't rerun");
    pull(6).commits.push(site.commit(new Date().toISOString(), [check("lint")]));
    expect(await line(a, 6)).toBe("No failed checks on the latest commit");
  });
});

describe("a card", () => {
  it("ATT-11: in Waiting it says why and how long; once too long, the age turns amber and says so; Doing says what's mine to do instead", async () => {
    site.pr(5, { reviewRequests: [{ reviewer: "bob" }], commits: [site.commit(ago(2))] });
    site.pr(6, { reviewRequests: [{ reviewer: "bob" }], commits: [site.commit(ago(9 * 24))] });
    site.issue(70, { comments: [site.comment("me", "@bob which shops?", ago(4 * 24))] });
    const a = await app({ config: { waitingTooLongDays: 3 } });
    const chips = (number: number, inWaiting = true) => waitChips(shown(a, number), inWaiting, a.view().config.waitingTooLongDays);
    expect(chips(5)).toEqual([
      { text: "review", tone: "neutral" },
      { text: "2h", tone: "neutral" },
    ]);
    expect(chips(5, false)).toEqual([]);
    expect(chips(70)[1]).toEqual({ text: "4d", tone: "warn", icon: "hourglass", hint: "Waited too long: 4d since you asked, more than 3 days" });
    expect(chips(6)[1]?.hint).toBe("Waited too long: 9d since your last push or reply, more than 3 days");
    const one = await app({ config: { waitingTooLongDays: 1 } });
    expect(waitChips(shown(one, 70), true, 1)[1]?.hint).toBe("Waited too long: 4d since you asked, more than 1 day");
  });

  it("WAI-02, WAI-03: under one person's group, it names whom else it waits on; the group's nudge leads each line with why and how long", async () => {
    site.pr(5, { title: "Retire v1", reviewRequests: [{ reviewer: "bob" }, { reviewer: "erin" }], commits: [site.commit(ago(2))] });
    site.pr(7, { title: "Round prices", reviewRequests: [{ reviewer: "bob" }], commits: [site.commit(ago(5), [check("build", null)])] });
    const a = await app();
    const bob = a.view().waiting.find((group) => group.who?.login === "bob")!;
    expect(alsoWaitingOn(shown(a, 5), bob.who ?? undefined)).toEqual(["erin"]);
    expect(linkList(bob.items.map((item) => ({ ...item, lead: nudgeLead(item) })))).toBe(
      "- Review 5h: [Round prices](https://github.com/acme/shop/pull/7)\n- Review 2h: [Retire v1](https://github.com/acme/shop/pull/5)",
    );
  });

  it("HIS-05, HIS-07, ATT-15: in History it says how it finished, and who did it when it wasn't me, and copies its link; an unread note doesn't", async () => {
    site.pr(5);
    site.pr(6);
    site.pr(8, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    site.issue(9, { assignees: ["me"] });
    const a = await app();
    site.closed(pull(5), "dave", { merged: true, when: ago(2) });
    site.closed(site.issues[0], "me", { reason: "NOT_PLANNED", when: ago(3) });
    site.closed(pull(6), "dave", { merged: true, when: ago(1) });
    await a.refresh();
    const note = a.view().history.find((item) => item.section === "changed" && item.number === 6)!;
    const done = a.view().history.filter((item) => item.section === "done");
    expect(done.map((item) => cardWhen(item))).toEqual(expect.arrayContaining(["merged 2h ago by dave", "closed 3h ago as not planned"]));
    expect([cardWhen(note), cardWhen(shown(a, 8))]).toEqual(["merged by dave 1h ago", undefined]);
    expect([done.every(copiesLink), copiesLink(note), copiesLink(shown(a, 8))]).toEqual([true, false, false]);
  });

  it("ATT-04, ATT-06: an issue's card shows the stack's PRs that need attention, with the PR its actions apply to, saying its facts there once", async () => {
    site.issue(9, { assignees: ["me"] });
    site.pr(1, { closes: [9], headRefName: "a" });
    site.pr(2, { closes: [9], headRefName: "b", baseRefName: "a", behind: 3, commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    site.pr(3, { closes: [9], headRefName: "c", baseRefName: "b" });
    const a = await app();
    const item = shown(a, 9);
    const { rows, target } = cardStack(item);
    // #2 needs attention; #1 is what the issue's actions apply to, whose "PR #1" and "stack of 3" the stack line says.
    expect([item.chips.map((chip) => chip.text), rows.map((row) => row.number), target?.number, stackMetaChips(item, target)]).toEqual([["PR #1", "stack of 3"], [1, 2], 1, []]);
    pull(2).commits.push(site.commit(new Date().toISOString()));
    pull(2).behind = 0;
    await a.refresh();
    const calm = shown(a, 9);
    expect([cardStack(calm).rows, stackMetaChips(calm, cardStack(calm).target)]).toEqual([[], calm.chips]);
  });

  it.each([
    ["needs me, even while working", { status: "running", requiresAttention: true }, "agent needs you", "warn", "needs you"],
    ["working", { status: "running" }, "agent working", "good", "working"],
    ["starting up, as working", { status: "initializing" }, "agent working", "good", "working"],
    ["failed", { status: "error" }, "agent failed", "bad", "failed"],
    ["idle", { status: "idle" }, "agent idle", "neutral", "idle"],
  ])("ATT-07, SES-03: a session that's %s says so on its card and its sheet line", async (_, fields, chip, tone, badge) => {
    site.pr(1);
    const a = await app();
    a.paseo.agents.push(startedAgent("a", "acme/shop#1", "fix", fields));
    await a.listSessions();
    const [session] = sessionsOn(a, shown(a, 1));
    expect([sessionSignal(session), sessionBadge(session)]).toEqual([
      { text: chip, tone },
      { text: badge, tone },
    ]);
  });
});

describe("tab counts", () => {
  it("ATT-09, ATT-22, HIS-01: Doing counts Wrap up's rows; Waiting counts work waiting on several people once; History counts finished work", async () => {
    site.pr(1);
    site.pr(2, { commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    site.pr(5, { reviewRequests: [{ reviewer: "dave" }, { reviewer: "erin" }] });
    site.pr(6, { reviewRequests: [{ reviewer: "erin" }] });
    site.pr(7);
    const a = await app();
    site.closed(pull(1), "me", { merged: true });
    site.closed(pull(7), "dave", { merged: true });
    a.paseo.finished("acme/shop#1");
    await a.refresh();
    await a.listSessions();
    expect(a.screen().counts).toMatchObject({ doing: a.view().count + 1, waiting: 2, history: 2 });
  });

  it("NXT-03, SES-11, ATT-09: Next up counts assigned issues and the unclaimed ones its filter leaves; an issue I started moves to Doing, counted only while it waits on me", async () => {
    site.org("acme", { fields: [{ name: "Scope", options: [{ name: "ui" }, { name: "api" }] }] });
    site.issue(1, { assignees: ["me"] });
    site.issue(2, { fields: { Scope: "ui" } });
    site.issue(3, { fields: { Scope: "api" } });
    site.issue(4, { fields: { Scope: "ui" } });
    const a = await app({ config: { orgs: ["acme"], nextUp: { scope: { field: "Scope" } } } });
    await a.tap(() => a.actions.filterNextUp(a.view(), { scopes: ["ui"] }));
    expect(a.screen().counts.next).toBe(3);
    const count = a.screen().counts.doing;
    a.paseo.agents.push(startedAgent("s", "acme/shop#1", "start", { status: "running" }));
    await a.listSessions();
    expect([a.screen().counts.next, a.screen().counts.doing]).toEqual([2, count]);
    a.paseo.agents[0].requiresAttention = true;
    await a.listSessions();
    expect(a.screen().counts.doing).toBe(count + 1);
  });
});

describe("in another system's words", () => {
  const HOST = "git.example.com";
  const REPO = `${HOST}/acme/shop`;
  const url = (sigil: string, number: number) => `https://${REPO}/-/${sigil === "!" ? "merge_requests" : "issues"}/${number}`;
  const gitLab = (live: MockHas["live"]): AppOptions => ({ adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", HOST, Date.now, { has: { login: "me", live } })] })] });
  const said = (a: App, number: number) =>
    sheetPlan(shown(a, number), [], a.view())
      .map((step) => ("detail" in step ? step.detail : ""))
      .join("\n");

  it("ATT-06: a merge request's actions are said as GitLab's, a pull request's as GitHub's", async () => {
    site.pr(12, { decision: "APPROVED" });
    const mr = changeModel(`${REPO}!12`, personAt("me", HOST), { url: url("!", 12) });
    const a = await app(gitLab({ mine: [mr] }));
    const ours = shown(a, 12);
    const theirs = cards(a.view()).find((item) => item.repo === REPO)!;
    expect([ours.actions, theirs.actions]).toEqual([expect.arrayContaining(["merge"]), expect.arrayContaining(["merge"])]);
    const gitLabSays = sheetPlan(theirs, [], a.view())
      .map((step) => ("detail" in step ? step.detail : ""))
      .join("\n");
    expect(gitLabSays).toContain("Merges !12");
    expect(gitLabSays).not.toMatch(/GitHub|\bPR\b|#12/);
    expect(said(a, 12)).toContain("Merges #12");
    expect(said(a, 12)).not.toMatch(/GitLab|\bMR\b|!12/);
  });

  it("ATT-12, NXT-11, ATT-20: opens where it is, an issue with its change beside it; is closed for a reason on GitHub and just closed on GitLab; is called by its own name", async () => {
    site.issue(5, { assignees: ["me"] });
    const issue = issueModel(`${REPO}#5`, { url: url("#", 5) });
    const a = await app(gitLab({ mine: [changeModel(`${REPO}!12`, personAt("me", HOST), { url: url("!", 12) })], assigned: [issue] }));
    const mr = cards(a.view()).find((item) => item.repo === REPO)!;
    expect(openLabels(mr, undefined, a.view().hosts)).toMatchObject({ label: "Open MR on GitLab", detail: `${REPO}!12`, copy: { label: "Copy link to !12" } });
    const gitLabIssue = a.view().assigned.find((one) => one.repo === REPO)!;
    expect(openLabels({ ...gitLabIssue, kind: "issue" }, { number: 12, url: "u", key: `${REPO}!12` }, a.view().hosts).beside).toMatchObject({
      label: "Open MR",
      detail: "!12",
      accessibilityLabel: "Open MR !12 on GitLab",
    });
    expect([closeReasons("acme/shop", a.view().hosts), closeReasons(REPO, a.view().hosts)]).toEqual([["completed", "not_planned"], []]);
    expect([numberOf({ kind: "issue", repo: REPO, number: 5 }, a.view().hosts), numberOf(mr, a.view().hosts), numberOf({ kind: "issue", repo: "acme/shop", number: 5 }, a.view().hosts)]).toEqual([
      "#5",
      "!12",
      "#5",
    ]);
  });
});

describe("In progress", () => {
  const begun = (id: string, key: string, fields: Partial<PaseoAgentEntry> = {}) => startedAgent(id, key, "start", { updatedAt: ago(1), ...fields });
  // The app once Paseo has these sessions.
  async function with_(agents: PaseoAgentEntry[], options: AppOptions = {}) {
    const a = await app(options);
    a.paseo.agents.push(...agents);
    await a.listSessions();
    return a;
  }
  const started = (a: App) => a.screen().started.map((issue) => issue.key);

  it("SES-11: an issue I started leaves Next up for In progress, with Next up's issue; one Next up doesn't know still shows, plainly", async () => {
    site.issue(5, { assignees: ["me"] });
    site.issue(6);
    const a = await with_([begun("a", "acme/shop#5"), begun("b", "other/repo#9", { updatedAt: ago(2) })], { config: { orgs: ["acme"] } });
    expect(a.screen().started.map((issue) => [issue.key, issue.assigned, issue.issue?.number])).toEqual([
      ["acme/shop#5", true, 5],
      ["other/repo#9", false, undefined],
    ]);
    const next = withInProgress(a.view(), a.sessions(), a.wrap());
    expect([next.assigned, next.unclaimed.map((issue) => issue.number)]).toEqual([[], [6]]);
  });

  it("SES-11, SRC-07: an issue I started on a host switched off doesn't show or count", async () => {
    const a = await with_([begun("a", "acme/shop#5", { requiresAttention: true })], { config: { hostsOff: [" GitHub.com"] } });
    expect([a.screen().started, a.screen().counts.doing]).toEqual([[], 0]);
  });

  it("SES-11: only sessions started on an issue put it there, not a review or one Paseo linked", async () => {
    site.issue(5);
    const a = await with_([startedAgent("r", "acme/shop#5", "review"), paseoAgent("l", { workspaceId: "w1" })], { config: { orgs: ["acme"] } });
    a.paseo.workspaces.push(paseoWorkspace("w1", "b", { githubRuntime: { pullRequest: { url: "https://github.com/acme/shop/issues/5" } } }));
    await a.listSessions();
    expect([started(a), a.view().unclaimed.map((issue) => issue.number)]).toEqual([[], [5]]);
  });

  it("SES-11, ATT-03, ATT-08: once a card shows the issue, like its PR under it or a question on it, it's there instead, even dismissed", async () => {
    site.issue(5, { assignees: ["me"] });
    site.pr(20, { closes: [5] });
    site.issue(6, { comments: [site.comment("me", "@bob which shops?", ago(2))] });
    const a = await with_([begun("a", "Acme/Shop#5"), begun("b", "acme/shop#6")]);
    expect(started(a)).toEqual([]);
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).dismiss(shown(a, 5)));
    expect(started(a)).toEqual([]);
  });

  it("SES-11, ATT-09: a session Paseo linked to a started issue is its session too, and counts when it needs me", async () => {
    const a = await with_([begun("a", "acme/shop#5", { workspaceId: "w1" }), paseoAgent("l", { workspaceId: "w1", requiresAttention: true, updatedAt: ago(2) })]);
    a.paseo.workspaces.push(paseoWorkspace("w1", "b"));
    await a.listSessions();
    expect(a.screen().started.map((issue) => [issue.sessions.map((session) => session.id), issue.needsMe])).toEqual([[["l", "a"], true]]);
    expect(a.screen().counts.doing).toBe(1);
  });

  it("SES-11, ATT-22: a closed issue goes to Wrap up, not In progress; a PR that doesn't close it leaves both", async () => {
    site.issue(5, { assignees: ["me"] });
    site.issue(7, { assignees: ["me"] });
    site.pr(20);
    const a = await with_([begun("a", "acme/shop#5"), begun("b", "acme/shop#7")]);
    site.closed(site.issues[0], "me");
    await a.refresh();
    expect([started(a), a.wrap().map((row) => row.number), !!shown(a, 20)]).toEqual([["acme/shop#7"], [5], true]);
  });

  it("PRS-05: drafts and started issues mix, whatever waits on me first, then the latest session; drafts without one keep their order last", async () => {
    for (const number of [1, 2, 3]) site.pr(number, { isDraft: true, updatedAt: ago(number) });
    const a = await with_([
      startedAgent("d2", "acme/shop#2", "fix", { updatedAt: ago(3) }),
      begun("i", "acme/shop#7", { updatedAt: ago(1) }),
      begun("j", "acme/shop#8", { requiresAttention: true, updatedAt: ago(9) }),
    ]);
    const drafts = a.view().doing.find((section) => section.id === "drafts")!.items;
    const order = inProgressEntries(drafts, a.screen().started, a.sessions()).map((entry) => (entry.kind === "draft" ? entry.item.number : entry.started.number));
    expect(order).toEqual([8, 7, 2, 1, 3]);
  });

  it("SES-11: an issue known only by its key opens at its provider, and one on a host nobody knows is named, not linked", async () => {
    const a = await with_([begun("a", "git.example.com/acme/shop#5"), begun("b", "acme/shop#5"), begun("c", "other.example.com/acme/shop#5")], {
      adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", "git.example.com", Date.now, { has: { login: "me" } })] })],
    });
    const links = a.screen().started.map((issue) => [issue.repo, issueUrl(issue, providerAt(issue.repo, a.view().hosts)), numberOf({ kind: "issue", ...issue }, a.view().hosts)]);
    expect(links).toEqual(
      expect.arrayContaining([
        ["git.example.com/acme/shop", "https://git.example.com/acme/shop/-/issues/5", "#5"],
        ["acme/shop", "https://github.com/acme/shop/issues/5", "#5"],
        ["other.example.com/acme/shop", null, "#5"],
      ]),
    );
  });
});

describe("a calm tab", () => {
  const calm = (a: App, failed = false) => {
    const { doing, waiting, history, next } = a.screen(failed).calm;
    return { doing, waiting, history, next: next === "clear" };
  };
  const all = (value: boolean) => ({ doing: value, waiting: value, history: value, next: value });

  it("ATT-18, WAI-04, HIS-08, NXT-13: each is calm when empty after a refresh that worked, even while another runs", async () => {
    const a = await app();
    expect(calm(a)).toEqual(all(true));
    site.hangs = () => true;
    void a.calls.getAttention({ refresh: "live" });
    void a.calls.getAttention({ refresh: "history" });
    await a.poll();
    expect([a.view().feeds.live.refreshing, calm(a)]).toEqual([true, all(true)]);
  });

  it("ATT-18, WAI-04, HIS-08, NXT-13: none is calm before the first refresh, after one that failed or left something out, or when loading the view failed", async () => {
    site.down = { stdout: "", stderr: "HTTP 502: Bad gateway", code: 1 };
    const a = await app();
    expect(calm(a)).toEqual(all(false));
    site.down = null;
    await a.refresh();
    expect(calm(a, true)).toEqual(all(false));
    // What GitHub left out is in doubt in the tabs of its feed.
    site.breaks.push({ of: site.pr(5) });
    await a.refresh();
    expect(calm(a)).toEqual({ ...all(false), history: true });
    site.down = { stdout: "", stderr: "HTTP 502: Bad gateway", code: 1 };
    await a.refresh();
    expect(calm(a)).toEqual(all(false));
  });

  it("ATT-18, ATT-22, WAI-04, HIS-08: Doing isn't calm while anything needs me nor until Wrap up's rows are archived; nor Waiting while anything waits, nor History with anything finished or a note unread", async () => {
    site.pr(1);
    site.pr(2, { reviewRequests: [{ reviewer: "bob" }] });
    const a = await app();
    expect(calm(a)).toMatchObject({ doing: false, waiting: false, history: true });
    site.closed(pull(1), "me", { merged: true });
    site.closed(pull(2), "dave", { merged: true });
    a.paseo.finished("acme/shop#1");
    await a.refresh();
    await a.listSessions();
    expect([a.view().doing, calm(a)]).toEqual([[], expect.objectContaining({ doing: false, waiting: true, history: false })]);
  });

  it("NXT-13: Next up asks for setup when there's nowhere to look, and shows any issue there is", async () => {
    const nowhere = await app({ projects: [] });
    expect(nowhere.screen().calm.next).toBe("setup");
    site.issue(5, { assignees: ["me"] });
    await nowhere.refresh();
    expect(nowhere.screen().calm.next).toBeNull();
  });
});

describe("a card's place and fields", () => {
  it("ATT-05, ATT-20: a repository is named without its owner where that's me there, on any host; with it where it's anyone else's, or nested", async () => {
    site.pr(1, { repo: "me/shop" });
    site.pr(2, { repo: "acme/shop" });
    const HOST = "git.example.com";
    const mr = (path: string, number: number) => changeModel(`${HOST}/${path}!${number}`, personAt("me", HOST), { url: `https://${HOST}/${path}/-/merge_requests/${number}` });
    const a = await app({
      adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", HOST, Date.now, { has: { login: "me", live: { mine: [mr("me/app", 3), mr("me/sub/app", 4), mr("acme/app", 5)] } } })] })],
    });
    const place = (number: number) => {
      const { owner, name } = placeText(shown(a, number).repo, a.view());
      return `${owner}${name}`;
    };
    expect([1, 2, 3, 4, 5].map(place)).toEqual(["shop", "acme/shop", "app", "me/sub/app", "acme/app"]);
    expect(placeText("me/shop", null)).toEqual({ owner: "me/", name: "shop" });
  });

  it.each([
    ["from an older server, which sends my GitHub login alone", ({ logins: _, ...view }: AttentionView) => view],
    ["where the view's logins and login differ, by its logins", (view: AttentionView) => ({ ...view, login: "acme" })],
  ])("ATT-05: %s, my GitHub repository is named without its owner, and another's with it", async (_what, viewAs) => {
    site.pr(1, { repo: "me/shop" });
    site.pr(2, { repo: "acme/shop" });
    const a = await app({ viewAs });
    const place = (number: number) => Object.values(placeText(shown(a, number).repo, a.view())).join("");
    expect([1, 2].map(place)).toEqual(["shop", "acme/shop"]);
  });

  it("NXT-10: a field's value on a card drops its leading emoji and its note in brackets, unless nothing's left", async () => {
    const values = ["🏕P2 Medium", "🐟 Tiny (< 4h)", "🕵 Full-stack", "🔥", "Backend"];
    site.org("acme", {
      fields: [
        { name: "Priority", options: [{ name: values[0] }] },
        { name: "Effort", options: [{ name: values[1] }] },
        { name: "Scope", options: values.slice(2).map((name) => ({ name })) },
      ],
    });
    site.issue(1, { fields: { Priority: values[0], Effort: values[1], Scope: values[2] } });
    site.issue(2, { fields: { Scope: values[3] } });
    site.issue(3, { fields: { Scope: values[4] } });
    const a = await app({ config: { orgs: ["acme"], nextUp: { priority: { field: "Priority" }, effort: { field: "Effort" }, scope: { field: "Scope" } } } });
    const pills = a
      .view()
      .unclaimed.toSorted((x, y) => x.number - y.number)
      .flatMap((issue) => [issue.priority, issue.effort, issue.scope].filter(Boolean).map((value) => shortValue(value!)));
    expect(pills).toEqual(["P2 Medium", "Tiny", "Full-stack", "🔥", "Backend"]);
  });
});
