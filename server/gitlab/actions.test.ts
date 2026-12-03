import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, can, type FailingChecks, type Item, type ItemDetails, type ReviewerChoices, type Target } from "../../shared/attention";
import { issueOffers, mergeQuestion, rerunState } from "../../shared/item-view";
import { sheetDetail } from "../../shared/test-builders";
import { closeReasons } from "../../shared/words";
import { SYSTEMS } from "../../shared/systems";
import { finishText, wrapItems } from "../../shared/wrap-up";
import type { CliAnswer } from "../cli";
import { asked as reviewer, did, gitLab, HIDDEN, job, type MergeRequest, note, type Pipeline, refusal, user } from "./fake";
import type * as Ports from "../port";
import type { Store } from "../store";

// What's done on GitLab, from the app's request to what it leaves on GitLab, what the app is answered, and what the cards offer.

const HOST = "git.example.com";
const PATH = "group/sub/app";
const REPO = `${HOST}/${PATH}`;
const key = (iid: number) => `${REPO}!${iid}`;
const sha = (of: string) => of.repeat(40);
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const made = () => gitLab({ host: HOST, path: PATH, now: Date.now });
let site = made();
// What GitLab answers in its own words, where a test has it refuse.
const said = (body: unknown, code = 0): CliAnswer => ({ code, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr: "" });

type Handler = (input: unknown, context: unknown) => Promise<AttentionView>;
let stop = () => {};
let dir = "";

// The plugin with GitLab alone, its lists in.
async function plugin() {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), "attention-span-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ hostsOff: ["github.com"], gitlab: { nextUp: { projects: [PATH] } } }));
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", "");
  vi.doMock("../port", async (original) => {
    const port = await original<typeof Ports>();
    const { gitLabHost } = await import("./source");
    // Read once, as a file isn't read on made-up time.
    const kept = (store: Store, config = store.loadConfig()) => ({ ...store, loadConfig: () => config, saveState: async () => {} });
    return { ...port, realPort: (store: Store) => ({ ...port.realPort(kept(store)), adapters: [gitLabHost((args, options) => site.run(args, options))] }) };
  });
  const handlers = new Map<string, Handler>();
  const { default: contribute } = await import("../../index.server");
  stop = contribute({ handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler), on: () => {} } as never);
  const ask = async (name: string, input: object) => handlers.get(name)!(input, { paseo: {} });
  const view = () => ask("attention.get", { refresh: "live" });
  await vi.waitFor(async () => expect((await view()).feeds.live.fetchedAt).not.toBeNull());
  site.requests.length = 0;
  return { ask, view, get: () => ask("attention.get", { cached: true }), target: async (iid = 1) => card(await view(), iid)!.target };
}
const card = (view: AttentionView, iid = 1): Item | undefined => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === key(iid));
const doing = (view: AttentionView) => view.doing.flatMap(({ items }) => items.map((item) => item.key));
const chips = (view: AttentionView, iid = 1) => card(view, iid)?.chips.map(({ text }) => text) ?? [];
const offered = (view: AttentionView, iid = 1) => card(view, iid)?.actions ?? [];

beforeEach(() => {
  site = made();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stop();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("👍", () => {
  // Bob's merge request, where he asks me something in each comment.
  const asking = (...bodies: string[]) => {
    const theirs = site.mr(1, { author: user("bob"), notes: bodies.map((body) => note("bob", body, { createdAt: ago(2) })) });
    site.todo(theirs, { createdAt: ago(1) });
    return { theirs, thumbs: () => theirs.notes.map(({ awardEmoji }) => awardEmoji.map(({ user: by, name }) => `${by.username} ${name}`)) };
  };
  const react = (ids: string[], on = true): [string, object] => ["comment.react", { key: key(1), target: { key: key(1), repo: REPO }, subjectIds: ids, on }];

  it("MEN-07, ATT-14: reacts to the comments picked, shows it, and Undo takes it back", async () => {
    const { thumbs } = asking("@me could you look?", "@me or this?");
    const { ask, view } = await plugin();
    const ids = card(await view())!.person!.comments!.map(({ id }) => id);
    expect(offered(await view())).toContain("acknowledge");
    expect(chips(await ask(...react(ids)))).toContain("acknowledged");
    expect(thumbs()).toEqual([["me thumbsup"], ["me thumbsup"]]);
    expect(chips(await ask(...react(ids, false)))).not.toContain("acknowledged");
    expect(thumbs()).toEqual([[], []]);
  });

  it("MEN-07: isn't offered for an issue's description, where a reaction can't be read and wouldn't clear it", async () => {
    site.todo(site.issue(5, { description: "@me", descriptionHtml: note("bob", "@me").bodyHtml, createdAt: ago(3), updatedAt: ago(1) }), { createdAt: ago(1) });
    const { view } = await plugin();
    expect((await view()).doing.flatMap(({ items }) => items).find((item) => item.key === `${REPO}#5`)!.actions).toEqual(["reply"]);
  });

  it.each(["gid://gitlab/User/1", "gid://gitlab/Note/1/../2", "7", "", "gid://gitlab/Note/1\n--method DELETE"])("SAFE-01: nothing is sent for %j, which isn't a comment", async (id) => {
    const { ask } = await plugin();
    await expect(ask(...react(["gid://gitlab/Note/1", id]))).rejects.toThrow("not a comment");
    expect(site.writes()).toEqual([]);
  });

  it.each<[string, () => void, RegExp]>([
    ["refuses", () => void (site.refuses = () => said({ data: { r0: { errors: ["Awardable is locked"] } } })), /GitLab says: Awardable is locked/],
    ["is signed in with a token that only reads", () => void (site.scopes = ["read_api"]), /token for git\.example\.com can read but not write.*glab auth login --hostname git\.example\.com/],
    ["doesn't let me", () => void (site.refuses = () => said({ data: { r0: null }, errors: [{ message: HIDDEN }] }, 1)), /You don't have permission for that on git\.example\.com/],
    ["signed me out", () => void (site.me = null), /Signed out of git\.example\.com/],
    ["fails", () => void (site.refuses = () => ({ code: 1, stdout: "<html>", stderr: "\n   ERROR  \n  502 Bad Gateway \n" })), /GitLab says: 502 Bad Gateway/],
  ])("SAFE-01, FRESH-02: where GitLab %s, that's said and nothing is shown as done", async (_how, so, says) => {
    const { theirs, thumbs } = asking("@me could you look?");
    const { ask, get } = await plugin();
    so();
    await expect(ask(...react([`gid://gitlab/Note/${theirs.notes[0].id}`]))).rejects.toThrow(says);
    expect(chips(await get())).not.toContain("acknowledged");
    expect(thumbs()).toEqual([[]]);
  });
});

// Each change to a merge request, as the app asks for it.
const changes: [name: string, input: object][] = [
  ["pr.ready", { ready: true }],
  ["pr.request-reviewers", { reviewers: ["bob"], on: true }],
  ["pr.close", { comment: "No" }],
  ["pr.reopen", {}],
  ["pr.update-branch", {}],
  ["pr.auto-merge", { on: true }],
  ["pr.auto-merge", { on: false }],
  ["pr.merge", {}],
  ["checks.rerun", { failing: [{ pr: 1, checks: [], runs: [{ id: 70, attempt: 1 }] }] }],
];

describe("every change to a merge request", () => {
  const elsewhere: [string, Partial<Target>][] = [
    ["an issue", { kind: "issue" }],
    ["another's key", { key: `${REPO}#1` }],
    ["a path with no project", { repo: `${HOST}/app?x=1/y` }],
    ["no number", { number: "1/../2" as never }],
    ["number 0", { number: 0 }],
  ];
  it.each(changes.flatMap(([name, input]) => elsewhere.map(([what, at]) => [name, what, input, at] as const)))("SAFE-01: %s sends nothing for %s", async (name, _what, input, at) => {
    site.mr(1);
    const { ask, target } = await plugin();
    await expect(ask(name, { key: key(1), target: { ...(await target()), ...at }, ...input })).rejects.toThrow("not a merge request");
    expect(site.writes()).toEqual([]);
  });
});

describe("Ready for review", () => {
  it("PRS-11, ATT-14: takes it out of draft, and Undo puts it back", async () => {
    const one = site.mr(1, { draft: true, detailedMergeStatus: "DRAFT_STATUS" });
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["ready"]);
    expect(chips(await ask("pr.ready", { key: key(1), target, ready: true }))).toContain("ready for review");
    expect(one.draft).toBe(false);
    expect(chips(await ask("pr.ready", { key: key(1), target, ready: false }))).not.toContain("ready for review");
    expect(one.draft).toBe(true);
  });

  it("PRS-11: isn't offered where I may not change it, nor said to be done where GitLab left it a draft", async () => {
    const one = site.mr(1, { draft: true });
    site.mr(2, { draft: true, userPermissions: { canMerge: true, updateMergeRequest: false } });
    const { ask, view, get } = await plugin();
    expect([offered(await view(), 1), offered(await view(), 2)]).toEqual([["ready"], []]);
    site.refuses = () => said({ data: { done: { errors: [], mergeRequest: { draft: true } } } });
    await expect(ask("pr.ready", { key: key(1), target: card(await get())!.target, ready: true })).rejects.toThrow("left it a draft");
    expect(chips(await get())).not.toContain("ready for review");
    expect(one.draft).toBe(true);
  });
});

describe("Request review", () => {
  const asking = (...reviewers: ReturnType<typeof reviewer>[]) => site.mr(1, { approved: false, reviewers });
  const who = (one: MergeRequest) => one.reviewers.map(({ user: by, reviewState }) => `${by.username} ${reviewState}`);
  const member = (username: string, access_level = 30, state = "active") => ({ username, state, access_level });
  const request = async ({ ask, get }: Awaited<ReturnType<typeof plugin>>, reviewers: string[], on = true) =>
    ask("pr.request-reviewers", { key: key(1), target: card(await get())!.target, reviewers, on });

  it("PRS-12, REV-02: asks who wasn't yet, and again who reviewed, keeping the rest, in no more than one write", async () => {
    const one = asking(reviewer("Bob", "REVIEWED"), reviewer("carol", "UNREVIEWED"));
    site.project(PATH).members.push(member("dave"));
    const app = await plugin();
    expect(chips(await request(app, ["bob", "carol", "dave"]))).toContain("review requested");
    expect(who(one)).toEqual(["Bob UNREVIEWED", "carol UNREVIEWED", "dave UNREVIEWED"]);
    expect(site.writes().length).toBeLessThanOrEqual(1);
  });

  it("ATT-14: Undo takes off whom I asked, but not who has reviewed, whose review would go with it", async () => {
    const one = asking();
    site.project(PATH).members.push(member("dave"));
    const app = await plugin();
    await request(app, ["dave"]);
    expect(chips(await request(app, ["dave"], false))).not.toContain("review requested");
    expect(who(one)).toEqual([]);
    await request(app, ["dave"]);
    one.notes.push(did("dave", "approved", "approved"));
    const before = site.writes().length;
    await expect(request(app, ["dave"], false)).rejects.toThrow("can't take back asking dave");
    expect(site.writes()).toHaveLength(before);
    expect(who(one)).toEqual(["dave UNREVIEWED"]);
  });

  it("PRS-12: someone GitLab left out without a word isn't said to be asked", async () => {
    const one = asking();
    const app = await plugin();
    await expect(request(app, ["dave"])).rejects.toThrow(/didn't ask dave.*takes one reviewer/);
    expect(chips(await app.get())).not.toContain("review requested");
    expect(who(one)).toEqual([]);
  });

  it.each(["acme/team", 'dave"}', ""])("PRS-12: %j isn't someone, so nothing is sent", async (name) => {
    asking();
    const app = await plugin();
    await expect(request(app, [name])).rejects.toThrow("only people can be asked");
    expect(site.writes()).toEqual([]);
  });

  it("PRS-12: the picker offers people, the project's members who can review among them, and isn't offered where I may not ask", async () => {
    site.project(PATH).members = [member("bob"), member("me"), member("guest", 10), member("gone", 30, "blocked"), member("project_12_bot_x")];
    site.mr(1, { approved: false });
    site.mr(2, { approved: false, userPermissions: { canMerge: true, updateMergeRequest: false } });
    const { ask, view } = await plugin();
    const { target } = card(await view())!;
    const choices = (await ask("pr.reviewer-choices", { target })) as unknown as ReviewerChoices;
    expect([choices.suggested, choices.teams, choices.members!.map(({ login }) => login)]).toEqual([[], [], ["bob"]]);
    expect(sheetDetail(card(await view())!, "request_review", await view())).toBe("Pick people to review !1");
    expect([offered(await view(), 1).includes("request_review"), offered(await view(), 2).includes("request_review")]).toEqual([true, false]);
  });
});

describe("Close", () => {
  const stale = (fields: Partial<MergeRequest> = {}) => site.mr(1, { draft: true, detailedMergeStatus: "DRAFT_STATUS", updatedAt: ago(24 * 40), ...fields });
  const comments = (one: MergeRequest) => one.notes.map(({ body }) => body);

  it("PRS-07, ATT-14: closes a stale draft, with a comment only when I wrote one, and Undo reopens it", async () => {
    const one = stale();
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toContain("close");
    expect(card(await ask("pr.close", { key: key(1), target, comment: " " }))).toBeUndefined();
    expect([one.state, comments(one)]).toEqual(["closed", []]);
    const back = await ask("pr.reopen", { key: key(1), target });
    expect(card(back)).toBeDefined();
    expect(can(back, REPO, "reopen")).toBe(true);
    expect(one.state).toBe("opened");
    await ask("pr.close", { key: key(1), target, comment: "Superseded" });
    expect([one.state, comments(one)]).toEqual(["closed", ["Superseded"]]);
  });

  it.each<[string, () => void, RegExp]>([
    ["refuses", () => void (site.refuses = () => refusal(403, "403 Forbidden")), /You don't have permission.*403 Forbidden/],
    ["is signed in with a token that only reads", () => void (site.scopes = ["read_api"]), /can read but not write/],
    ["leaves it open", () => void (site.refuses = () => said({ state: "opened" })), /GitLab left it opened/],
  ])("PRS-07: where GitLab %s, it says why and the card stays", async (_how, so, says) => {
    const one = stale();
    const { ask, get } = await plugin();
    so();
    await expect(ask("pr.close", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    expect(card(await get())).toBeDefined();
    expect(one.state).toBe("opened");
  });

  it("PRS-07: isn't offered where I may not change it", async () => {
    stale({ userPermissions: { canMerge: true, updateMergeRequest: false } });
    expect(offered(await (await plugin()).view())).toEqual(["refresh"]);
  });
});

describe("Rerun failed jobs", () => {
  // The failing pipeline of each merge request of mine, stacked: a job that failed twice before, one that may fail, one canceled.
  function failing(...iids: number[]) {
    return iids.map((iid) => {
      const pipeline = site.pipeline({
        jobs: [job("unit"), job("lint", "FAILED", { allowFailure: true }), job("e2e", "CANCELED"), ...["unit", "unit", "lint"].map((name) => job(name, "FAILED", { retried: true }))],
      });
      site.mr(iid, { headPipeline: pipeline, detailedMergeStatus: "CI_MUST_PASS", ...(iid > 1 ? { targetBranch: `b${iid - 1}` } : {}) });
      return pipeline;
    });
  }
  async function sheet({ ask, get }: Awaited<ReturnType<typeof plugin>>) {
    const { target } = card(await get())!;
    const details = (await ask("item.details", { subject: { kind: "pr", repo: REPO, number: 1 }, target, checks: true })) as unknown as ItemDetails;
    return { line: rerunState({ data: details, isLoading: false }, SYSTEMS.gitlab), rerun: (of: FailingChecks[] = details.failing) => ask("checks.rerun", { key: key(1), target, failing: of }) };
  }
  const waiting = (pipeline: Pipeline) => pipeline.jobs.filter(({ retried }) => !retried).map(({ name, status }) => `${name} ${status}`);

  it("PRS-09: says which failed, how often they ran, and that jobs allowed to fail restart; retries each merge request's pipeline of mine once", async () => {
    const pipelines = failing(1, 2);
    const { line, rerun } = await sheet(await plugin());
    expect(line).toMatchObject({ state: "ready", note: expect.stringContaining("allowed to fail") });
    expect((line as { failing: FailingChecks[] }).failing.map(({ pr, checks, runs }) => [pr, checks.map(({ name }) => name), runs[0].attempt])).toEqual([
      [1, ["unit"], 3],
      [2, ["unit"], 3],
    ]);
    expect(chips(await rerun())).toContain("rerunning");
    for (const pipeline of pipelines) {
      expect(pipeline.status).toBe("RUNNING");
      expect(waiting(pipeline).sort()).toEqual(["e2e PENDING", "lint PENDING", "unit PENDING"]);
    }
  });

  it("PRS-09: a canceled pipeline's jobs can be rerun", async () => {
    failing(1)[0].status = "CANCELED";
    expect((await sheet(await plugin())).line).toMatchObject({ state: "ready", failing: [{ checks: [{ name: "unit" }, { name: "e2e" }] }] });
  });

  it.each<[string, Partial<Pipeline>]>([
    ["it can't be retried", { retryable: false }],
    ["I may not", { mine: false }],
  ])("PRS-09: can't be pressed where GitLab says %s", async (_why, so) => {
    Object.assign(failing(1)[0], so);
    expect((await sheet(await plugin())).line).toMatchObject({ state: "elsewhere", detail: "1 failed, none in a pipeline you can retry, so none can be rerun here" });
  });

  it("PRS-09, SAFE-01: sends nothing for a pipeline that isn't the latest of mine shown", async () => {
    failing(1);
    const { rerun } = await sheet(await plugin());
    const run = (pr: number, id: number) => [{ pr, checks: [], runs: [{ id, attempt: 1 }] }];
    for (const of of [run(9, 71), run(1, "71/x" as never), []]) await expect(rerun(of)).rejects.toThrow("aren't pipelines of");
    // Pushed to since the sheet was read.
    site.mrs[0].headPipeline = site.pipeline();
    await expect(rerun()).rejects.toThrow("another pipeline by now");
    expect(site.writes()).toEqual([]);
  });

  it("PRS-09: where GitLab refuses, it's said in its words, and nothing is shown as rerunning", async () => {
    const [pipeline] = failing(1);
    const app = await plugin();
    const { rerun } = await sheet(app);
    site.refuses = () => said({ data: { done: { errors: ["Pipeline is archived"] } } });
    await expect(rerun()).rejects.toThrow("GitLab says: Pipeline is archived");
    expect(chips(await app.get())).not.toContain("rerunning");
    expect(pipeline.status).toBe("FAILED");
  });
});

describe("Update branch", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;
  const behind = (fields: Partial<MergeRequest> = {}) => site.mr(1, { detailedMergeStatus: "NEED_REBASE", divergedFromTargetBranch: true, shouldBeRebased: true, diffHeadSha: sha("a"), ...fields });
  const FAILED = "Rebase failed: Rebase locally, resolve all conflicts, then push the branch.";
  // Presses it, with time going on as far as it takes; answers the view or the failure, and how long that took.
  async function update({ ask, get }: Awaited<ReturnType<typeof plugin>>) {
    const { target } = card(await get())!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const began = Date.now();
    let took = -1;
    const pressed = ask("pr.update-branch", { key: key(1), target }).finally(() => (took = (Date.now() - began) / 1000));
    const done = pressed.then(
      (view) => ({ view, error: null }),
      (error: Error) => ({ view: null, error: error.message }),
    );
    for (let second = 0; second < 90 && took < 0; second++) await vi.advanceTimersByTimeAsync(1000);
    return { ...(await done), took };
  }

  it("UPS-03, FRESH-04: rebases once, on the head I saw, and is done when GitLab says so, with what it says then on the card", async () => {
    const one = behind();
    const app = await plugin();
    expect(offered(await app.view())).toEqual(["update"]);
    const { view } = await update(app);
    expect(one.diffHeadSha).not.toBe(sha("a"));
    expect(site.writes().length).toBeLessThanOrEqual(1);
    expect(offered(view!)).not.toContain("update");
    expect(chips(view!)).toContain("CI running");
    expect(view!.pending).toBe(0); // nothing shown but what GitLab says
  });

  it.each([
    ["", null],
    [", as it did before", FAILED],
  ])("UPS-03: fails with GitLab's own reason%s, which the card keeps saying", async (_again, before) => {
    behind({ mergeError: before });
    site.rebaseFails = FAILED;
    const app = await plugin();
    expect((await update(app)).error).toBe(`GitLab says: ${FAILED}`);
    const view = await app.get();
    expect(card(view)).toMatchObject({ problem: FAILED, actions: ["update"] });
    expect(card(view)!.chips.find(({ hint }) => hint === FAILED)).toMatchObject({ tone: "bad" });
  });

  it("UPS-03: a reason from before isn't this rebase's where it worked", async () => {
    behind({ mergeError: FAILED });
    expect((await update(await plugin())).error).toBeNull();
  });

  it("UPS-03, FRESH-01: one that goes on past half a minute settles as what GitLab says, rebasing, until it's done", async () => {
    behind();
    site.rebaseMs = 10 * 60_000;
    const app = await plugin();
    const { view, took } = await update(app);
    expect(took).toBeGreaterThanOrEqual(25);
    expect(took).toBeLessThanOrEqual(40);
    expect(chips(view!)).toContain("rebasing");
    expect(chips(view!).join()).not.toContain("checking");
    expect(offered(view!)).toEqual([]);
    // Fetched again as while CI runs.
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(chips(await app.get())).not.toContain("rebasing");
    expect(chips(await app.get())).toContain("CI running");
    expect(site.requests.filter(({ method, path }) => method === "GET" && path.startsWith(rest)).length).toBeLessThanOrEqual(17);
  });

  it.each<[string, (one: MergeRequest) => void, RegExp]>([
    ["its head isn't the one I saw", (one) => void (one.diffHeadSha = sha("c")), /commits you haven't seen/],
    ["it's merged by now", (one) => void (one.state = "merged"), /GitLab says it's merged/],
    ["it's being rebased", (one) => void (one.rebaseInProgress = true), /rebasing it already/],
    ["it can't be read", (one) => void site.breaks.push({ of: one }), /couldn't be read/],
  ])("PRS-04: sends nothing where %s", async (_why, so, says) => {
    const one = behind();
    const app = await plugin();
    so(one);
    expect((await update(app)).error).toMatch(says);
    expect(site.writes()).toEqual([]);
  });

  it("UPS-03: where GitLab refuses it's said, and it isn't offered where I may not push", async () => {
    const one = behind();
    site.mr(2, { detailedMergeStatus: "NEED_REBASE", divergedFromTargetBranch: true, shouldBeRebased: true, userPermissions: { canMerge: true, pushToSourceBranch: false } });
    const app = await plugin();
    expect([offered(await app.view()), offered(await app.get(), 2)]).toEqual([["update"], []]);
    site.refuses = () => refusal(403, "Cannot push to source branch");
    expect((await update(app)).error).toMatch(/You don't have permission.*Cannot push to source branch/);
    expect(one.diffHeadSha).toBe(sha("a"));
  });

  it("UPS-03: what went wrong shows until GitLab drops it or the head changes", async () => {
    const one = behind({ mergeError: FAILED });
    const { view } = await plugin();
    const problem = async () => card(await view())?.problem;
    expect(await problem()).toBe(FAILED);
    one.diffHeadSha = sha("b");
    expect([await problem(), await problem()]).toEqual([undefined, undefined]);
    one.rebaseInProgress = true;
    expect(await problem()).toBeUndefined();
    // Tried again, and it failed again.
    one.rebaseInProgress = false;
    expect(await problem()).toBe(FAILED);
    one.mergeError = null;
    expect(await problem()).toBeUndefined();
  });
});

describe("Auto-merge", () => {
  const running = (fields: Partial<MergeRequest> = {}) =>
    site.mr(1, { detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" }, availableAutoMergeStrategies: ["merge_when_checks_pass"], ...fields });

  it("PRS-10, ATT-14: turns it on, and Undo turns it off", async () => {
    const one = running();
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["automerge"]);
    expect(chips(await ask("pr.auto-merge", { key: key(1), target, on: true }))).toContain("auto-merge on");
    expect([one.autoMergeEnabled, one.state]).toEqual([true, "opened"]);
    expect(chips(await ask("pr.auto-merge", { key: key(1), target, on: false }))).not.toContain("auto-merge on");
    expect(one.autoMergeEnabled).toBe(false);
  });

  it.each<[string, Partial<MergeRequest>]>([
    ["the project doesn't allow it", { availableAutoMergeStrategies: [] }],
    ["I may not merge it", { userPermissions: { canMerge: false } }],
    ["a merge train is on", { mergeTrainsCount: 0, availableAutoMergeStrategies: ["merge_when_checks_pass", "add_to_merge_train_when_checks_pass"] }],
  ])("PRS-10: isn't offered where %s", async (_why, fields) => {
    running(fields);
    const view = await (await plugin()).view();
    expect(card(view)).toBeDefined();
    expect(offered(view)).not.toContain("automerge");
  });

  it.each<[string, (one: MergeRequest) => void, RegExp]>([
    ["the head moved", (one) => void (one.diffHeadSha = sha("c")), /GitLab says: SHA does not match HEAD/],
    ["it doesn't turn it on", () => void (site.refuses = () => said({ state: "opened", merge_when_pipeline_succeeds: false })), /didn't turn it on/],
  ])("PRS-10, PRS-04: where %s, that's said and it isn't on", async (_how, so, says) => {
    const one = running();
    const { ask, get } = await plugin();
    so(one);
    await expect(ask("pr.auto-merge", { key: key(1), target: card(await get())!.target, on: true })).rejects.toThrow(says);
    expect(chips(await get())).not.toContain("auto-merge on");
    expect(one.autoMergeEnabled).toBe(false);
  });

  it.each(["pr.merge", "pr.auto-merge", "pr.update-branch"])("PRS-04: %s sends nothing without the head I saw", async (name) => {
    running();
    const { ask, get } = await plugin();
    for (const headRefOid of [undefined, "", "main", `${sha("a")}\n`])
      await expect(ask(name, { key: key(1), target: { ...card(await get())!.target, headRefOid }, on: true })).rejects.toThrow("latest commit");
    expect(site.writes()).toEqual([]);
  });
});

describe("Merge", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;

  it.each<[string, (one: MergeRequest) => void, RegExp]>([
    ["has conflicts", (one) => void Object.assign(one, { detailedMergeStatus: "CONFLICT", conflicts: true }), /^GitLab says it has conflicts\.$/],
    ["is a draft, though GitLab is still checking", (one) => void Object.assign(one, { draft: true, detailedMergeStatus: "CHECKING" }), /^GitLab says it's a draft\.$/],
    ["is a draft", (one) => void (one.detailedMergeStatus = "DRAFT_STATUS"), /^GitLab says it's a draft\.$/],
    ["was merged meanwhile", (one) => void Object.assign(one, { state: "merged", detailedMergeStatus: "NOT_OPEN" }), /^GitLab says it's already merged\.$/],
    ["was closed meanwhile", (one) => void Object.assign(one, { state: "closed", detailedMergeStatus: "NOT_OPEN" }), /^GitLab says it's already closed\.$/],
    ["is said to be mergeable", () => void (site.refuses = () => refusal(405, "405 Method Not Allowed")), /405 Method Not Allowed/],
    ["is something new", (one) => void (one.detailedMergeStatus = "MOON_PHASE"), /405 Method Not Allowed/],
    ["can't be read", (one) => void (site.refuses = () => (site.breaks.push({ of: one }), refusal(405, "405 Method Not Allowed"))), /405 Method Not Allowed/],
  ])("PRS-04, GH-01: refused with no more than 405, one that %s says so, after no more than one read", async (_what, so, says) => {
    const one = site.mr(1);
    const { ask, get } = await plugin();
    so(one);
    await expect(ask("pr.merge", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    expect(site.requests.filter(({ method, path }) => method === "GET" && path.startsWith(rest)).length).toBeLessThanOrEqual(1);
    expect(offered(await get())).toEqual(["merge"]);
  });

  it.each([false, true])("PRS-04, HIS-01: merges (behind its target: %s), and it's finished", async (divergedFromTargetBranch) => {
    const one = site.mr(1, { divergedFromTargetBranch });
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["merge"]);
    const after = await ask("pr.merge", { key: key(1), target });
    expect([one.state, one.mergeUser?.username]).toEqual(["merged", "me"]);
    expect(card(after)).toBeUndefined();
    expect(after.history.map((item) => item.key)).toContain(key(1));
  });

  it("PRS-04: merges the head I saw: one pushed to since stays open, its Merge there", async () => {
    const one = site.mr(1);
    const { ask, get } = await plugin();
    one.diffHeadSha = sha("c");
    await expect(ask("pr.merge", { key: key(1), target: card(await get())!.target })).rejects.toThrow(/SHA does not match HEAD/);
    expect(one.state).toBe("opened");
    expect(offered(await get())).toEqual(["merge"]);
  });

  it("PRIV-01: one GitLab says another account merged is merged, and that account's lists take the place of these", async () => {
    const [one] = [site.mr(1), site.mr(2), site.mr(3, { author: user("other") })];
    const { ask, get } = await plugin();
    const { target } = card(await get())!;
    site.me = "other";
    const after = await ask("pr.merge", { key: key(1), target });
    expect([one.state, one.mergeUser?.username]).toEqual(["merged", "other"]);
    expect([1, 2, 3].map((iid) => !!card(after, iid))).toEqual([false, false, true]);
  });

  it("PRIV-01: one another account merged says so on its card, where that account's lists can't be read", async () => {
    const one = site.mr(1);
    const { ask, get } = await plugin();
    const { target } = card(await get())!;
    site.me = "other";
    site.breaks.push({ field: "authoredMergeRequests" });
    const after = await ask("pr.merge", { key: key(1), target });
    expect(one.state).toBe("merged");
    expect(card(after)!.chips.map(({ text }) => text)).toContain("done as another account");
  });

  it.each<[string, () => void, string]>([
    ["squashes it", () => void (site.mrs[0].squashOnMerge = true), "the project's method, commits squashed"],
    ["doesn't squash it", () => {}, "the project's method, no squash"],
    [
      "squashes it as the project requires",
      () => void Object.assign(site.mrs[0], { squashOnMerge: true }, Object.assign(site.project(PATH), { squashReadOnly: true }) && {}),
      "the project's method, commits squashed as the project requires",
    ],
    ["is too old to say", () => void (site.lacks = ["MergeRequest.squashOnMerge", "Project.squashReadOnly"]), "the project's method"],
  ])("PRS-04: where GitLab %s, the question says so", async (_how, so, says) => {
    site.mr(1);
    so();
    const view = await (await plugin()).view();
    expect(mergeQuestion(card(view)!, view.hosts)).toBe(`Merge MR 1 into main (${says})?`);
  });

  it.each<[string, CliAnswer, RegExp]>([
    ["405", refusal(405, "405 Method Not Allowed"), /GitLab says: 405 Method Not Allowed/],
    ["406", refusal(406, "Branch cannot be merged"), /GitLab says: Branch cannot be merged/],
    ["422", refusal(422, { base: ["Squash is required", "Pipeline must pass"] }), /GitLab says: Squash is required, Pipeline must pass/],
    ["401", refusal(401, "401 Unauthorized"), /You don't have permission.*401 Unauthorized/],
    ["that it's open still, and why", said({ state: "opened", merge_error: "Something went wrong" }), /GitLab says: Something went wrong/],
    ["that it's locked", said({ state: "locked" }), /GitLab left it locked/],
    ["nothing", said(""), /GitLab left it as it was/],
  ])("PRS-04: where GitLab answers %s, its words are said and nothing is claimed", async (_how, answer, says) => {
    const one = site.mr(1);
    const { ask, get } = await plugin();
    site.refuses = () => answer;
    await expect(ask("pr.merge", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    const view = await get();
    expect(offered(view)).toEqual(["merge"]);
    expect(view.history.map((item) => item.key)).not.toContain(key(1));
    expect(one.state).toBe("opened");
  });
});

describe("Issues", () => {
  const card = { key: `${REPO}#5`, kind: "issue" as const, repo: REPO, number: 5, title: "Issue 5", url: `https://${REPO}/-/issues/5` };
  const asked = { key: card.key, target: card };
  const shown = ({ assigned, unclaimed }: AttentionView) => [assigned, unclaimed].map((of) => of.map(({ key: at }) => at));
  // With these assigned.
  const open = (...assignees: string[]) => site.issue(5, { assignees: assignees.map((name) => user(name)), createdAt: ago(50) });
  const assignees = () => site.issues[0].assignees.map(({ username }) => username);

  it("NXT-05, NXT-07, FRESH-02: Claim adds me and shows it, and Unclaim takes only me off", async () => {
    const issue = open();
    const { ask, view } = await plugin();
    expect(shown(await view())).toEqual([[], [card.key]]);
    expect(issueOffers((await view()).unclaimed[0], true, await view())).toMatchObject({ claims: true, start: "Claim & start", closes: true });
    expect(shown(await ask("issue.claim", asked))).toEqual([[card.key], []]);
    expect(assignees()).toEqual(["me"]);
    issue.assignees.push(user("bob"));
    expect(issueOffers((await view()).assigned[0], false, await view())).toMatchObject({ unclaims: true, closes: true });
    expect(shown(await ask("issue.unclaim", asked))[0]).toEqual([]);
    expect(assignees()).toEqual(["bob"]);
  });

  it("NXT-05, NXT-07: whoever else has it keeps it, claimed and given back", async () => {
    open("bob", "carol");
    const { ask } = await plugin();
    await ask("issue.claim", asked);
    expect(assignees()).toEqual(["bob", "carol", "me"]);
    await ask("issue.unclaim", asked);
    expect(assignees()).toEqual(["bob", "carol"]);
  });

  it.each<[string, string[], string, () => void, RegExp]>([
    ["one assignee is all it may have", ["bob"], "issue.claim", () => void (site.project(PATH).oneAssignee = true), /GitLab didn't assign you: bob has it/],
    ["it refuses", [], "issue.claim", () => void (site.refuses = () => said({ data: { done: { errors: ["Issue is locked"], issue: null } } })), /GitLab says: Issue is locked/],
    [
      "it keeps me",
      ["me"],
      "issue.unclaim",
      () => void (site.refuses = () => said({ data: { done: { errors: [], issue: { assignees: { nodes: [{ username: "me" }] } } } } })),
      /GitLab kept you assigned/,
    ],
    ["it doesn't let me", [], "issue.claim", () => void (site.refuses = () => said({ data: { done: null }, errors: [{ message: HIDDEN }] }, 1)), /You don't have permission for that/],
  ])("NXT-07, SAFE-01: where %s, that's said and nothing is shown as done", async (_how, has, name, so, says) => {
    open(...has);
    const { ask, get } = await plugin();
    const before = shown(await get());
    so();
    await expect(ask(name, asked)).rejects.toThrow(says);
    expect(shown(await get())).toEqual(before);
    expect(assignees()).toEqual(has);
  });

  it("NXT-07, SAFE-01: one claimed already, or that isn't there, is sent nothing", async () => {
    open("me", "bob");
    const { ask } = await plugin();
    await ask("issue.claim", asked);
    site.issues = [];
    await expect(ask("issue.claim", asked)).rejects.toThrow(/#5 wasn't found on git\.example\.com/);
    expect(site.writes()).toEqual([]);
  });

  it.each(["issue.claim", "issue.unclaim"])("PRIV-01, SAFE-01: signed in as someone else since, %s sends nothing, and their lists take the place of mine", async (name) => {
    site.mr(1);
    site.mr(2, { author: user("other") });
    open(...(name === "issue.claim" ? [] : ["me"]));
    const { ask, get } = await plugin();
    site.me = "other";
    await expect(ask(name, asked)).rejects.toThrow(/another account/i);
    expect(site.writes()).toEqual([]);
    expect(doing(await get())).toEqual([key(2)]);
  });

  it("NXT-11, SAFE-01: closing one that isn't there says so, rather than that I may not", async () => {
    open("me");
    const { ask, get } = await plugin();
    const before = shown(await get());
    site.issues = [];
    const failed = await ask("issue.close", { ...asked, reason: "completed" }).catch((error: Error) => error.message);
    expect(failed).toMatch(/wasn't found on git\.example\.com/);
    expect(failed).not.toMatch(/permission/);
    expect(shown(await get())).toEqual(before);
  });

  it("NXT-11, ATT-14, HIS-01: closes without a reason, with a comment only when I wrote one, goes to History, and Undo reopens it", async () => {
    const issue = open("me");
    const { ask } = await plugin();
    const after = await ask("issue.close", asked);
    expect([issue.state, issue.notes]).toEqual(["closed", []]);
    expect(shown(after)).toEqual([[], []]);
    const [done] = after.history.filter((item) => item.key === card.key);
    expect([finishText(done, new Date()), closeReasons(REPO, after.hosts)]).toEqual(["closed 0m ago", []]);
    expect(shown(await ask("issue.reopen", asked))[0]).toEqual([card.key]);
    expect(issue.state).toBe("opened");
    await ask("issue.close", { ...asked, comment: " Done elsewhere " });
    expect([issue.state, issue.notes.map(({ body }) => body)]).toEqual(["closed", ["Done elsewhere"]]);
  });

  it("ATT-24, ATT-14: Wrap up asks about one whose merge requests all merged, and Close closes it without a reason, with Undo", async () => {
    const issue = open("bob");
    site.mr(8, { state: "merged", mergedAt: ago(1), mergeUser: user("me"), description: "Closes #5", closes: [5] });
    const { ask, get } = await plugin();
    await vi.waitFor(async () => expect((await get()).feeds.history.fetchedAt).not.toBeNull());
    const asks = (view: AttentionView) => wrapItems(view, []).map(({ wrap }) => `${wrap.itemKey} ${wrap.finish}`);
    expect(asks(await get())).toEqual([expect.stringMatching(/#5 !8 merged 1h ago$/)]);
    const after = await ask("issue.close", asked);
    expect(asks(after)).toEqual([]);
    expect(issue.state).toBe("closed");
    expect(after.history.find((item) => item.key === card.key)).toMatchObject({ section: "done", children: [{ key: key(8) }] });
    expect(asks(await ask("issue.reopen", asked))).toHaveLength(1);
  });

  it("NXT-11: where GitLab leaves it open, that's said and it stays", async () => {
    const issue = open("me");
    const { ask, get } = await plugin();
    site.refuses = () => said({ state: "opened" });
    await expect(ask("issue.close", asked)).rejects.toThrow(/GitLab left it opened/);
    expect(shown(await get())[0]).toEqual([card.key]);
    expect(issue.state).toBe("opened");
  });

  it.each(
    ["issue.claim", "issue.unclaim", "issue.close", "issue.reopen"].flatMap(
      (name) =>
        [
          [name, { kind: "pr" }],
          [name, { key: `${REPO}!5` }],
          [name, { repo: `${HOST}/app?x=1/y` }],
          [name, { number: "5/../6" as never }],
        ] as const,
    ),
  )("SAFE-01: %s sends nothing for %j", async (name, at) => {
    open();
    const { ask } = await plugin();
    await expect(ask(name, { key: card.key, target: { ...card, ...at } })).rejects.toThrow("not an issue");
    expect(site.writes()).toEqual([]);
  });
});
