import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Target } from "../../shared/attention";
import { gitLab, HOST, issue, mr, PATH, user } from "./fake";
import { gitLabHost } from "./source";
import { harness, now } from "../test-harness";

// What only GitLab does, from what glab answers to what's shown, and what reaches GitLab from a tap.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
const REPO = `${HOST}/${PATH}`;
const REST = `projects/${encodeURIComponent(PATH)}`;
const labels = (...titles: string[]) => ({ nodes: titles.map((title) => ({ title })) });
const cards = (view: AttentionView) => [...view.doing, ...view.waiting].flatMap(({ items }) => items);
const card = (view: AttentionView, iid: number) => cards(view).find(({ key }) => key === `${REPO}!${iid}`)!;
async function shown(site: ReturnType<typeof gitLab>["site"], run: ReturnType<typeof gitLab>["run"], config: Record<string, unknown> = {}) {
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: (clock) => [gitLabHost(run, clock)] });
  await h.start();
  return now(h.service);
}
// A merge request of mine, or an issue, as a tap's target.
const target = (iid: number, kind: Target["kind"] = "pr", fields: Partial<Target> = {}): Target => ({
  kind,
  key: `${REPO}${kind === "pr" ? "!" : "#"}${iid}`,
  repo: REPO,
  number: iid,
  title: "t",
  url: "u",
  ...fields,
});

describe("GitLab's lists", () => {
  it("PRS-04, PRS-01, PRS-13: GitLab says whether it may merge: Merge where it says so, Fix where its pipeline must pass, neither while it wants approval", async () => {
    const { site, run } = gitLab();
    site.lists.mine = {
      mine: {
        nodes: [
          mr(1),
          mr(2, { headPipeline: { status: "FAILED" }, detailedMergeStatus: "CI_MUST_PASS" }),
          mr(3, { approved: false, detailedMergeStatus: "NOT_APPROVED", reviewers: { nodes: [{ ...user("bob"), mergeRequestInteraction: { reviewState: "UNREVIEWED" } }] } }),
        ],
      },
    };
    const view = await shown(site, run);
    expect([1, 2, 3].map((iid) => [card(view, iid).section, card(view, iid).actions.includes("merge")])).toEqual([
      ["ready", true],
      ["ci", false],
      ["wait_review", false],
    ]);
  });

  it("PRS-03, PRS-12: unasked, it needs a reviewer where its rules require approvals; where none are, or GitLab doesn't say, it's ready to merge", async () => {
    const { site, run } = gitLab();
    site.lists.mine = {
      mine: { nodes: [mr(1, { approved: false, approvalsRequired: 1, detailedMergeStatus: "NOT_APPROVED" }), mr(2, { approved: false, approvalsRequired: 0 }), mr(3, { approved: false })] },
    };
    const view = await shown(site, run);
    expect([1, 2, 3].map((iid) => [card(view, iid).section, card(view, iid).actions[0]])).toEqual([
      ["needs_reviewer", "request_review"],
      ["ready", "merge"],
      ["ready", "merge"],
    ]);
  });

  it("PRS-03: approved where its rules require no approval and nobody gave one isn't approved: with its pipeline running, it waits on CI", async () => {
    const { site, run } = gitLab();
    site.lists.mine = { mine: { nodes: [mr(1, { approved: true, approvalsRequired: 0, headPipeline: { status: "RUNNING" }, detailedMergeStatus: "CI_STILL_RUNNING" })] } };
    const item = card(await shown(site, run), 1);
    expect([item.section, item.chips.map(({ text }) => text)]).toEqual(["wait_ci", ["CI running"]]);
  });

  it("PRS-01: an older GitLab, without fields a newer one has, still answers every list, asked again without them", async () => {
    const { site, run } = gitLab();
    site.older = ["MergeRequest.workItemRelations", "MergeRequest.mergeTrainsCount", "UserMergeRequestInteraction.approvedAt"];
    site.lists.mine = { mine: { nodes: [mr(1, { headPipeline: { status: "FAILED" }, detailedMergeStatus: "CI_MUST_PASS" })] } };
    const view = await shown(site, run);
    expect([card(view, 1).section, view.feeds.live.error]).toEqual(["ci", null]);
  });

  it("ATT-03: a description's closing keyword puts my merge request under that issue; only mentioning one doesn't", async () => {
    const { site, run } = gitLab();
    site.lists.mine = { mine: { nodes: [mr(1, { description: "Closes #12" }), mr(2, { description: "See #12" })] } };
    site.lookup[`project(fullPath: "${PATH}") { fullPath workItems`] = {
      fullPath: PATH,
      workItems: { nodes: [{ iid: "12", title: "Issue 12", webUrl: "https://gitlab.com/group/app/-/issues/12", state: "OPEN", widgets: [{ closingMergeRequests: { nodes: [] } }] }] },
    };
    const view = await shown(site, run);
    const under = (key: string) => cards(view).find((one) => one.key === key || one.children.some((child) => child.key === key))?.key;
    expect([under(`${REPO}!1`), under(`${REPO}!2`)]).toEqual([`${REPO}#12`, `${REPO}!2`]);
  });

  it("NXT-02, NXT-03, NXT-10: scoped labels are Next up's priority, effort and scope, ranked by their number", async () => {
    const { site, run } = gitLab();
    site.lookup['group(fullPath: "group")'] = {
      issues: { nodes: [issue(5, { labels: labels("priority::3", "effort::1") }), issue(6, { labels: labels("priority::1", "team::web::frontend") }), issue(7)] },
    };
    const view = await shown(site, run, { gitlab: { nextUp: { groups: ["group"], scope: { field: "team::web" } } } });
    expect(view.unclaimed.map(({ number, priority, effort, scope }) => [number, priority, effort, scope])).toEqual([
      [6, "1", undefined, "frontend"],
      [5, "3", "1", undefined],
      [7, undefined, undefined, undefined],
    ]);
  });
});

describe("what a tap sends GitLab", () => {
  const sha = "a".repeat(40);

  it("PRS-04: Merge sends the head I saw; one GitLab won't do says why in plain words, and nothing's merged", async () => {
    const { site, run } = gitLab();
    const source = gitLabHost(run).source(HOST);
    site.refuse = "405 Method Not Allowed";
    site.rest[`${REST}/merge_requests/1`] = { state: "opened", detailed_merge_status: "need_rebase" };
    await expect(source.merge!(target(1, "pr", { headRefOid: sha }))).rejects.toThrow("GitLab says it has to be rebased first.");
    site.refuse = null;
    await source.merge!(target(1, "pr", { headRefOid: sha }));
    expect(site.wrote.map(({ path, body }) => [path, body.sha])).toEqual([
      [`${REST}/merge_requests/1/merge`, sha],
      [`${REST}/merge_requests/1/merge`, sha],
    ]);
  });

  it("UPS-03: bringing it up to date is refused, and nothing's sent, where it has commits I haven't seen", async () => {
    const { site, run } = gitLab();
    site.rest[`${REST}/merge_requests/1?include_rebase_in_progress=true&include_diverged_commits_count=true`] = { state: "opened", sha: "b".repeat(40) };
    await expect(gitLabHost(run).source(HOST).updateBranch!(target(1, "pr", { headRefOid: sha }))).rejects.toThrow("It has commits you haven't seen");
    expect(site.wrote).toEqual([]);
  });

  it("NXT-11, ATT-24, ATT-14: an issue is closed without a reason, my comment posted first; Undo reopens it", async () => {
    const { site, run } = gitLab();
    const source = gitLabHost(run).source(HOST);
    await source.closeIssue!(target(12, "issue"), "not_planned", " Done elsewhere ");
    await source.reopenIssue!(target(12, "issue"));
    expect(site.wrote).toEqual([
      { path: `${REST}/issues/12/notes`, body: { body: "Done elsewhere" } },
      { path: `${REST}/issues/12`, body: { state_event: "close" } },
      { path: `${REST}/issues/12`, body: { state_event: "reopen" } },
    ]);
  });

  it("PRS-12, ATT-14: asking a reviewer keeps who's asked; Undo can't take back someone who has reviewed", async () => {
    const { site, run } = gitLab();
    const source = gitLabHost(run).source(HOST);
    site.lookup['mergeRequest(iid: "1")'] = {
      mergeRequest: { reviewers: { nodes: [{ id: "gid://gitlab/User/2", ...user("bob"), mergeRequestInteraction: { reviewState: "REVIEWED" } }] }, activity: { nodes: [] } },
    };
    await source.requestReviewers!(target(1), ["carol"], true);
    await expect(source.requestReviewers!(target(1), ["bob"], false)).rejects.toThrow("GitLab can't take back asking bob, who has reviewed it.");
    expect(site.wrote.map(({ body }) => body.names)).toEqual([["carol"]]);
  });

  it("SRC-02: a group or project is checked where it lives, saved under GitLab's own path, and a typo is said", async () => {
    const { site, run } = gitLab();
    const source = gitLabHost(run).source(HOST);
    site.rest["projects/Group%2FApp"] = { path_with_namespace: "group/app" };
    expect(await source.checkCoverage!("repo", "https://gitlab.com/Group/App/-/tree/main")).toEqual({ name: "group/app", error: null });
    expect(await source.checkCoverage!("repo", "group/ap")).toEqual({ name: null, error: "group/ap wasn't found as a project on gitlab.com, or glab's account can't see it" });
  });
});
