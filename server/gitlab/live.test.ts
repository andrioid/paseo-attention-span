import { describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { feedLine } from "../../shared/hosts";
import { actionUrl } from "../../shared/item-view";
import { isClear } from "../../shared/still";
import { asked as reviewer, gitLab, type GitLab, type MergeRequest, note, type Note, threaded, user } from "./fake";
import { gitLabHost } from "./source";
import { allowing, at, doing, harness, MINUTE, notes, now } from "../test-harness";

// GitLab's live lists, from what GitLab has to what the screen shows.

const DAY = 86_400_000;
const PATH = "group/sub/app";
const REPO = `gitlab.com/${PATH}`;
const key = (iid: number) => `${REPO}!${iid}`;
const url = (iid: number) => `https://gitlab.com/${PATH}/-/merge_requests/${iid}`;
const made = () => gitLab({ path: PATH });
// Its pictures are its own, by their path.
const bob = () => user("bob", { avatarUrl: "/uploads/-/system/user/avatar/1/avatar.png" });
// Someone else's merge request, with these comments.
const theirs = (site: GitLab, iid: number, notes: Note[] = [], fields: Partial<MergeRequest> = {}) => site.mr(iid, { author: bob(), notes, ...fields });
// Mine that merged or closed then.
const ended = (site: GitLab, iid: number, merged: boolean, when: string, fields: Partial<MergeRequest> = {}) =>
  site.mr(iid, { state: merged ? "merged" : "closed", updatedAt: when, ...(merged ? { mergedAt: when } : { closedAt: when }), ...fields });

// The service on it, allowing actions GitLab's source will have, so what it would offer shows; or only its own.
async function shown(site: GitLab, config: Record<string, unknown> = {}) {
  const adapter = gitLabHost(site.run);
  const h = harness({ refreshMinutes: 600, ...config }, { adapters: [allowing(adapter)] });
  await h.start();
  const refresh = () => (h.jump(MINUTE), h.service.get("live"));
  return { ...h, refresh, view: await now(h.service) };
}
const card = (view: AttentionView, iid: number, sigil = "!") => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === `${REPO}${sigil}${iid}`);
const offered = (view: AttentionView, iid: number) => card(view, iid)?.actions ?? [];
const chips = (view: AttentionView, iid: number) => card(view, iid)?.chips.map(({ text }) => text) ?? [];
const ours = (view: AttentionView) => doing(view).filter((of) => of.startsWith("gitlab.com"));
// Mine, each as `fields` say.
const mine = (...each: Partial<MergeRequest>[]) => {
  const site = made();
  each.forEach((fields, n) => site.mr(n + 1, fields));
  return site;
};

describe("GitLab's words", () => {
  it("ATT-03, ATT-04: an issue's card names its merge request, and a stack's says which is below", async () => {
    const site = made();
    site.issue(5, { assignees: [user("bob")] });
    site.mr(1, { closes: [5] });
    site.mr(2, { targetBranch: "b1", divergedFromTargetBranch: true });
    const { view } = await shown(site);
    const issue = card(view, 5, "#")!;
    expect(issue.chips.map(({ text }) => text).join()).toMatch(/MR ![12]/);
    expect(issue.children.flatMap((row) => row.chips.map(({ text }) => text)).join()).toContain("behind !1");
  });
});

describe("what a description closes", () => {
  const ELSEWHERE = "git.example.com";
  // The card my merge request !1 is under on a GitLab at ELSEWHERE, with only `issue` open there, once !1 says `description`.
  async function under(description: string, issue: string) {
    const site = gitLab({ host: ELSEWHERE, path: PATH });
    const [project, iid] = issue.split("#");
    site.issue(Number(iid), { project });
    site.mr(1, { description });
    const { view } = await shown(site);
    return [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.children.some((child) => child.key === `${ELSEWHERE}/${PATH}!1`))?.key ?? null;
  }
  const here = (...iids: number[]) => iids.map((iid) => `${PATH}#${iid}`);

  it.each<[string, string[], string[]]>([
    ["Closes #12", here(12), []],
    ["closing: #1. Fixed #2. Resolving #3. Implements #4, implementing #5", here(1, 2, 3, 4, 5), []],
    ["Closes #4, #6 and group/web#7. Not #8", [...here(4, 6), "group/web#7"], here(8)],
    ["Closes issue web#3", ["group/sub/web#3"], []],
    ["Fixes https://git.example.com/group/app/-/issues/7, resolves https://git.example.com:8443/a/b/c/-/work_items/8#note_1", ["group/app#7", "a/b/c#8"], []],
    ["Closes https://gitlab.com/group/app/-/issues/7 and https://git.example.com/group/app/-/merge_requests/9", [], ["group/app#7", "group/app#9"]],
    ["For #1, see #2, implement it. CLOSES #3, Closes !4, Closes group/app!5, Closes #6x", [], [...here(1, 2, 3, 4, 6), "group/app#5"]],
    ["> Fixes #1\n\n>>>\nCloses #2\n>>>\n<!-- Closes #3 -->\n`Fixes #4`\n```\nFixes #5\n```\nFixes x.html#6x\nFixes #7", here(7), here(1, 2, 3, 4, 5, 6)],
    [`${"x\n".repeat(100_000)}Closes #9`, here(9), []],
  ])("ATT-03: %j puts my merge request under %j, and not %j", async (description, closes, not) => {
    for (const issue of closes) expect(await under(description, issue), issue).toBe(`${ELSEWHERE}/${issue}`);
    for (const issue of not) expect(await under(description, issue), issue).toBeNull();
  });
});

describe("GitLab's verdict", () => {
  it.each([
    "CI_STILL_RUNNING",
    "CI_MUST_PASS",
    "DISCUSSIONS_NOT_RESOLVED",
    "NOT_APPROVED",
    "BLOCKED_STATUS",
    "REQUESTED_CHANGES",
    "SECURITY_POLICIES_VIOLATIONS",
    "MERGE_TIME",
    "NOT_OPEN",
    "SOMETHING_NEW",
  ])("PRS-13, PRS-04: %s never offers Merge, and GitLab's rules hold it up", async (detailedMergeStatus) => {
    const { view } = await shown(mine({ detailedMergeStatus }, { detailedMergeStatus, approved: false }));
    for (const iid of [1, 2]) {
      expect(card(view, iid)).toBeDefined();
      expect(offered(view, iid)).not.toContain("merge");
    }
    if (detailedMergeStatus !== "REQUESTED_CHANGES") expect(chips(view, 1)).toContain("blocked by repo rules");
  });

  it.each(["UNCHECKED", "CHECKING", "PREPARING", "APPROVALS_SYNCING"])("PRS-04: %s is still being worked out: no Merge yet, and the list is fetched again soon", async (detailedMergeStatus) => {
    const site = mine({ detailedMergeStatus });
    const h = await shown(site);
    expect(offered(h.view, 1)).toEqual([]);
    expect(chips(h.view, 1)).toContain("checking if it can merge");
    site.mrs[0].detailedMergeStatus = "MERGEABLE";
    await h.advance(6 * MINUTE);
    expect(offered(await now(h.service), 1)).toContain("merge");
  });

  it("PRS-04, UPS-07: MERGEABLE merges, behind too, and the card still says behind", async () => {
    const { view } = await shown(mine({}, { divergedFromTargetBranch: true }));
    expect([offered(view, 1), offered(view, 2)]).toEqual([["merge"], ["merge"]]);
    expect([chips(view, 1).includes("behind main"), chips(view, 2).includes("behind main")]).toEqual([false, true]);
  });

  it.each<[string, Partial<MergeRequest>]>([
    ["says so", { detailedMergeStatus: "NEED_REBASE", divergedFromTargetBranch: true, shouldBeRebased: true }],
    ["says CI runs first", { detailedMergeStatus: "CI_STILL_RUNNING", divergedFromTargetBranch: true, shouldBeRebased: true, headPipeline: { status: "RUNNING" } }],
  ])("UPS-07: where it needs a rebase and GitLab %s, it's updated first", async (_how, fields) => {
    expect(offered((await shown(mine(fields))).view, 1)).toEqual(["update"]);
  });

  it.each<[string, Partial<MergeRequest>, (site: GitLab) => void]>([
    ["I may not merge it", { userPermissions: { canMerge: false } }, () => {}],
    ["a merge train is on", { mergeTrainsCount: 0 }, () => {}],
    ["a merge train is on, as its project says", {}, (site) => void (site.project(PATH).mergeTrains = true)],
    ["it's being rebased", { rebaseInProgress: true }, () => {}],
    ["GitLab doesn't say how far it is", { detailedMergeStatus: null }, () => {}],
    ["GitLab doesn't say whether it's behind", { divergedFromTargetBranch: null }, () => {}],
  ])("PRS-04: mergeable, but %s: no Merge", async (_why, fields, so) => {
    const site = mine(fields, { ...fields, approved: false });
    so(site);
    const { view } = await shown(site);
    for (const iid of [1, 2]) {
      expect(card(view, iid)).toBeDefined();
      expect(offered(view, iid)).not.toContain("merge");
    }
  });

  it("PRS-05, UPS-01: conflicts are flagged, a draft is a draft, and what's stacked is one card", async () => {
    const { view } = await shown(
      mine({ detailedMergeStatus: "CONFLICT", conflicts: true }, { draft: true, detailedMergeStatus: "DRAFT_STATUS" }, {}, { targetBranch: "b3" }, { sourceProjectId: 999 }, { targetBranch: "b5" }),
    );
    expect(chips(view, 1)).toContain("conflicts");
    expect(card(view, 2)).toMatchObject({ section: "drafts", draft: true });
    expect(card(view, 3)!.children.map((child) => child.key)).toEqual([key(4)]);
    // A fork's branch isn't the project's, whatever it's called.
    expect(card(view, 5)!.children).toEqual([]);
  });
});

describe("pipelines", () => {
  it.each([
    ["SUCCESS", "CI passed"],
    ["FAILED", "CI failing"],
    ["CANCELED", "CI failing"],
    ["RUNNING", "CI running"],
    ["CREATED", "CI running"],
    ["SCHEDULED", "CI running"],
  ])("PRS-01, PRS-04: %s reads as “%s”", async (status, said) => {
    const { view } = await shown(mine({ headPipeline: { status } }));
    expect(chips(view, 1)).toContain(said);
    expect(offered(view, 1).includes("merge")).toBe(said === "CI passed");
  });

  it.each(["SKIPPED", "MANUAL", null])("PRS-14, PRS-04: where nothing ran (%s) it merges, and no CI is said to have passed", async (status) => {
    const { view } = await shown(mine({ headPipeline: status === null ? null : { status } }));
    expect(chips(view, 1)).toEqual(["approved"]);
    expect(offered(view, 1)).toEqual(["merge"]);
  });

  // A pipeline waiting for a job to be started by hand, with GitLab's verdict.
  const manual = (iid: number, detailedMergeStatus: string, fields: Partial<MergeRequest> = {}): Partial<MergeRequest> => ({
    headPipeline: { status: "MANUAL", path: `/${PATH}/-/pipelines/${iid}` },
    detailedMergeStatus,
    ...fields,
  });

  it.each([
    ["CI_MUST_PASS", true],
    ["CI_MUST_PASS", false],
    ["CI_STILL_RUNNING", true],
    ["CI_STILL_RUNNING", false],
  ])(
    "PRS-01, PRS-09, WAI-01: a manual job that blocks the merge (%s, approved: %s) is mine to start, on its pipeline's page, with nothing to fix or rerun, until it's started",
    async (verdict, approved) => {
      const fields = { approved, reviewers: [reviewer("bob", approved ? "APPROVED" : "UNREVIEWED")], commits: [{ committedDate: at(-30 * DAY) }] };
      const site = mine(manual(1, verdict, fields), {}, manual(3, verdict, { targetBranch: "b2" }));
      site.origin = "https://gitlab.com:8443";
      const h = await shown(site);
      const found = card(h.view, 1)!;
      expect(found.section).toBe("ci");
      expect(chips(h.view, 1).filter((chip) => /job|CI|rules/.test(chip))).toEqual(["manual job to start"]);
      expect(found.actions).toEqual(["start_job"]);
      expect(found.wait?.tooLong).toBeUndefined(); // nobody to nudge before
      expect(actionUrl("start_job", found)).toBe(`https://gitlab.com:8443/${PATH}/-/pipelines/1`);
      expect(card(h.view, 2)!.children.flatMap((row) => row.chips.map(({ text }) => text))).toContain("manual job to start");
      Object.assign(site.mrs[0], { detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" } });
      const view = await h.refresh();
      expect(chips(view, 1)).not.toContain("manual job to start");
      expect(offered(view, 1)).not.toContain("start_job");
    },
  );

  it.each(["MERGEABLE", "NOT_APPROVED", "DISCUSSIONS_NOT_RESOLVED"])("PRS-01: a manual job isn't said to block where GitLab says %s", async (verdict) => {
    const { view } = await shown(mine(manual(1, verdict)));
    expect(card(view, 1)!.section).not.toBe("ci");
    expect(chips(view, 1)).not.toContain("manual job to start");
    expect(offered(view, 1)).not.toContain("start_job");
  });

  it("PRS-04: one of a kind that's new doesn't offer Merge", async () => {
    const { view } = await shown(mine({ headPipeline: { status: "SOMETHING_NEW" } }));
    expect(card(view, 1)).toBeDefined();
    expect(offered(view, 1)).not.toContain("merge");
  });
});

describe("reviews", () => {
  it("REV-01: someone's merge request is mine to review until I've reviewed it, though I stay a reviewer", async () => {
    const site = made();
    theirs(site, 1, [], { reviewers: [reviewer("Me", "UNREVIEWED")] });
    theirs(site, 2, [], { reviewers: [reviewer("me", "REVIEW_STARTED")] });
    ["REVIEWED", "APPROVED", "REQUESTED_CHANGES", "UNAPPROVED"].forEach((state, n) => theirs(site, 3 + n, [], { reviewers: [reviewer("me", state), reviewer("carol", "UNREVIEWED")] }));
    // Asked of others only.
    theirs(site, 9, [], { reviewers: [reviewer("carol", "UNREVIEWED")] });
    const { view } = await shown(site);
    expect(ours(view).sort()).toEqual([key(1), key(2)]);
    expect(card(view, 1)).toMatchObject({ section: "review", person: { login: "bob", avatarUrl: "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png" } });
  });

  it("REV-01: those I've reviewed leave room for the ones I haven't", async () => {
    const site = made();
    for (let n = 1; n <= 40; n++) theirs(site, n, [], { reviewers: [reviewer("me", "APPROVED")], updatedAt: at(-MINUTE) });
    theirs(site, 50, [], { reviewers: [reviewer("me", "UNREVIEWED")] });
    expect(ours((await shown(site)).view)).toEqual([key(50)]);
  });

  it.each<[string, (site: GitLab) => void]>([
    ["doesn't take which", (site) => void site.lacks.push("CurrentUser.reviewRequestedMergeRequests(reviewStates)")],
    ["doesn't know one of them", (site) => void (site.reviewStates = site.reviewStates.filter((state) => state !== "REVIEW_STARTED"))],
  ])("REV-01, HIS-01: a GitLab that %s still lists them, and History", async (_how, older) => {
    const site = made();
    ["APPROVED", "UNREVIEWED"].forEach((state, n) => theirs(site, n + 1, [], { reviewers: [reviewer("me", state)] }));
    older(site);
    const { view } = await shown(site);
    expect([ours(view), view.feeds.live.error, view.feeds.history.error]).toEqual([[key(2)], null, null]);
  });

  it("WAI-01, PRS-12: mine waits on reviewers who owe a review, not on those who've given one", async () => {
    const pending = { approved: false, detailedMergeStatus: "NOT_APPROVED" };
    const { view } = await shown(mine({ ...pending, reviewers: [reviewer("bob", "UNREVIEWED"), reviewer("carol", "REVIEWED")] }, { ...pending, reviewers: [reviewer("carol", "REVIEWED")] }));
    expect(view.waiting.find(({ items }) => items.some((item) => item.key === key(1)))!.who).toMatchObject({ login: "bob", host: "gitlab.com" });
    expect(card(view, 2)!.section).toBe("needs_reviewer");
  });

  it("PRS-02: changes asked for are mine until a commit after them, or for good while GitLab doesn't say when they were", async () => {
    const asked = (when: string | null, committedDate: string): Partial<MergeRequest> => ({
      approved: false,
      detailedMergeStatus: "REQUESTED_CHANGES",
      commits: [{ committedDate }],
      reviewers: [reviewer("bob", "REQUESTED_CHANGES", when)],
    });
    const { view } = await shown(mine(asked(at(-DAY), at(-2 * DAY)), asked(at(-2 * DAY), at(-DAY)), asked(null, at(-2 * DAY))));
    expect([1, 2, 3].map((iid) => card(view, iid)!.section)).toEqual(["changes", "wait_reviewer", "changes"]);
  });

  it("PRS-03, PRS-12: approved is GitLab's word; one it doesn't say so of, with nobody asked, needs a reviewer", async () => {
    const { view } = await shown(mine({ approved: false }, { approved: true }));
    expect([1, 2].map((iid) => chips(view, iid).includes("approved"))).toEqual([false, true]);
    expect([1, 2].map((iid) => card(view, iid)?.section)).toEqual(["needs_reviewer", "ready"]);
  });

  it("PRS-02: unresolved threads others spoke last in are mine; resolved ones, my own replies and GitLab's own notes aren't", async () => {
    const said = (...of: Note[]) => ({ notes: of });
    const { view } = await shown(
      mine(
        said(threaded("a", false, note("bob", "Rename it")), ...["And this", "Done"].map((body, n) => threaded("b", false, note(n ? "me" : "bob", body))), threaded("c", true, note("bob", "Old"))),
        said(threaded("d", false, note("bob", "Why")), threaded("d", false, note("me", "Because"))),
        said(note("bob", "requested review", { system: true }), threaded("e", false, note("bob", "changed this line", { system: true }))),
      ),
    );
    expect(chips(view, 1)).toContain("1 unresolved");
    expect([1, 2, 3].map((iid) => card(view, iid)!.section)).toEqual(["changes", "ready", "ready"]);
  });

  it("ATT-16: a comment on mine after my own is mine to answer, until I reacted to it, however many did before me", async () => {
    const fans = [...Array.from({ length: 30 }, (_, n) => user(`fan${n}`)), user("me")].map((by) => ({ user: by, name: "thumbsup" }));
    const { view } = await shown(mine(...[1, 2].map((iid) => ({ notes: [note("me", "Ready", { createdAt: at(-120 * MINUTE) }), note("bob", "Looks slow", { awardEmoji: iid === 2 ? fans : [] })] }))));
    expect([1, 2].map((iid) => card(view, iid)!.section)).toEqual(["answered", "ready"]);
  });
});

describe("mentions", () => {
  it("MEN-01, MEN-03: someone waiting for me on a merge request or an issue shows, in their words, each under its own key", async () => {
    const site = made();
    const draft = theirs(site, 12, [note("bob", "Could you look, @me?")], { draft: true });
    site.todo(draft);
    site.todo(draft, { action: "directly_addressed" });
    site.todo(site.issue(12, { description: "@me knows", descriptionHtml: note("bob", "@me knows").bodyHtml, createdAt: at(-3 * DAY) }));
    const { view } = await shown(site);
    expect(card(view, 12)).toMatchObject({ section: "reply", kind: "pr", person: { login: "bob", snippet: "Could you look, @me?" } });
    expect(card(view, 12, "#")).toMatchObject({ section: "reply", kind: "issue", person: { login: "bob" } });
    expect(ours(view)).toHaveLength(2);
  });

  it("MEN-01: a to-do that's done, or that addresses me directly, still says where to look, and one of another kind doesn't", async () => {
    const site = made();
    const asking = (iid: number) => theirs(site, iid, [note("bob", "@me please", { createdAt: at(-120 * MINUTE) })]);
    site.todo(asking(1), { state: "done" });
    site.todo(asking(2), { action: "build_failed" });
    site.todo(asking(3), { action: "directly_addressed" });
    expect(ours((await shown(site)).view).sort()).toEqual([key(1), key(3)]);
  });

  it("MEN-02: replying, reviewing or reacting since clears it, whatever its to-do says", async () => {
    const site = made();
    const asking = (fields: Partial<Note> = {}) => note("bob", "@me please", { createdAt: at(-120 * MINUTE), ...fields });
    site.todo(theirs(site, 1, [asking(), note("me", "Yes")]));
    site.todo(theirs(site, 2, [asking({ awardEmoji: [{ user: user("ME"), name: "thumbsup" }] })]));
    site.todo(theirs(site, 3, [asking()], { reviewers: [reviewer("me", "APPROVED")] }));
    site.todo(theirs(site, 4, [asking()]));
    expect(ours((await shown(site)).view)).toEqual([key(4)]);
  });

  it.each([
    ["@all", `<a class="gfm gfm-project_member" data-project="4" data-original="@all" data-reference-type="user">@all</a>`],
    ["a group", `<a class="gfm gfm-project_member" data-group="4" data-original="@me" data-reference-type="user">@me</a>`],
    ["someone else's quoted words", `<blockquote><p>${note("bob", "@me").bodyHtml}</p></blockquote><p>Agreed</p>`],
    ["code", "<p><code>@me</code></p>"],
    ["nobody", "<p>Fixed</p>"],
  ])("MEN-04: a to-do about %s isn't a mention of me", async (_what, bodyHtml) => {
    const site = made();
    site.todo(theirs(site, 1, [note("bob", "@me", { bodyHtml })]));
    expect(ours((await shown(site)).view)).toEqual([]);
  });

  it("MEN-05, MEN-01: a bot's comment, a system note, what's closed and what's older than mentionDays aren't waiting for me; a bot's thread to resolve is", async () => {
    const site = made();
    const bot = user("bot", { bot: true });
    site.todo(theirs(site, 1, [note(bot, "@me hi")]));
    site.todo(theirs(site, 2, [note("bob", "@me assigned", { system: true })]));
    site.todo(theirs(site, 3, [note("bob", "@me")], { state: "merged" }));
    site.todo(theirs(site, 4, [note("bob", "@me")]), { createdAt: at(-31 * DAY) });
    site.todo(theirs(site, 5, [threaded("t", false, note(bot, "@me fix this"))]));
    expect(ours((await shown(site)).view)).toEqual([key(5)]);
  });

  it("MEN-01: one on my own merge request shows without a to-do", async () => {
    const { view } = await shown(mine({ notes: [note("bob", "@me ?")] }));
    expect(card(view, 1)).toMatchObject({ section: "reply", person: { login: "bob" } });
  });

  it("SAFE-01: nothing is changed on GitLab by looking, its to-dos included", async () => {
    const site = mine({});
    site.todo(theirs(site, 2, [note("bob", "@me")]));
    ended(site, 3, false, at(-DAY));
    await shown(site);
    expect(site.writes()).toEqual([]);
    expect(site.todos.map(({ state }) => state)).toEqual(["pending"]);
  });
});

describe("the rest of a refresh", () => {
  it("NXT-06, ATT-03: issues assigned to me are in Next up, by their own project and number, and my merge request is under the one it closes", async () => {
    const site = made();
    const [seven, eight] = [7, 8].map((iid) => site.issue(iid, { assignees: [user("me")], labels: ["bug"] }));
    site.mr(1, { closes: [7] });
    const h = await shown(site);
    const assigned = (view: AttentionView) => view.assigned.map((of) => of.key).filter((of) => of.startsWith("gitlab.com"));
    expect(assigned(h.view)).toEqual([`${REPO}#8`]);
    expect(card(h.view, 7, "#")).toMatchObject({ kind: "issue", children: [{ key: key(1) }] });
    expect(seven.state).toBe("opened");
    // Signed in as someone else since, theirs.
    site.me = "other";
    eight.assignees = [user("other")];
    expect(assigned(await h.refresh())).toEqual([`${REPO}#8`]);
    expect((await now(h.service)).logins).toMatchObject({ "gitlab.com": "other" });
  });

  it("HIS-07, GH-01: who merged or closed mine is said, looked up once per close, and nobody is named while GitLab doesn't say", async () => {
    const site = made();
    ended(site, 1, true, at(-DAY), { mergeUser: user("bob") });
    ended(site, 2, true, at(-DAY), { mergeUser: user("me") });
    ended(site, 3, false, at(-DAY), { closedBy: user("carol") });
    ended(site, 4, false, at(-DAY));
    ended(site, 5, false, at(-40 * DAY), { closedBy: user("carol") });
    const six = ended(site, 6, false, at(-DAY));
    site.breaks.push({ of: six, rest: true });
    const h = await shown(site);
    const said = (view: AttentionView) =>
      notes(view)
        .flatMap(({ key: of, change }) => (of.includes("gitlab.com") || JSON.stringify(change).includes("gitlab.com") ? [`${change?.kind} ${change?.number} ${change?.actor}`] : []))
        .sort();
    expect(said(h.view)).toEqual(["closed 3 carol", "merged 1 bob"]);
    // One that can't be read is named, and can't need me.
    expect(feedLine(h.view.feeds.live)?.problems.join()).toContain(key(6));
    expect(isClear({ ...h.view, doing: [] })).toBe(true);
    site.breaks = [];
    six.closedBy = user("dave");
    const lookups = () => site.requests.filter(({ path }) => /merge_requests\/\d+$/.test(path)).map(({ path }) => path);
    h.jump(60 * MINUTE);
    expect(said(await h.refresh())).toEqual(["closed 3 carol", "closed 6 dave", "merged 1 bob"]);
    const before = lookups().length;
    await h.refresh();
    expect(lookups().length).toBeLessThanOrEqual(before);
    expect(lookups().filter((request) => request.endsWith("/3")).length).toBeLessThanOrEqual(1);
  });

  it("HIS-07, GH-01: closes nobody can be read for hold up no other, and aren't asked of at each refresh", async () => {
    const site = made();
    const closed = Array.from({ length: 12 }, (_, n) => ended(site, n + 1, false, at(-DAY)));
    for (const one of closed.slice(0, 11)) site.breaks.push({ of: one, rest: true });
    closed[11].closedBy = user("carol");
    const h = await shown(site);
    const asked = () => site.requests.splice(0).filter(({ path }) => /merge_requests\/\d+$/.test(path)).length;
    expect(asked()).toBeLessThanOrEqual(10);
    const view = await h.refresh();
    expect(notes(view).map(({ change }) => change?.number)).toContain(12);
    expect(asked()).toBeLessThanOrEqual(6);
    for (let refresh = 0; refresh < 20; refresh++) await h.refresh();
    expect(asked()).toBeLessThanOrEqual(0);
    h.jump(DAY);
    site.breaks = site.breaks.filter(({ of }) => of !== closed[0]);
    closed[0].closedBy = user("dave");
    expect(notes(await h.refresh()).map(({ change }) => change?.number)).toContain(1);
    expect(asked()).toBeLessThanOrEqual(10);
  });

  it("GH-01: a refresh is no more than 5 requests, however much there is", async () => {
    const site = made();
    for (let n = 1; n <= 40; n++) {
      site.mr(n);
      theirs(site, 100 + n, [], { reviewers: [reviewer("me", "UNREVIEWED")] });
      site.todo(site.issue(n));
      ended(site, 200 + n, true, at(-DAY), { mergeUser: user("me") });
    }
    const h = await shown(site);
    expect(site.requests.length).toBeLessThanOrEqual(9); // the first, with History's 4
    for (let refresh = 0; refresh < 2; refresh++) {
      site.requests.length = 0;
      await h.refresh();
      expect(site.requests.length).toBeLessThanOrEqual(5);
    }
  });

  it("SRC-01: a GitLab too old for some of it answers with less, not with an error", async () => {
    const site = mine({});
    site.lacks = ["MergeRequest.mergeTrainsCount", "MergeRequest.workItemRelations", "Note.awardEmoji", "MergeRequest.awardEmoji"];
    const { view } = await shown(site);
    expect(offered(view, 1)).toEqual(["merge"]);
    expect(view.feeds.live.error).toBeNull();
  });

  it.each<[string, (site: GitLab) => void, RegExp]>([
    ["signed out", (site) => void (site.me = null), /gitlab\.com: Signed out of gitlab\.com\. Run glab auth login --hostname gitlab\.com/],
    ["turned away", (site) => void (site.down = { code: 1, stdout: '{"message":"401 Unauthorized"}', stderr: "glab: 401 Unauthorized (HTTP 401)" }), /Run glab auth login --hostname gitlab\.com/],
    ["GitLab down", (site) => void (site.down = { code: 1, stdout: "down", stderr: "\n   ERROR  \n  Get user: connection refused. \n" }), /gitlab\.com: Get user: connection refused/],
    ["one list failing", (site) => void site.breaks.push({ field: "authoredMergeRequests", args: { state: "opened" }, quiet: true }), /gitlab\.com: GitLab left out/],
  ])("FRESH-01, SET-01: %s, the last lists stay, GitHub's go on, and it says why", async (_how, fail, says) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = mine({});
    const h = await shown(site);
    fail(site);
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(says);
    expect(card(view, 1)).toBeDefined();
    expect(doing(view).length).toBeGreaterThan(1);
    said.mockRestore();
  });

  it.each<[string, (site: GitLab) => void]>([
    // A merge request of mine, its pipeline, a review request and an issue are the contract suite's.
    ["one that ended", (site) => void site.breaks.push({ of: ended(site, 9, true, at(-MINUTE)) })],
    ["a to-do", (site) => void site.breaks.push({ of: site.todo(site.issue(5)), field: "target" })],
  ])("FRESH-01, PRS-04: where an error left out %s, the last lists stay and it says so", async (_what, fail) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = mine({ headPipeline: { status: "FAILED" } });
    const h = await shown(site);
    fail(site);
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(/^gitlab\.com: GitLab left something out/);
    expect(chips(view, 1)).toContain("CI failing");
    said.mockRestore();
  });

  // What an error beside my merge requests took, and what the refresh then says.
  const taken = async (field: keyof MergeRequest, pathless = false) => {
    const site = mine({}, {});
    site.breaks.push({ of: site.mrs[0], field, pathless });
    const { view } = await shown(site);
    return { view, line: feedLine(view.feeds.live), settled: isClear({ ...view, doing: [] }) };
  };

  it.each<[string, keyof MergeRequest, RegExp]>([
    ["how far it's behind", "divergedFromTargetBranch", /behind/],
    ["what I may do", "userPermissions", /can merge/],
  ])("FRESH-01, PRS-04, ATT-18: an error that leaves out %s costs that merge request its Merge, the line names it, and nothing is calm", async (_what, field, says) => {
    const { view, line, settled } = await taken(field);
    expect([view.feeds.live.error, offered(view, 1), offered(view, 2), settled]).toEqual([null, [], ["merge"], false]);
    expect(line?.text).toMatch(/partly/i);
    expect(line?.problems.join()).toMatch(says);
    expect(line?.problems.join()).toContain(key(1));
    expect(line?.problems.join()).not.toContain(key(2));
    expect(chips(view, 1)).toEqual(["approved"]);
  });

  it("FRESH-01, ATT-18: an error that leaves out what decides nothing is said, and the lists may be calm", async () => {
    const { view, line, settled } = await taken("awardEmoji");
    expect([view.feeds.live.error, offered(view, 1), settled]).toEqual([null, ["merge"], true]);
    expect(line?.text).toMatch(/partly/i);
  });

  it("FRESH-01, PRS-04: a pipeline an error that says no place may have taken isn't none", async () => {
    const { view, line, settled } = await taken("headPipeline", true);
    expect([offered(view, 1), offered(view, 2), settled]).toEqual([[], ["merge"], false]);
    expect(line?.problems.join()).toContain(key(1));
  });

  it("PRS-04, ATT-18: where GitLab itself doesn't say whether it can merge, the line names it, and no chip does; one it's still checking is said on its card", async () => {
    const { view } = await shown(mine({ detailedMergeStatus: null }, { detailedMergeStatus: "CHECKING" }, { draft: true, detailedMergeStatus: null }));
    const problems = feedLine(view.feeds.live)?.problems.join();
    expect(problems).toContain(key(1));
    for (const iid of [2, 3]) expect(problems).not.toContain(key(iid));
    expect([chips(view, 1), offered(view, 1), chips(view, 2).length > 1, isClear({ ...view, doing: [] })]).toEqual([["approved"], [], true, false]);
  });

  describe("a required pipeline that never ran", () => {
    const none = (fields: Partial<MergeRequest> = {}, createPipeline: boolean | null = true) => {
      const site = mine({ headPipeline: null, detailedMergeStatus: "CI_MUST_PASS", ...fields });
      site.project(PATH).createPipeline = createPipeline;
      return site;
    };

    it("PRS-01, PRS-13: is mine to run, on the page of its pipelines, where GitLab says I may see them", async () => {
      const { view } = await shown(none());
      const found = card(view, 1)!;
      expect([found.section, found.actions]).toEqual(["ci", ["start_job"]]);
      expect(chips(view, 1).join()).toMatch(/required pipeline hasn't run/);
      expect(chips(view, 1).join()).not.toMatch(/rules|manual/);
      expect(actionUrl("start_job", found)).toBe(`${url(1)}/pipelines`);
    });

    it.each<[string, Partial<MergeRequest>, boolean | null]>([
      ["GitLab doesn't say I may see them", {}, null],
      ["I may not", {}, false],
      ["it's a fork's", { sourceProjectId: 999 }, true],
      ["it was pushed just now", { updatedAt: at(-MINUTE) }, true],
    ])("PRS-13: waits where %s", async (_how, fields, may) => {
      const { view } = await shown(none(fields, may));
      expect(view.waiting.flatMap(({ items }) => items).map((item) => item.key)).toContain(key(1));
      expect(offered(view, 1)).not.toContain("start_job");
    });
  });
});
