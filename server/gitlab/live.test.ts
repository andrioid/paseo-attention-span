import { describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { feedLine } from "../../shared/hosts";
import { actionUrl } from "../../shared/item-view";
import { isClear } from "../../shared/still";
import { type EndedMergeRequest, type IssueThread, listed, type MergeRequest } from "./adapter";
import { gitLabHost } from "./source";
import type { CliAnswer } from "../cli";
import type { RunGlab } from "./glab";
import { allowing, at, doing, harness, MINUTE, notes, now } from "../test-harness";

// GitLab's live lists, from what GitLab answers to what the screen shows. GitLab and glab are made up, and answer each request.

const DAY = 86_400_000;
const REPO = "gitlab.com/group/sub/app";
const key = (iid: number) => `${REPO}!${iid}`;
const who = (username: string, bot = false) => ({ username, avatarUrl: "/uploads/-/system/user/avatar/1/avatar.png", bot });
const nodes = <T>(...found: T[]) => ({ nodes: found });
const url = (iid: number, kind = "merge_requests") => `https://gitlab.com/group/sub/app/-/${kind}/${iid}`;
const tag = (login: string) => `<a href="/${login}" class="gfm gfm-project_member js-user-link" data-user="7" data-original="@${login}" data-reference-type="user">@${login}</a>`;

type Note = NonNullable<MergeRequest["notes"]>["nodes"][number] & object;
let ids = 0;
const note = (author: string, body: string, fields: Partial<Note> = {}): Note => {
  const id = `gid://gitlab/Note/${++ids}`;
  return {
    id,
    url: `${url(1)}#note_${ids}`,
    createdAt: at(-60 * MINUTE),
    system: false,
    body,
    bodyHtml: `<p>${body.replace(/@(\w+)/g, (_, login) => tag(login))}</p>`,
    author: who(author),
    discussion: { id, resolvable: false, resolved: false },
    awardEmoji: nodes(),
    ...fields,
  };
};
const thread = (id: string, resolved: boolean, ...of: Note[]): Note[] => of.map((one) => ({ ...one, discussion: { id, resolvable: true, resolved } }));

// A merge request of mine that GitLab says is approved and mergeable, unless `fields` says otherwise.
const mr = (iid: number, fields: Partial<MergeRequest> = {}): MergeRequest => ({
  id: `gid://gitlab/MergeRequest/${iid}`,
  iid: String(iid),
  title: `Change ${iid}`,
  webUrl: url(iid),
  state: "opened",
  draft: false,
  createdAt: at(-5 * DAY),
  updatedAt: at(-60 * MINUTE),
  description: "",
  descriptionHtml: "",
  author: who("me"),
  notes: nodes(),
  awardEmoji: nodes(),
  project: { fullPath: "group/sub/app", repository: { rootRef: "main" }, ciCdSettings: null },
  sourceBranch: `b${iid}`,
  targetBranch: "main",
  diffHeadSha: `sha${iid}`,
  sourceProjectId: 1,
  targetProjectId: 1,
  assignees: nodes(),
  commits: nodes({ committedDate: at(-2 * DAY) }),
  headPipeline: { status: "SUCCESS" },
  conflicts: false,
  detailedMergeStatus: "MERGEABLE",
  divergedFromTargetBranch: false,
  shouldBeRebased: false,
  rebaseInProgress: false,
  mergeError: null,
  autoMergeEnabled: false,
  availableAutoMergeStrategies: [],
  mergeTrainsCount: null,
  approved: true,
  approvedBy: nodes(),
  userPermissions: { canMerge: true },
  reviewers: nodes(),
  workItemRelations: nodes(),
  ...fields,
});
const reviewer = (login: string, reviewState: string, updatedAt: string | null = at(-60 * MINUTE), bot = false) => ({
  ...who(login, bot),
  mergeRequestInteraction: { reviewState, approvedAt: reviewState === "APPROVED" ? updatedAt : null, updatedAt },
});
const over = (iid: number, fields: Partial<EndedMergeRequest> = {}): EndedMergeRequest => ({
  id: `gid://gitlab/MergeRequest/${iid}`,
  iid: String(iid),
  title: `Change ${iid}`,
  webUrl: url(iid),
  sourceBranch: `b${iid}`,
  mergedAt: null,
  closedAt: null,
  project: { fullPath: "group/sub/app" },
  mergeUser: null,
  assignees: nodes(),
  ...fields,
});
const issueThread = (iid: number, fields: Partial<IssueThread> = {}): IssueThread => ({
  __typename: "Issue",
  id: `gid://gitlab/Issue/${iid}`,
  iid: String(iid),
  title: `Issue ${iid}`,
  webUrl: url(iid, "issues"),
  createdAt: at(-3 * DAY),
  updatedAt: at(-60 * MINUTE),
  state: "opened",
  reference: `group/sub/app#${iid}`,
  description: "",
  descriptionHtml: "",
  author: who("bob"),
  notes: nodes(),
  ...fields,
});

// What GitLab has: lists a test changes, the fields it's too old for, who it takes the token for, and who closed each.
function gitLab(
  has: Partial<{
    mine: MergeRequest[];
    reviews: MergeRequest[];
    merged: EndedMergeRequest[];
    closed: EndedMergeRequest[];
    todos: { createdAt: string; target: unknown }[];
    issues: { iid: string }[];
  }> = {},
) {
  const site = {
    mine: [],
    reviews: [],
    merged: [],
    closed: [],
    todos: [],
    issues: [],
    me: "me" as string | null,
    origin: "https://gitlab.com",
    lacks: [] as [type: string, field: string][],
    refuses: "",
    closers: {} as Record<number, unknown>,
    broken: null as CliAnswer | null,
    partial: null as { asked: string; message: string; path: unknown[] } | null,
    leftOut: false,
    requests: [] as string[],
    written: [] as string[],
    ...has,
  };
  const run: RunGlab = async (args, { input }) => {
    const host = args[args.indexOf("--hostname") + 1];
    const answer = (body: unknown, code = 0) => ({ code, stdout: JSON.stringify(body), stderr: "" });
    if (args[0] === "config") return { code: 0, stdout: "gitlab.com\n", stderr: "" };
    if (args[0] === "auth") return answer({ hosts: [{ host: "gitlab.com", state: "success", user: "me" }] });
    if (host !== "gitlab.com") throw new Error(`Asked of ${host}`);
    if (site.broken) return site.broken;
    if (args.some((arg) => /^(-X|--method|-f|-F|--field|--raw-field)/.test(arg))) site.written.push(args.join(" "));
    site.requests.push(args.join(" "));
    const lookup = /merge_requests\/(\d+)$/.exec(args.at(-1)!);
    if (lookup) return Number(lookup[1]) in site.closers ? answer({ closed_by: site.closers[Number(lookup[1])] }) : answer({ message: "500" }, 1);
    const { query, variables } = JSON.parse(input!) as { query: string; variables: Record<string, string[]> };
    if (!/^query\b/.test(query)) site.written.push(query);
    if (site.refuses && query.includes("reviewStates")) return answer({ errors: [{ message: site.refuses }] }, 1);
    const states = /reviewStates: \[(.*?)\]/.exec(query)?.[1].split(", ");
    const owing = ({ reviewers }: MergeRequest) => !states || listed(reviewers).some((of) => of.username.toLowerCase() === "me" && states.includes(of.mergeRequestInteraction?.reviewState ?? ""));
    const lacking = site.lacks.filter(([, field]) => query.includes(field));
    if (lacking.length) return answer({ errors: lacking.map(([type, field]) => ({ message: `Field '${field}' doesn't exist on type '${type}'` })) }, 1);
    const reactions = Number(/awardEmoji\(first: (\d+)/.exec(query)?.[1]);
    const currentUser = site.me && { username: site.me, webUrl: `${site.origin}/${site.me}` };
    const list = query.includes("mrs:")
      ? { mrs: nodes() }
      : query.includes("mergeRequests(approvedBy")
        ? nodes()
        : query.includes("issues(")
          ? nodes(...(variables.logins[0] === site.me ? site.issues : []))
          : query.includes("todos(")
            ? { todos: nodes(...site.todos) }
            : query.includes("state: merged")
              ? { merged: nodes(...site.merged), closed: nodes(...site.closed) }
              : query.includes("reviewRequestedMergeRequests")
                ? { reviews: nodes(...site.reviews.filter(owing).slice(0, Number(/first: (\d+)/.exec(query)![1]))) }
                : { mine: site.leftOut ? null : nodes(...site.mine) };
    const { asked = null, ...error } = site.partial ?? {};
    const read = JSON.parse(JSON.stringify(list), (key, value) => (key === "awardEmoji" && value ? { nodes: value.nodes.slice(0, reactions) } : value));
    return answer({ data: { currentUser, list: currentUser && read }, ...(asked !== null && query.includes(asked) ? { errors: [error] } : {}) });
  };
  return Object.assign(site, { run });
}

// The service on it, allowing actions GitLab's source will have, so what it would offer shows; or only its own.
async function shown(site: ReturnType<typeof gitLab>, config: Record<string, unknown> = {}) {
  const adapter = gitLabHost(site.run);
  const h = harness({ refreshMinutes: 600, ...config }, undefined, { adapters: [allowing(adapter)] });
  await h.start();
  const refresh = () => (h.jump(MINUTE), h.service.get("live"));
  return { ...h, refresh, view: await now(h.service) };
}
const card = (view: AttentionView, iid: number, sigil = "!") => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === `${REPO}${sigil}${iid}`);
const offered = (view: AttentionView, iid: number) => card(view, iid)?.actions ?? [];
const chips = (view: AttentionView, iid: number) => card(view, iid)?.chips.map(({ text }) => text) ?? [];
const ours = (view: AttentionView) => doing(view).filter((of) => of.startsWith("gitlab.com"));

describe("GitLab's words", () => {
  it("ATT-03, ATT-04: an issue's card names its merge request, and a stack's says which is below", async () => {
    const workItem = { iid: "5", title: "Issue 5", webUrl: url(5, "issues"), state: "OPEN", project: { fullPath: "group/sub/app" } };
    const { view } = await shown(gitLab({ mine: [mr(1, { workItemRelations: nodes({ workItem }) }), mr(2, { targetBranch: "b1", divergedFromTargetBranch: true })] }));
    const issue = card(view, 5, "#")!;
    expect(issue.chips.map(({ text }) => text).join()).toMatch(/MR ![12]/);
    expect(issue.children.flatMap((row) => row.chips.map(({ text }) => text)).join()).toContain("behind !1");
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
    const { view } = await shown(gitLab({ mine: [mr(1, { detailedMergeStatus }), mr(2, { detailedMergeStatus, approved: false })] }));
    for (const iid of [1, 2]) {
      expect(card(view, iid)).toBeDefined();
      expect(offered(view, iid)).not.toContain("merge");
    }
    if (detailedMergeStatus !== "REQUESTED_CHANGES") expect(chips(view, 1)).toContain("blocked by repo rules");
  });

  it.each(["UNCHECKED", "CHECKING", "PREPARING", "APPROVALS_SYNCING"])("PRS-04: %s is still being worked out: no Merge yet, and the list is fetched again soon", async (detailedMergeStatus) => {
    const site = gitLab({ mine: [mr(1, { detailedMergeStatus })] });
    const h = await shown(site);
    expect(offered(h.view, 1)).toEqual([]);
    expect(chips(h.view, 1)).toContain("checking if it can merge");
    site.mine = [mr(1)];
    await h.advance(6 * MINUTE);
    expect(offered(await now(h.service), 1)).toContain("merge");
  });

  it("PRS-04, UPS-07: MERGEABLE merges, behind too, and the card still says behind", async () => {
    const { view } = await shown(gitLab({ mine: [mr(1), mr(2, { divergedFromTargetBranch: true })] }));
    expect([offered(view, 1), offered(view, 2)]).toEqual([["merge"], ["merge"]]);
    expect([chips(view, 1).includes("behind main"), chips(view, 2).includes("behind main")]).toEqual([false, true]);
  });

  it.each<[string, Partial<MergeRequest>]>([
    ["says so", { detailedMergeStatus: "NEED_REBASE", divergedFromTargetBranch: true, shouldBeRebased: true }],
    ["says CI runs first", { detailedMergeStatus: "CI_STILL_RUNNING", divergedFromTargetBranch: true, shouldBeRebased: true, headPipeline: { status: "RUNNING" } }],
  ])("UPS-07: where it needs a rebase and GitLab %s, it's updated first", async (_how, fields) => {
    expect(offered((await shown(gitLab({ mine: [mr(1, fields)] }))).view, 1)).toEqual(["update"]);
  });

  it.each<[string, Partial<MergeRequest>]>([
    ["I may not merge it", { userPermissions: { canMerge: false } }],
    ["a merge train is on", { mergeTrainsCount: 0 }],
    ["a merge train is on, as its project says", { mergeTrainsCount: undefined, project: { fullPath: "group/sub/app", repository: null, ciCdSettings: { mergeTrainsEnabled: true } } }],
    ["it's being rebased", { rebaseInProgress: true }],
    ["GitLab doesn't say how far it is", { detailedMergeStatus: null }],
    ["GitLab doesn't say whether it's behind", { divergedFromTargetBranch: null }],
  ])("PRS-04: mergeable, but %s: no Merge", async (_why, fields) => {
    const { view } = await shown(gitLab({ mine: [mr(1, fields), mr(2, { ...fields, approved: false })] }));
    for (const iid of [1, 2]) {
      expect(card(view, iid)).toBeDefined();
      expect(offered(view, iid)).not.toContain("merge");
    }
  });

  it("PRS-05, UPS-01: conflicts are flagged, a draft is a draft, and what's stacked is one card", async () => {
    const { view } = await shown(
      gitLab({
        mine: [
          mr(1, { detailedMergeStatus: "CONFLICT", conflicts: true }),
          mr(2, { draft: true, detailedMergeStatus: "DRAFT_STATUS" }),
          mr(3),
          mr(4, { targetBranch: "b3" }),
          mr(5, { sourceProjectId: 9 }),
          mr(6, { targetBranch: "b5" }),
        ],
      }),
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
    const { view } = await shown(gitLab({ mine: [mr(1, { headPipeline: status === null ? null : { status } })] }));
    expect(chips(view, 1)).toContain(said);
    expect(offered(view, 1).includes("merge")).toBe(said === "CI passed");
  });

  it.each(["SKIPPED", "MANUAL", null])("PRS-14, PRS-04: where nothing ran (%s) it merges, and no CI is said to have passed", async (status) => {
    const { view } = await shown(gitLab({ mine: [mr(1, { headPipeline: status === null ? null : { status } })] }));
    expect(chips(view, 1)).toEqual(["approved"]);
    expect(offered(view, 1)).toEqual(["merge"]);
  });

  // A pipeline waiting for a job to be started by hand, with GitLab's verdict.
  const manual = (iid: number, detailedMergeStatus: string, fields: Partial<MergeRequest> = {}) =>
    mr(iid, { headPipeline: { status: "MANUAL", path: `/group/sub/app/-/pipelines/${iid}` }, detailedMergeStatus, ...fields });

  it.each([
    ["CI_MUST_PASS", true],
    ["CI_MUST_PASS", false],
    ["CI_STILL_RUNNING", true],
    ["CI_STILL_RUNNING", false],
  ])(
    "PRS-01, PRS-09, WAI-01: a manual job that blocks the merge (%s, approved: %s) is mine to start, on its pipeline's page, with nothing to fix or rerun, until it's started",
    async (verdict, approved) => {
      const fields = { approved, reviewers: nodes(reviewer("bob", approved ? "APPROVED" : "UNREVIEWED")), commits: nodes({ committedDate: at(-30 * DAY) }) };
      const site = gitLab({ mine: [manual(1, verdict, fields), mr(2), manual(3, verdict, { targetBranch: "b2" })] });
      site.origin = "https://gitlab.com:8443";
      const h = await shown(site);
      const found = card(h.view, 1)!;
      expect(found.section).toBe("ci");
      expect(chips(h.view, 1).filter((chip) => /job|CI|rules/.test(chip))).toEqual(["manual job to start"]);
      expect(found.actions).toEqual(["start_job"]);
      expect(found.wait?.tooLong).toBeUndefined(); // nobody to nudge before
      expect(actionUrl("start_job", found)).toBe("https://gitlab.com:8443/group/sub/app/-/pipelines/1");
      expect(card(h.view, 2)!.children.flatMap((row) => row.chips.map(({ text }) => text))).toContain("manual job to start");
      site.mine = [mr(1, { ...fields, detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" } })];
      const view = await h.refresh();
      expect(chips(view, 1)).not.toContain("manual job to start");
      expect(offered(view, 1)).not.toContain("start_job");
    },
  );

  it.each(["MERGEABLE", "NOT_APPROVED", "DISCUSSIONS_NOT_RESOLVED"])("PRS-01: a manual job isn't said to block where GitLab says %s", async (verdict) => {
    const { view } = await shown(gitLab({ mine: [manual(1, verdict)] }));
    expect(card(view, 1)!.section).not.toBe("ci");
    expect(chips(view, 1)).not.toContain("manual job to start");
    expect(offered(view, 1)).not.toContain("start_job");
  });

  it("PRS-04: one of a kind that's new doesn't offer Merge", async () => {
    const { view } = await shown(gitLab({ mine: [mr(1, { headPipeline: { status: "SOMETHING_NEW" } })] }));
    expect(card(view, 1)).toBeDefined();
    expect(offered(view, 1)).not.toContain("merge");
  });
});

describe("reviews", () => {
  it("REV-01: someone's merge request is mine to review until I've reviewed it, though I stay a reviewer", async () => {
    const theirs = (iid: number, ...of: ReturnType<typeof reviewer>[]) => mr(iid, { author: who("bob"), reviewers: nodes(...of) });
    const reviews = [
      theirs(1, reviewer("Me", "UNREVIEWED")),
      theirs(2, reviewer("me", "REVIEW_STARTED")),
      ...["REVIEWED", "APPROVED", "REQUESTED_CHANGES", "UNAPPROVED"].map((state, n) => theirs(3 + n, reviewer("me", state), reviewer("carol", "UNREVIEWED"))),
    ];
    const { view } = await shown(gitLab({ reviews }));
    expect(ours(view).sort()).toEqual([key(1), key(2)]);
    expect(card(view, 1)).toMatchObject({ section: "review", person: { login: "bob", avatarUrl: "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png" } });
  });

  it("REV-01: those I've reviewed leave room for the ones I haven't", async () => {
    const theirs = (iid: number, state: string) => mr(iid, { author: who("bob"), reviewers: nodes(reviewer("me", state)) });
    const { view } = await shown(gitLab({ reviews: [...Array.from({ length: 40 }, (_, n) => theirs(n + 1, "APPROVED")), theirs(50, "UNREVIEWED")] }));
    expect(ours(view)).toEqual([key(50)]);
  });

  it.each([
    "Field 'reviewRequestedMergeRequests' doesn't accept argument 'reviewStates'",
    "Argument 'reviewStates' on Field 'reviewRequestedMergeRequests' has an invalid value ([UNREVIEWED, REVIEW_STARTED]). Expected type '[MergeRequestReviewState!]'.",
  ])("REV-01, HIS-01: a GitLab that can't tell them apart still lists them, and History: %s", async (refuses) => {
    const site = gitLab({ reviews: ["APPROVED", "UNREVIEWED"].map((state, n) => mr(n + 1, { author: who("bob"), reviewers: nodes(reviewer("me", state)) })) });
    const { view } = await shown(Object.assign(site, { refuses }));
    expect([ours(view), view.feeds.live.error, view.feeds.history.error]).toEqual([[key(2)], null, null]);
  });

  it("WAI-01, PRS-12: mine waits on reviewers who owe a review, not on those who've given one", async () => {
    const pending = { approved: false, detailedMergeStatus: "NOT_APPROVED" };
    const { view } = await shown(
      gitLab({ mine: [mr(1, { ...pending, reviewers: nodes(reviewer("bob", "UNREVIEWED"), reviewer("carol", "REVIEWED")) }), mr(2, { ...pending, reviewers: nodes(reviewer("carol", "REVIEWED")) })] }),
    );
    expect(view.waiting.find(({ items }) => items.some((item) => item.key === key(1)))!.who).toMatchObject({ login: "bob", host: "gitlab.com" });
    expect(card(view, 2)!.section).toBe("needs_reviewer");
  });

  it("PRS-02: changes asked for are mine until a commit after them, or for good while GitLab doesn't say when they were", async () => {
    const asked = (iid: number, when: string | null, committedDate: string) =>
      mr(iid, { approved: false, detailedMergeStatus: "REQUESTED_CHANGES", commits: nodes({ committedDate }), reviewers: nodes(reviewer("bob", "REQUESTED_CHANGES", when)) });
    const { view } = await shown(gitLab({ mine: [asked(1, at(-DAY), at(-2 * DAY)), asked(2, at(-2 * DAY), at(-DAY)), asked(3, null, at(-2 * DAY))] }));
    expect([1, 2, 3].map((iid) => card(view, iid)!.section)).toEqual(["changes", "wait_reviewer", "changes"]);
  });

  it("PRS-03, PRS-12: approved is GitLab's word; one it doesn't say so of, with nobody asked, needs a reviewer", async () => {
    const { view } = await shown(gitLab({ mine: [mr(1, { approved: false }), mr(2, { approved: true })] }));
    expect([1, 2].map((iid) => chips(view, iid).includes("approved"))).toEqual([false, true]);
    expect([1, 2].map((iid) => card(view, iid)?.section)).toEqual(["needs_reviewer", "ready"]);
  });

  it("PRS-02: unresolved threads others spoke last in are mine; resolved ones, my own replies and GitLab's own notes aren't", async () => {
    const said = (iid: number, ...of: Note[]) => mr(iid, { notes: nodes(...of) });
    const { view } = await shown(
      gitLab({
        mine: [
          said(1, ...thread("a", false, note("bob", "Rename it")), ...thread("b", false, note("bob", "And this"), note("me", "Done")), ...thread("c", true, note("bob", "Old"))),
          said(2, ...thread("d", false, note("bob", "Why"), note("me", "Because"))),
          said(3, note("bob", "requested review", { system: true }), ...thread("e", false, note("bob", "changed this line", { system: true }))),
        ],
      }),
    );
    expect(chips(view, 1)).toContain("1 unresolved");
    expect([1, 2, 3].map((iid) => card(view, iid)!.section)).toEqual(["changes", "ready", "ready"]);
  });

  it("ATT-16: a comment on mine after my own is mine to answer, until I reacted to it, however many did before me", async () => {
    const { view } = await shown(
      gitLab({
        mine: [1, 2].map((iid) =>
          mr(iid, {
            notes: nodes(
              note("me", "Ready", { createdAt: at(-120 * MINUTE) }),
              note("bob", "Looks slow", { awardEmoji: iid === 2 ? nodes(...Array.from({ length: 30 }, (_, n) => ({ user: { username: `fan${n}` } })), { user: { username: "me" } }) : nodes() }),
            ),
          }),
        ),
      }),
    );
    expect([1, 2].map((iid) => card(view, iid)!.section)).toEqual(["answered", "ready"]);
  });
});

describe("mentions", () => {
  const todo = (target: unknown, createdAt = at(-60 * MINUTE)) => ({ createdAt, target });
  const theirs = (iid: number, ...of: Note[]) => ({ __typename: "MergeRequest", ...mr(iid, { author: who("bob"), notes: nodes(...of) }) });

  it("MEN-01, MEN-03: someone waiting for me on a merge request or an issue shows, in their words, each under its own key", async () => {
    const draft = { ...theirs(12, note("bob", "Could you look, @me?")), draft: true };
    const { view } = await shown(gitLab({ todos: [todo(draft), todo(draft), todo(issueThread(12, { description: "@me knows", descriptionHtml: `<p>${tag("me")} knows</p>` }))] }));
    expect(card(view, 12)).toMatchObject({ section: "reply", kind: "pr", person: { login: "bob", snippet: "Could you look, @me?" } });
    expect(card(view, 12, "#")).toMatchObject({ section: "reply", kind: "issue", person: { login: "bob" } });
    expect(ours(view)).toHaveLength(2);
  });

  it("MEN-02: replying, reviewing or reacting since clears it, whatever its to-do says", async () => {
    const asked = (fields: Partial<Note> = {}) => note("bob", "@me please", { createdAt: at(-120 * MINUTE), ...fields });
    const { view } = await shown(
      gitLab({
        todos: [
          todo(theirs(1, asked(), note("me", "Yes"))),
          todo(theirs(2, asked({ awardEmoji: nodes({ user: { username: "ME" } }) }))),
          todo({ ...theirs(3, asked()), reviewers: nodes(reviewer("me", "APPROVED")) }),
          todo(theirs(4, asked())),
        ],
      }),
    );
    expect(ours(view)).toEqual([key(4)]);
  });

  it.each([
    ["@all", `<a class="gfm gfm-project_member" data-project="4" data-original="@all" data-reference-type="user">@all</a>`],
    ["a group", `<a class="gfm gfm-project_member" data-group="4" data-original="@me" data-reference-type="user">@me</a>`],
    ["someone else's quoted words", `<blockquote><p>${tag("me")}</p></blockquote><p>Agreed</p>`],
    ["code", "<p><code>@me</code></p>"],
    ["nobody", "<p>Fixed</p>"],
  ])("MEN-04: a to-do about %s isn't a mention of me", async (_what, bodyHtml) => {
    expect(ours((await shown(gitLab({ todos: [todo(theirs(1, note("bob", "@me", { bodyHtml })))] }))).view)).toEqual([]);
  });

  it("MEN-05, MEN-01: a bot's comment, a system note, what's closed and what's older than mentionDays aren't waiting for me; a bot's thread to resolve is", async () => {
    const { view } = await shown(
      gitLab({
        todos: [
          todo(theirs(1, note("bot", "@me hi", { author: who("bot", true) }))),
          todo(theirs(2, note("bob", "@me assigned", { system: true }))),
          todo({ ...theirs(3, note("bob", "@me")), state: "merged" }),
          todo(theirs(4, note("bob", "@me")), at(-31 * DAY)),
          todo(theirs(5, ...thread("t", false, note("bot", "@me fix this", { author: who("bot", true) })))),
        ],
      }),
    );
    expect(ours(view)).toEqual([key(5)]);
  });

  it("MEN-01: one on my own merge request shows without a to-do", async () => {
    const { view } = await shown(gitLab({ mine: [mr(1, { notes: nodes(note("bob", "@me ?")) })] }));
    expect(card(view, 1)).toMatchObject({ section: "reply", person: { login: "bob" } });
  });

  it("SAFE-01: nothing is changed on GitLab by looking, its to-dos included", async () => {
    const site = gitLab({ mine: [mr(1)], todos: [todo(theirs(2, note("bob", "@me")))], closed: [over(3, { closedAt: at(-DAY) })] });
    await shown(site);
    expect(site.written).toEqual([]);
  });
});

describe("the rest of a refresh", () => {
  it("NXT-06, ATT-03: issues assigned to me are in Next up, by their own project and number, and my merge request is under the one it closes", async () => {
    const issue = (iid: number) => ({
      id: `gid://gitlab/Issue/${iid}`,
      iid: String(iid),
      title: `Issue ${iid}`,
      webUrl: url(iid, "work_items"),
      createdAt: at(-DAY),
      reference: `group/sub/app#${iid}`,
      labels: nodes({ title: "bug" }),
    });
    const workItem = { iid: "7", title: "Issue 7", webUrl: url(7, "work_items"), state: "OPEN", project: { fullPath: "group/sub/app" } };
    const site = gitLab({ mine: [mr(1, { workItemRelations: nodes({ workItem }) })], issues: [issue(7), issue(8)] });
    const h = await shown(site);
    const assigned = (view: AttentionView) => view.assigned.map((of) => of.key).filter((of) => of.startsWith("gitlab.com"));
    expect(assigned(h.view)).toEqual([`${REPO}#8`]);
    expect(card(h.view, 7, "#")).toMatchObject({ kind: "issue", children: [{ key: key(1) }] });
    // Signed in as someone else since, theirs.
    site.me = "other";
    expect(assigned(await h.refresh())).toEqual([`${REPO}#8`]);
    expect((await now(h.service)).logins).toMatchObject({ "gitlab.com": "other" });
  });

  it("HIS-07, GH-01: who merged or closed mine is said, looked up once per close, and nobody is named while GitLab doesn't say", async () => {
    const site = gitLab({
      merged: [over(1, { mergedAt: at(-DAY), mergeUser: who("bob") }), over(2, { mergedAt: at(-DAY), mergeUser: who("me") })],
      closed: [over(3, { closedAt: at(-DAY) }), over(4, { closedAt: at(-DAY) }), over(5, { closedAt: at(-40 * DAY) }), over(6, { closedAt: at(-DAY) })],
    });
    Object.assign(site.closers, { 3: { username: "carol" }, 4: null });
    const h = await shown(site);
    const said = (view: AttentionView) =>
      notes(view)
        .flatMap(({ key: of, change }) => (of.includes("gitlab.com") || JSON.stringify(change).includes("gitlab.com") ? [`${change?.kind} ${change?.number} ${change?.actor}`] : []))
        .sort();
    expect(said(h.view)).toEqual(["closed 3 carol", "merged 1 bob"]);
    // One that can't be read is named, and can't need me.
    expect(feedLine(h.view.feeds.live)?.problems.join()).toContain(key(6));
    expect(isClear({ ...h.view, doing: [] })).toBe(true);
    site.closers[6] = { username: "dave" };
    const lookups = () => site.requests.filter((request) => /merge_requests\/\d+$/.test(request));
    h.jump(60 * MINUTE);
    expect(said(await h.refresh())).toEqual(["closed 3 carol", "closed 6 dave", "merged 1 bob"]);
    const before = lookups().length;
    await h.refresh();
    expect(lookups().length).toBeLessThanOrEqual(before);
    expect(lookups().filter((request) => request.endsWith("/3")).length).toBeLessThanOrEqual(1);
  });

  it("HIS-07, GH-01: closes nobody can be read for hold up no other, and aren't asked of at each refresh", async () => {
    const site = gitLab({ closed: Array.from({ length: 12 }, (_, n) => over(n + 1, { closedAt: at(-DAY) })) });
    site.closers[12] = { username: "carol" };
    const h = await shown(site);
    const asked = () => site.requests.splice(0).filter((request) => /merge_requests\/\d+$/.test(request)).length;
    expect(asked()).toBeLessThanOrEqual(10);
    const view = await h.refresh();
    expect(notes(view).map(({ change }) => change?.number)).toContain(12);
    expect(asked()).toBeLessThanOrEqual(6);
    for (let refresh = 0; refresh < 20; refresh++) await h.refresh();
    expect(asked()).toBeLessThanOrEqual(0);
    h.jump(DAY);
    site.closers[1] = { username: "dave" };
    expect(notes(await h.refresh()).map(({ change }) => change?.number)).toContain(1);
    expect(asked()).toBeLessThanOrEqual(10);
  });

  it("GH-01: a refresh is no more than 5 requests, however much there is", async () => {
    const many = Array.from({ length: 40 }, (_, n) => n + 1);
    const site = gitLab({
      mine: many.map((n) => mr(n)),
      reviews: many.map((n) => mr(100 + n, { author: who("bob"), reviewers: nodes(reviewer("me", "UNREVIEWED")) })),
      todos: many.map((n) => ({ createdAt: at(-60 * MINUTE), target: issueThread(n) })),
      merged: many.map((n) => over(200 + n, { mergedAt: at(-DAY), mergeUser: who("me") })),
    });
    const h = await shown(site);
    expect(site.requests.length).toBeLessThanOrEqual(9); // the first, with History's 4
    for (let refresh = 0; refresh < 2; refresh++) {
      site.requests.length = 0;
      await h.refresh();
      expect(site.requests.length).toBeLessThanOrEqual(5);
    }
  });

  it("SRC-01: a GitLab too old for some of it answers with less, not with an error", async () => {
    const site = gitLab({ mine: [mr(1, { mergeTrainsCount: undefined, workItemRelations: undefined })] });
    site.lacks = [
      ["MergeRequest", "mergeTrainsCount"],
      ["MergeRequest", "workItemRelations"],
      ["Note", "awardEmoji"],
      ["MergeRequest", "awardEmoji"],
    ];
    const { view } = await shown(site);
    expect(offered(view, 1)).toEqual(["merge"]);
    expect(view.feeds.live.error).toBeNull();
  });

  it.each<[string, (site: ReturnType<typeof gitLab>) => void, RegExp]>([
    ["signed out", (site) => void (site.me = null), /gitlab\.com: Signed out of gitlab\.com\. Run glab auth login --hostname gitlab\.com/],
    ["turned away", (site) => void (site.broken = { code: 1, stdout: '{"message":"401 Unauthorized"}', stderr: "glab: 401 Unauthorized (HTTP 401)" }), /Run glab auth login --hostname gitlab\.com/],
    ["GitLab down", (site) => void (site.broken = { code: 1, stdout: "down", stderr: "\n   ERROR  \n  Get user: connection refused. \n" }), /gitlab\.com: Get user: connection refused/],
    ["one list failing", (site) => void (site.leftOut = true), /gitlab\.com: GitLab left out/],
  ])("FRESH-01, SET-01: %s, the last lists stay, GitHub's go on, and it says why", async (_how, fail, says) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = gitLab({ mine: [mr(1)] });
    const h = await shown(site);
    fail(site);
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(says);
    expect(card(view, 1)).toBeDefined();
    expect(doing(view).length).toBeGreaterThan(1);
    said.mockRestore();
  });

  const left = (asked: string, ...path: unknown[]) => ({ asked, message: "Request timed out", path: ["list", ...path] });
  it.each<[string, (site: ReturnType<typeof gitLab>) => void]>([
    ["a merge request of mine", (site) => Object.assign(site, { mine: [null], partial: left("mine:", "mine", "nodes", 0) })],
    ["its pipeline", (site) => Object.assign(site, { mine: [mr(1, { headPipeline: null })], partial: left("mine:", "mine", "nodes", 0, "headPipeline") })],
    ["a review request", (site) => void (site.partial = left("reviews:", "reviews", "nodes", 0))],
    ["one that ended", (site) => void (site.partial = left("state: merged", "merged", "nodes", 0))],
    ["a to-do", (site) => void (site.partial = left("todos(", "todos", "nodes", 0, "target"))],
    ["an issue", (site) => void (site.partial = left("issues(", "nodes", 0))],
  ])("FRESH-01, PRS-04: where an error left out %s, the last lists stay and it says so", async (_what, fail) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const site = gitLab({ mine: [mr(1, { headPipeline: { status: "FAILED" } })] });
    const h = await shown(site);
    fail(site);
    const view = await h.refresh();
    expect(view.feeds.live.error).toMatch(/^gitlab\.com: GitLab left something out/);
    expect(chips(view, 1)).toContain("CI failing");
    said.mockRestore();
  });

  // What an error beside my merge requests took, and what the refresh then says.
  const taken = async (fields: Partial<MergeRequest>, ...path: (string | number)[]) => {
    const site = gitLab({ mine: [mr(1, fields), mr(2)] });
    site.partial = path.length ? left("mine:", "mine", "nodes", 0, ...path) : { ...left("mine:"), path: undefined as never };
    const { view } = await shown(site);
    return { view, line: feedLine(view.feeds.live), settled: isClear({ ...view, doing: [] }) };
  };

  it.each<[string, Partial<MergeRequest>, string, RegExp]>([
    ["how far it's behind", { divergedFromTargetBranch: null }, "divergedFromTargetBranch", /behind/],
    ["what I may do", { userPermissions: null }, "userPermissions", /can merge/],
  ])("FRESH-01, PRS-04, ATT-18: an error that leaves out %s costs that merge request its Merge, the line names it, and nothing is calm", async (_what, fields, field, says) => {
    const { view, line, settled } = await taken(fields, field);
    expect([view.feeds.live.error, offered(view, 1), offered(view, 2), settled]).toEqual([null, [], ["merge"], false]);
    expect(line?.text).toMatch(/partly/i);
    expect(line?.problems.join()).toMatch(says);
    expect(line?.problems.join()).toContain(key(1));
    expect(line?.problems.join()).not.toContain(key(2));
    expect(chips(view, 1)).toEqual(["approved"]);
  });

  it("FRESH-01, ATT-18: an error that leaves out what decides nothing is said, and the lists may be calm", async () => {
    const { view, line, settled } = await taken({ awardEmoji: null }, "awardEmoji");
    expect([view.feeds.live.error, offered(view, 1), settled]).toEqual([null, ["merge"], true]);
    expect(line?.text).toMatch(/partly/i);
  });

  it("FRESH-01, PRS-04: a pipeline an error that says no place may have taken isn't none", async () => {
    const { view, line, settled } = await taken({ headPipeline: null });
    expect([offered(view, 1), offered(view, 2), settled]).toEqual([[], ["merge"], false]);
    expect(line?.problems.join()).toContain(key(1));
  });

  it("PRS-04, ATT-18: where GitLab itself doesn't say whether it can merge, the line names it, and no chip does; one it's still checking is said on its card", async () => {
    const { view } = await shown(gitLab({ mine: [mr(1, { detailedMergeStatus: null }), mr(2, { detailedMergeStatus: "CHECKING" }), mr(3, { draft: true, detailedMergeStatus: null })] }));
    const problems = feedLine(view.feeds.live)?.problems.join();
    expect(problems).toContain(key(1));
    for (const iid of [2, 3]) expect(problems).not.toContain(key(iid));
    expect([chips(view, 1), offered(view, 1), chips(view, 2).length > 1, isClear({ ...view, doing: [] })]).toEqual([["approved"], [], true, false]);
  });

  describe("a required pipeline that never ran", () => {
    const none = (fields: Partial<MergeRequest> = {}) =>
      mr(1, { headPipeline: null, detailedMergeStatus: "CI_MUST_PASS", project: { fullPath: "group/sub/app", repository: { rootRef: "main" }, userPermissions: { createPipeline: true } }, ...fields });

    it("PRS-01, PRS-13: is mine to run, on the page of its pipelines, where GitLab says I may see them", async () => {
      const { view } = await shown(gitLab({ mine: [none()] }));
      const found = card(view, 1)!;
      expect([found.section, found.actions]).toEqual(["ci", ["start_job"]]);
      expect(chips(view, 1).join()).toMatch(/required pipeline hasn't run/);
      expect(chips(view, 1).join()).not.toMatch(/rules|manual/);
      expect(actionUrl("start_job", found)).toBe(`${url(1)}/pipelines`);
    });

    it.each<[string, Partial<MergeRequest>]>([
      ["GitLab doesn't say I may see them", { project: { fullPath: "group/sub/app", repository: { rootRef: "main" } } }],
      ["I may not", { project: { fullPath: "group/sub/app", repository: { rootRef: "main" }, userPermissions: { createPipeline: false } } }],
      ["it's a fork's", { sourceProjectId: 2 }],
      ["it was pushed just now", { updatedAt: at(-MINUTE) }],
    ])("PRS-13: waits where %s", async (_how, fields) => {
      const { view } = await shown(gitLab({ mine: [none(fields)] }));
      expect(view.waiting.flatMap(({ items }) => items).map((item) => item.key)).toContain(key(1));
      expect(offered(view, 1)).not.toContain("start_job");
    });
  });

  it("FRESH-01: one that's only hidden from me is left out, and the rest is shown", async () => {
    const site = gitLab();
    const mine = [null, mr(2)] as MergeRequest[];
    Object.assign(site, {
      mine,
      partial: { ...left("mine:", "mine", "nodes", 0), message: "The resource that you are attempting to access does not exist or you don't have permission to perform this action" },
    });
    const { view } = await shown(site);
    expect([ours(view), view.feeds.live.error]).toEqual([[key(2)], null]);
  });
});
