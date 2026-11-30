import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AttentionView, GithubColor, ItemDetails, Reviewer, ReviewerChoices, Target } from "../shared/attention";
import type { ArchiveResult, KeptRow } from "../shared/archive";
import { fixtureEntries } from "../shared/fixture-sessions";
import { subAgentsOf } from "../shared/linked-sessions";
import type { OthersChange } from "../shared/changes";
import type { CoverageCheck, CoverageKind, IssueField, SetupStatus } from "../shared/setup";
import { sameName } from "../shared/names";
import type { BbComment, BbPr, BbUser, BitbucketData, BitbucketHistory } from "./bitbucket-types";
import { bbPrKey } from "./bitbucket-types";
import type { JiraData, JiraIssueRaw, JiraPriority } from "./jira";
import type { Actor, Comment, Details, IssueNode, MentionNode, PickableNode, PullRequestNode, SearchResult } from "./github-types";
import type { Port } from "./port";
import { setTimer } from "./port";
import { State, type Store } from "./store";

// Made-up GitHub data for tests and for previews without GitHub (PASEO_ATTENTION_SPAN_FIXTURE=1).

export const REPO = "acme/shop";
// Issues kept apart from the code, as some orgs do; its code lives in REPO [SES-07].
export const ISSUES_REPO = "acme/issues";
// What the settings screen can add in previews [SRC-02]; anything else isn't found.
const FIXTURE_ORGS = ["acme"];
const FIXTURE_REPOS = [REPO, ISSUES_REPO, "acme/web", "me/tool"];
// The orgs Next up's org picker offers in previews [NXT-04].
const FIXTURE_MY_ORGS = ["acme", "globex"];
// The org issue fields settings offers for Next up [NXT-04].
export const FIXTURE_ISSUE_FIELDS: IssueField[] = [
  { name: "Effort", options: ["🐟 Tiny (< 4h)", "🐇 Small (0.5-2d)", "🐂 Medium (2-5d)", "🦑 Large (1-2w)"], orgs: ["acme"] },
  { name: "Priority", options: ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"], orgs: ["acme"] },
  { name: "Scope", options: ["🔙 Backend", "🖌 Frontend", "🕵 Full-stack", "📱 Mobile app"], orgs: ["acme"] },
  { name: "Team", options: ["Platform", "Payments"], orgs: ["acme"] },
];
// The org's colors for its priorities [NXT-10]; P3 is left gray, which shows untinted.
const PRIORITY_COLORS: Record<string, GithubColor> = { "🌋 P0 Urgent": "RED", "🏔 P1 High": "ORANGE", "🏕P2 Medium": "YELLOW", "🏝 P3 Low": "GRAY" };
// Two org projects with the board's built-in Status field, its options as the details request reads them [NXT-12].
const TODO_BOARD = { id: "PVT_todo", title: "TODO", closed: false };
const IDEAS_BOARD = { id: "PVT_ideas", title: "Ideas", closed: false };
const BOARD_STATUSES: Details["projectStatuses"] = {
  [TODO_BOARD.id]: [s("Backlog", "GRAY"), s("Todo", "BLUE"), s("In progress", "YELLOW"), s("Done", "GREEN")],
  [IDEAS_BOARD.id]: [s("New", "GRAY"), s("Exploring", "PINK"), s("Shaped", "PURPLE")],
};
function s(name: string, color: GithubColor) {
  return { name, color };
}
// An issue's place on a board: its Status, or none.
function onBoard(board: typeof TODO_BOARD, status?: string): Pick<PickableNode, "projectItems"> {
  const option = BOARD_STATUSES[board.id].find((o) => o.name === status);
  return { projectItems: { nodes: [{ project: board, status: option ?? null }], pageInfo: { hasNextPage: false } } };
}
const repository = { nameWithOwner: REPO, squashMergeAllowed: true, defaultBranchRef: { name: "main" } };
const avatar = (id: number) => `https://avatars.githubusercontent.com/u/${id}?v=4`;

export const me: Actor = { __typename: "User", login: "me" };
export const alice: Actor = { __typename: "User", login: "alice", avatarUrl: avatar(1) };
export const bob: Actor = { __typename: "User", login: "bob", avatarUrl: avatar(2) };
export const bot: Actor = { __typename: "Bot", login: "reviewbot" };
const frontend = { __typename: "Team", combinedSlug: "acme/frontend", avatarUrl: avatar(9919) };
// A tag as GitHub renders it in a comment [WAI-02].
const tag = (login: string) => `<a class="user-mention notranslate" data-hovercard-type="user" href="https://github.com/${login}">@${login}</a>`;

export function builders(now: Date) {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const commit = (ci: string | null, days = 1) => ({ nodes: [{ commit: { committedDate: daysAgo(days), statusCheckRollup: ci ? { state: ci } : null } }] });
  const thread = (author: Actor, days: number, isResolved = false) => ({ isResolved, comments: { nodes: [comment(author, "", days)] } });
  let comments = 0;

  function pr(number: number, overrides: Partial<PullRequestNode> = {}, ci: string | null = "SUCCESS"): PullRequestNode {
    return {
      id: `PR_${number}`,
      number,
      title: `PR ${number}`,
      url: `https://github.com/${REPO}/pull/${number}`,
      isDraft: false,
      createdAt: daysAgo(2),
      updatedAt: daysAgo(1),
      author: me,
      repository,
      baseRefName: "main",
      headRefName: `branch-${number}`,
      headRefOid: `oid${number}`,
      mergeable: "MERGEABLE",
      reviewDecision: "REVIEW_REQUIRED",
      assignees: { nodes: [] },
      closingIssuesReferences: { nodes: [] },
      commits: commit(ci),
      reviewRequests: { nodes: [] },
      latestReviews: { nodes: [] },
      reviewThreads: { nodes: [] },
      comments: { nodes: [] },
      ...overrides,
    };
  }

  function comment(author: Actor, body: string, days: number, extra: Partial<Comment> = {}): Comment {
    comments += 1;
    // GitHub renders it too; plain text is enough for made-up comments, which pass their own rendering where it matters.
    const bodyHTML = `<p>${body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`;
    return { id: `IC_${comments}`, author, body, bodyHTML, createdAt: daysAgo(days), url: `https://github.com/${REPO}/issues/1#c${comments}`, reactionGroups: [], ...extra };
  }

  function mention(number: number, comments: Comment[], overrides: Partial<MentionNode> = {}): MentionNode {
    return {
      __typename: "Issue",
      number,
      title: `Issue ${number}`,
      url: `https://github.com/${REPO}/issues/${number}`,
      createdAt: daysAgo(5),
      author: alice,
      body: "no mention here",
      repository,
      comments: { nodes: comments },
      ...overrides,
    };
  }

  // Someone else's issue unless `overrides` says otherwise.
  function issue(number: number, comments: Comment[] = [], title = `Issue ${number}`, overrides: Partial<IssueNode> = {}): IssueNode {
    return { __typename: "Issue", number, title, url: `https://github.com/${REPO}/issues/${number}`, createdAt: daysAgo(20), author: alice, repository, comments: { nodes: comments }, ...overrides };
  }

  function pickable(number: number, fields: Record<string, string>, createdDaysAgo = 10, type = "Bug", title = `Issue ${number}`, repo = REPO): PickableNode {
    return {
      number,
      title,
      url: `https://github.com/${repo}/issues/${number}`,
      createdAt: daysAgo(createdDaysAgo),
      repository: repo === REPO ? repository : { nameWithOwner: repo, defaultBranchRef: { name: "main" } },
      issueType: { name: type },
      issueFieldValues: { nodes: Object.entries(fields).map(([field, name]) => ({ name, field: { name: field } })) },
    };
  }

  function search(parts: Partial<{ [K in Exclude<keyof SearchResult, "viewer" | "referenced">]: SearchResult[K]["nodes"] }>): SearchResult {
    const nodes = <K extends keyof typeof parts>(key: K) => ({ nodes: parts[key] ?? [] });
    return {
      viewer: { login: "me", id: "U_me" },
      mine: nodes("mine") as SearchResult["mine"],
      reviews: nodes("reviews") as SearchResult["reviews"],
      mentions: nodes("mentions") as SearchResult["mentions"],
      involved: nodes("involved") as SearchResult["involved"],
      asked: nodes("asked") as SearchResult["asked"],
      opened: nodes("opened") as SearchResult["opened"],
      assigned: nodes("assigned") as SearchResult["assigned"],
      unclaimed: nodes("unclaimed") as SearchResult["unclaimed"],
      merged: nodes("merged") as SearchResult["merged"],
      reviewed: nodes("reviewed") as SearchResult["reviewed"],
      closed: nodes("closed") as SearchResult["closed"],
      ended: nodes("ended") as SearchResult["ended"],
      closedIssues: nodes("closedIssues") as SearchResult["closedIssues"],
    };
  }

  return { daysAgo, commit, thread, pr, comment, mention, issue, pickable, search };
}

// One of everything the screen can show.
export function fixture(now: Date): { data: SearchResult; details: Details } {
  const { daysAgo, commit, thread, pr, comment, mention, issue, pickable, search } = builders(now);
  const key = (n: number) => `${REPO}#${n}`;
  const closes = (number: number, title: string) => ({ nodes: [{ number, title, url: `https://github.com/${REPO}/issues/${number}`, repository }] });
  const fields = (priority: string, effort: string, scope: string) => ({ Priority: priority, Effort: effort, Scope: scope });
  const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
  const merged = (number: number, title: string, days: number, closesIssue?: number, ...names: string[]) => ({
    number,
    title,
    url: `https://github.com/${REPO}/pull/${number}`,
    mergedAt: daysAgo(days),
    // Someone else merged one of them [HIS-05].
    mergedBy: { login: number === 177 || number === 183 ? "dave" : number === 179 ? "carol" : "me" },
    repository,
    labels: labels(...names),
    closingIssuesReferences: { nodes: closesIssue ? [{ number: closesIssue, repository }] : [] },
  });
  const closed = (number: number, title: string, days: number, stateReason = "COMPLETED", type?: string, ...names: string[]) => ({
    number,
    title,
    url: `https://github.com/${REPO}/issues/${number}`,
    closedAt: daysAgo(days),
    stateReason,
    repository,
    issueType: type ? { name: type } : null,
    labels: labels(...names),
    // #188 was closed by someone else [HIS-07].
    timelineItems: { nodes: [{ actor: { login: number === 188 ? "alice" : "me" } }] },
  });

  const data = search({
    mine: [
      pr(101, { title: "Show delivery dates on the order page", reviewRequests: { nodes: [{ requestedReviewer: alice }, { requestedReviewer: bot }] } }, "FAILURE"),
      pr(102, { title: "Retry webhook deliveries with backoff", reviewThreads: { nodes: [thread(alice, 1), thread(bot, 2)] } }),
      pr(103, { title: "Fetch supplier price files nightly", reviewDecision: "APPROVED", closingIssuesReferences: closes(90, "Supplier prices are a week out of date") }),
      pr(104, { title: "Move price-file login into a service", isDraft: true, baseRefName: "branch-103", headRefName: "branch-104" }),
      // A stack GitHub links to no issue: its top PR's description closes it [ATT-03].
      pr(105, { title: "Dialog focus returns to the trigger", body: "First of three stacked PRs for #132.", reviewDecision: "APPROVED", headRefName: "a11y-1" }),
      pr(106, { title: "Keyboard navigation for calendar cards", isDraft: true, baseRefName: "a11y-1", headRefName: "a11y-2", reviewDecision: "APPROVED" }),
      pr(107, { title: "Calendar: jump between weeks with keys", body: "Closes #132", isDraft: true, baseRefName: "a11y-2", headRefName: "a11y-3" }, "FAILURE"),
      pr(108, { title: "Company-scoped database layer", mergeable: "CONFLICTING" }),
      // Asked a team, and nobody has looked for 6 days [ATT-11, PRS-12].
      pr(109, { title: "Store uploads locally in development", reviewRequests: { nodes: [{ requestedReviewer: frontend }] }, commits: commit("SUCCESS", 6) }),
      pr(110, { title: "requirements.yaml for the shop", isDraft: true, updatedAt: daysAgo(64) }),
      pr(111, { title: "Faster product search", reviewRequests: { nodes: [{ requestedReviewer: bob }] }, commits: commit("SUCCESS", 0.3) }),
      pr(112, { title: "Translate the checkout emails", reviewDecision: "CHANGES_REQUESTED", latestReviews: { nodes: [{ author: alice, state: "CHANGES_REQUESTED", submittedAt: daysAgo(2) }] }, commits: commit("SUCCESS", 1) }),
      pr(113, { title: "Upgrade the payment SDK", reviewRequests: { nodes: [{ requestedReviewer: bob }, { requestedReviewer: alice }] } }, "PENDING"),
      pr(114, { title: "Cache exchange rates daily", reviewDecision: "APPROVED", latestReviews: { nodes: [{ author: alice, state: "APPROVED", submittedAt: daysAgo(8) }] }, reviewRequests: { nodes: [{ requestedReviewer: bob }] }, commits: commit("SUCCESS", 9) }),
      pr(115, { title: "Split the settings page into tabs", isDraft: true, mergeable: "CONFLICTING" }),
      pr(116, { title: "Try a faster PDF renderer", isDraft: true }, "FAILURE"),
      pr(117, { title: "Harden the upload endpoint", reviewThreads: { nodes: [thread(bot, 1)] } }),
      pr(118, { title: "Send reminders for unpaid invoices", closingIssuesReferences: closes(95, "Customers forget unpaid invoices") }),
      pr(119, { title: "Show stock levels on product cards", isDraft: true }),
      pr(122, { title: "Round VAT per line, not per invoice", reviewDecision: "APPROVED", repository: { ...repository, autoMergeAllowed: true } }, "PENDING"),
      pr(123, { title: "Archive offers older than a year", reviewDecision: "APPROVED", autoMergeRequest: { enabledAt: daysAgo(0.1) } }, "PENDING"),
      // Nobody asked yet: green, so Merge too; and one still in CI [PRS-12].
      pr(124, { title: "Export invoices as CSV", commits: commit("SUCCESS", 0.5) }),
      pr(125, { title: "Log slow database queries" }, "PENDING"),
      // A review that only commented, and nobody asked again: GitHub says nobody owes a look, so it's mine to re-request [PRS-12].
      pr(126, { title: "Tidy the admin menu", latestReviews: { nodes: [{ author: alice, state: "COMMENTED", submittedAt: daysAgo(0.8) }] } }),
      // Approved and green, yet a repo rule blocks it, so it waits [PRS-13].
      pr(127, { title: "Sign the release artifacts", reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" }),
      // Only checks the repo doesn't require fail, or still run: ready all the same [PRS-14].
      pr(128, { title: "Lazy-load product images", reviewDecision: "APPROVED", mergeStateStatus: "UNSTABLE" }, "FAILURE"),
      pr(129, { title: "Compress API responses", reviewDecision: "APPROVED", mergeStateStatus: "UNSTABLE" }, "PENDING"),
    ],
    reviews: [
      pr(120, { title: "Add a status page", author: bob }),
      pr(121, { title: "Rework the cart totals", author: alice }),
      // Bob's stack asking for my review: one item with one Review [ATT-04].
      pr(196, { title: "Price rules: data model", author: bob, headRefName: "rules-1", commits: commit("SUCCESS", 0.4) }),
      pr(197, { title: "Price rules: admin screen", author: bob, baseRefName: "rules-1", headRefName: "rules-2", commits: commit("SUCCESS", 0.3) }),
      // Asked again after I reviewed: one with the Review session still open, one without [REV-02].
      pr(198, { title: "Show shipping estimates at checkout", author: alice, latestReviews: { nodes: [{ author: me, state: "CHANGES_REQUESTED", submittedAt: daysAgo(2), commit: { oid: "oid198old" } }] }, commits: commit("SUCCESS", 0.2) }),
      pr(199, { title: "Group order emails by customer", author: bob, latestReviews: { nodes: [{ author: me, state: "COMMENTED", submittedAt: daysAgo(3), commit: { oid: "oid199old" } }] }, commits: commit("SUCCESS", 0.5) }),
    ],
    mentions: [
      mention(95, [comment(bob, "@me should reminders go out on weekends too, or only on workdays?", 0.5)], { title: "Customers forget unpaid invoices", author: bob }),
      mention(121, [comment(alice, "@me could you look at the rounding in `totals.ts` first? That's the **risky** part.", 0.2)], { __typename: "PullRequest", title: "Rework the cart totals" }),
      mention(
        130,
        [
          comment(alice, "Can we make it easy to get in touch? @me do you see anything harmful here?", 3),
          comment(
            bob,
            "@me also, should the contact be the shared `security@` inbox or a person? I'd rather not put a personal address in a public file.\n\n- shared inbox: nobody owns it\n- a person: leaves with them\n\nSee [RFC 9116](https://www.rfc-editor.org/rfc/rfc9116).",
            2,
          ),
        ],
        { __typename: "PullRequest", title: "Publish security.txt" },
      ),
      mention(131, [], {
        __typename: "PullRequest",
        title: "Close two privilege escalations",
        reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [comment(bot, "@me this endpoint leaks the API key in its response", 1)] } }] },
      }),
    ],
    involved: [
      // Questions that tag people wait on them: several by picture, one by name [WAI-02].
      issue(
        140,
        [comment(alice, "", 9), comment(me, "@alice @bob which customers see this?", 1, { bodyHTML: `<p>${tag("alice")} ${tag("bob")} which customers see this?</p>` })],
        "Invoice totals round wrong",
      ),
      // Answered on my own issue without mentioning me [ATT-16]; and a bot after my question, which doesn't count [MEN-05].
      issue(142, [comment(me, "Does this happen on every shop, or only some?", 2), comment(alice, "Only the Danish one, as far as I can tell. It started after the **VAT change** on Monday.", 0.4)], "Order confirmation shows the wrong VAT", { author: me }),
      issue(
        143,
        [comment(me, "@bob can we drop the old endpoint yet?", 1, { bodyHTML: `<p>${tag("bob")} can we drop the old endpoint yet?</p>` }), comment(bot, "This issue has been labelled `needs-triage`.", 0.5)],
        "Retire the v1 orders endpoint",
      ),
      // A comment on my PR's conversation [ATT-16].
      issue(111, [comment(bob, "Big change. Could you split the index migration into its own PR?", 0.2)], "Faster product search", { __typename: "PullRequest", author: me, createdAt: daysAgo(2) }),
      // A statement that tags someone waits on them, unless only questions wait [WAI-01].
      issue(145, [comment(me, "@bob deployed the fix to staging.", 0.5, { bodyHTML: `<p>${tag("bob")} deployed the fix to staging.</p>` })], "Checkout hangs on slow networks"),
      // Someone else's old thread where people kept going after me: not mine to follow [ATT-16].
      issue(144, [comment(me, "Same here on 2.3", 400), comment(bob, "+1", 300)], "Crash on startup"),
    ],
    // My own issue, asked about long ago and never answered [ATT-11].
    asked: [issue(141, [comment(me, "Is this still needed?", 40)], "Rotate the analytics token", { author: me, createdAt: daysAgo(90) })],
    // Each on a project board, where projects can be read [NXT-12].
    assigned: [
      { ...pickable(150, fields("🏔 P1 High", "🐇 Small (0.5-2d)", "🔙 Backend"), 20, "Bug", "Orders export times out for big shops"), ...onBoard(TODO_BOARD, "In progress") },
      { ...pickable(151, fields("🏕P2 Medium", "🐟 Tiny (< 4h)", "🔙 Backend"), 5, "Bug", "Price list import skips quoted rows", ISSUES_REPO), ...onBoard(TODO_BOARD, "Todo") },
      // Its PRs, #194 and #195, merged into a feature branch, so GitHub left it open: Wrap up asks to close it [ATT-24].
      { ...pickable(152, fields("🏕P2 Medium", "🐇 Small (0.5-2d)", "🖌 Frontend"), 12, "Feature", "Customer statements as PDF"), ...onBoard(TODO_BOARD, "In progress") },
    ],
    // Found by the preview config's Next up sources [NXT-09].
    unclaimed: [
      { ...pickable(160, fields("🌋 P0 Urgent", "🐂 Medium (2-5d)", "🕵 Full-stack"), 40, "Feature", "Follow-up emails for unanswered offers"), ...onBoard(TODO_BOARD, "Todo"), sources: ["org:acme"] },
      // Nobody's assigned, but alice has a PR open for it [NXT-10].
      {
        ...pickable(161, fields("🏝 P3 Low", "🐟 Tiny (< 4h)", "🔙 Backend"), 15, "Bug", "Deleted employee still shows in the calendar"),
        ...onBoard(TODO_BOARD, "Backlog"),
        closedByPullRequestsReferences: { nodes: [{ number: 190, url: `https://github.com/${REPO}/pull/190`, state: "OPEN", author: { login: "alice" } }] },
        sources: ["org:acme"],
      },
      { ...pickable(162, fields("🏝 P3 Low", "🐇 Small (0.5-2d)", "🔙 Backend"), 30, "Debt", "Merge the two import commands"), ...onBoard(TODO_BOARD, "Backlog"), sources: ["org:acme"] },
      // In another repository, so Unclaimed has some to group [NXT-14].
      { ...pickable(163, fields("🏝 P3 Low", "🐇 Small (0.5-2d)", "🖌 Frontend"), 8, "Bug", "Moving a task in the calendar loses its colour", "acme/web"), issueType: null, labels: labels("bug"), ...onBoard(TODO_BOARD, "Todo"), sources: ["org:acme"] },
      { ...pickable(164, fields("🏝 P3 Low", "🦑 Large (1-2w)", "📱 Mobile app"), 60, "Epic", "Offline mode for time tracking"), ...onBoard(IDEAS_BOARD, "Exploring"), sources: ["org:acme"] },
      // On a board without a status yet.
      { ...pickable(166, { Effort: "🐂 Medium (2-5d)", Scope: "🖌 Frontend" }, 150, "Spike", "Dark mode for the planner", "acme/web"), ...onBoard(IDEAS_BOARD), sources: ["org:acme"] },
      // On no board.
      { ...pickable(165, {}, 3, "Task", "Devcontainers for pull requests", "me/tool"), projectItems: { nodes: [] }, sources: ["mine"] },
    ],
    merged: [
      merged(183, "Retry failed webhooks", 2 / 24, undefined, "feature"),
      merged(172, "Fix VAT on credit notes", 3, undefined, "bug"),
      merged(177, "chore: bump the build image", 4),
      merged(170, "Nightly backup check", 1, 171),
      // Handed over to carol before she merged it, so it isn't listed as mine [HIS-06].
      merged(179, "Move invoices to the new queue", 1),
      merged(173, "Speed up the order list", 9, 174),
      merged(175, "Remove the old importer", 16),
      { ...merged(194, "Statement layout", 1), body: "Fixes #152, first of two" },
      { ...merged(195, "Statement PDF download", 3 / 24), body: "Closes #152" },
    ],
    reviewed: [
      { number: 190, title: "Add the VAT export", url: `https://github.com/${REPO}/pull/190`, mergedAt: daysAgo(1), mergedBy: { login: "alice" }, repository, author: alice, labels: labels("feature") },
      { number: 191, title: "Speed up the search index", url: `https://github.com/${REPO}/pull/191`, mergedAt: daysAgo(3), mergedBy: { login: "bob" }, repository, author: bob },
      { number: 182, title: "Sentry release tracking", url: `https://github.com/${REPO}/pull/182`, mergedAt: daysAgo(11), mergedBy: { login: "alice" }, repository, author: alice },
    ],
    closed: [
      closed(188, "Export fails on empty months", 6 / 24, "COMPLETED", "Bug"),
      closed(171, "Backups are never verified", 1, "COMPLETED", "Feature"),
      closed(174, "Order list takes 8 seconds", 9, "COMPLETED", undefined, "type: bug"),
      closed(176, "Dark mode for the admin", 10, "NOT_PLANNED", undefined, "enhancement"),
    ],
    // The live close search sees the same issue, so its close is a note too [HIS-07].
    closedIssues: [
      { id: "I_188", number: 188, title: "Export fails on empty months", url: `https://github.com/${REPO}/issues/188`, closedAt: daysAgo(6 / 24), stateReason: "COMPLETED", repository, timelineItems: { nodes: [{ actor: { login: "alice" } }] } },
    ],
  });
  // The open issue #194 and #195 refer to, looked up after History's search [ATT-24].
  const statements = { number: 152, title: "Customer statements as PDF", url: `https://github.com/${REPO}/issues/152`, state: "OPEN", repository, closedByPullRequestsReferences: { nodes: [] } };
  return {
    data: { ...data, referenced: { [key(152)]: statements } },
    details: {
      behind: { [key(103)]: 1, [key(106)]: 12, [key(108)]: 139, [key(110)]: 2307, [key(114)]: 3, [key(115)]: 40 },
      fieldOptions: { acme: { Priority: ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"] } },
      fieldColors: { acme: { Priority: PRIORITY_COLORS } },
      projectStatuses: BOARD_STATUSES,
      issues: { [key(132)]: { number: 132, title: "The calendar can't be used with a keyboard", url: `https://github.com/${REPO}/issues/132`, repository } },
      checks: { [key(128)]: { required: 2, failing: 0, pending: 0 }, [key(129)]: { required: 1, failing: 0, pending: 0 } },
      mergeState: {},
    },
  };
}

// The fixture, or nothing in it on a quiet day.
function fixtureNow(now: Date, quiet: boolean): ReturnType<typeof fixture> {
  const { data, details } = fixture(now);
  if (!quiet) return { data, details };
  const empty = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, key === "viewer" ? value : key === "referenced" ? {} : { nodes: [] }]));
  return { data: empty as unknown as SearchResult, details };
}

// What others did to my work, one of each kind, as the ledger keeps them [HIS-07, HIS-06]. #179 was handed over, then merged
// by its new owner, so History doesn't count it as mine.
export function fixtureChanges(now: Date): OthersChange[] {
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const event = (kind: OthersChange["kind"], subject: "pr" | "issue", number: number, title: string, hours: number, actor?: string, to?: string): OthersChange => ({
    id: `${kind}:F_${number}:${hoursAgo(hours)}`,
    kind,
    subjectId: `F_${number}`,
    subject,
    key: `${REPO}#${number}`,
    repo: REPO,
    number,
    title,
    url: `https://github.com/${REPO}/${subject === "pr" ? "pull" : "issues"}/${number}`,
    ...(actor ? { actor } : {}),
    ...(to ? { to } : {}),
    at: hoursAgo(hours),
  });
  return [
    { ...event("reopened", "pr", 181, "Paginate the order export", 1, "bob") },
    event("merged", "pr", 183, "Retry failed webhooks", 2, "dave"),
    event("took_over", "pr", 186, "Split the invoice PDF job", 5, "phil", "phil"),
    { ...event("issue_closed", "issue", 188, "Export fails on empty months", 6, "alice"), reason: "completed" as const },
    event("closed", "pr", 169, "Cache exchange rates", 26, "alice"),
    // Closed as not planned, so History shows both closed-issue marks side by side [HIS-07].
    { ...event("issue_closed", "issue", 187, "Import contacts from the old CRM", 30, "bob"), reason: "not_planned" as const },
    event("handed", "pr", 179, "Move invoices to the new queue", 96, "dave", "carol"),
    event("unassigned", "issue", 160, "Refunds skip the ledger", 192, "bob"),
    event("closed", "pr", 170, "Drop the legacy CSV import", 216, "bob"),
  ];
}

// The notes History already shows as cleared in the preview: their week's Changed by others has them [HIS-07].
export function fixtureGotIt(now: Date): string[] {
  return fixtureChanges(now)
    .filter((change) => (change.number === 179 || change.number === 170) && change.kind !== "merged")
    .map((change) => change.id);
}

export const FIXTURE_CONTEXT = "Context from GitHub would go here (fixture mode).";

// What the reviewer picker offers in previews: GitHub's suggestion, who reviewed my other PRs, and a team [PRS-12].
export function fixtureReviewerChoices(recent: Reviewer[]): ReviewerChoices {
  return {
    suggested: [{ login: "carol", avatarUrl: avatar(3), team: false }],
    recent,
    teams: [{ login: "acme/frontend", team: true }, { login: "acme/payments", team: true }],
  };
}

// What a sheet shows, made up: a size, the linked issue, and failing checks for Rerun.
export function fixtureDetails(subject: { kind: "pr" | "issue"; repo: string; number: number }, target: Target | undefined, checks: boolean): ItemDetails {
  const pr = target?.kind === "pr" ? target : undefined;
  return {
    size: pr ? { additions: 84 + (pr.number % 7) * 13, deletions: 12 + (pr.number % 5), files: 2 + (pr.number % 4) } : undefined,
    linked: subject.number === 120 ? [{ number: 200, title: "Customers can't tell when the shop is down", url: `https://github.com/${REPO}/issues/200`, state: "OPEN" }] : [],
    // A matrix's jobs, a check from outside Actions, and a run rerun once already: "5 failed · lint, e2e ×3, Vercel · ↻ rerun once" [PRS-09].
    failing:
      checks && pr
        ? [
            {
              pr: pr.number,
              checks: [
                { name: "lint", rerunnable: true },
                { name: "e2e (chromium)", rerunnable: true },
                { name: "e2e (firefox)", rerunnable: true },
                { name: "e2e (webkit)", rerunnable: true },
                { name: "Vercel", rerunnable: false },
              ],
              runs: [{ id: 9001, attempt: 2 }],
            },
          ]
        : [],
  };
}

// The fixture as GitHub has it once every check on my PRs has reported, none still running [FRESH-01].
export function checksDone({ data, details }: ReturnType<typeof fixture>): ReturnType<typeof fixture> {
  const done = (pr: SearchResult["mine"]["nodes"][number]) =>
    pr && "commits" in pr ? { ...pr, commits: { nodes: pr.commits.nodes.map(({ commit }) => ({ commit: { ...commit, statusCheckRollup: { state: "SUCCESS" } } })) } } : pr;
  return { data: { ...data, mine: { nodes: data.mine.nodes.map(done) } }, details };
}

// What the service sees in previews: this made-up GitHub, no Paseo projects or sessions to archive, and state kept in
// memory. config.json is still the file in `dir`, as the shooter edits it.
export function fixturePort(store: Store, dir: string): Port {
  // A quiet day: GitHub has nothing for me, so the preview can show the empty tabs' scenes [ATT-18, HIS-08, WAI-04, NXT-13].
  // On while this file exists in the plugin's folder; the shooter creates it last.
  const quiet = () => existsSync(join(dir, "fixture-quiet"));
  return {
    github: {
      login: async () => "me",
      // Previews can always read projects [NXT-12].
      probeProjects: async () => ({ data: { viewer: { projectsV2: { nodes: [] } } }, errors: [], failures: [] }),
      live: async (_config, now) => (dismissedKept.clear(), fixtureNow(now, quiet())),
      // Previews start each layout with a refresh, which brings the notes back: Got it would otherwise outlive a layout.
      changes: async (ledger, _data, now) => ({ ...ledger, events: quiet() ? [] : fixtureChanges(now), gotIt: fixtureGotIt(now) }),
      history: async (_config, now) => fixtureNow(now, quiet()).data,
      issueFields: async () => FIXTURE_ISSUE_FIELDS,
      // Asked issues are as History found them [ATT-24].
      issues: async () => (quiet() ? {} : (fixture(new Date()).data.referenced ?? {})),
    },
    // Previews have no Paseo agents, but archiving still acknowledges, so their screenshots can show the cleanup; their
    // sessions are the made-up ones the client shows (shared/fixture-sessions.ts).
    bitbucket: {
      // While `fixture-bitbucket-new` exists, Dana has just commented on #412, so the preview can show the new-activity dot [ATT-25].
      live: async (_config, now) => fixtureBitbucket(now, quiet(), existsSync(join(dir, "fixture-bitbucket-new"))),
      history: async (_config, _since, now) => fixtureBitbucketHistory(now, quiet()),
      status: async () => ({ found: true, user: "Me", workspace: "acme", error: null }),
      checkRepo: async (_config, repo) => (FIXTURE_BITBUCKET_REPOS.find((candidate) => sameName(candidate, repo)) ? { name: repo, error: null } : { name: null, error: `${repo} wasn't found on Bitbucket` }),
    },
    jira: {
      live: async (_config, now) => (quiet() ? { assigned: [], unclaimed: [], priorities: FIXTURE_JIRA_PRIORITIES } : fixtureJira(now)),
      status: async () => ({ found: true, site: "acme.atlassian.net", error: null }),
      checkProject: async (name) => (FIXTURE_JIRA_PROJECTS.includes(name.trim().toUpperCase()) ? { name: name.trim().toUpperCase(), error: null } : { name: null, error: `${name} wasn't found on Jira` }),
    },
    paseo: {
      projectRepos: async () => [],
      projectKeys: async () => [],
      archive: async (_paseo, agentIds, _confirm, _terminals, worktrees) => fixtureArchive(agentIds, worktrees),
      sessions: async () => fixtureEntries(Date.now()),
    },
    store: { ...store, loadState: async () => State.parse({}), saveState: async () => {} },
    // Each live fetch makes the made-up GitHub anew, bringing back what a scenario dismissed, so only the schedule and ⟳
    // fetch it [FRESH-01, FRESH-02].
    backgroundRefreshes: false,
    now: Date.now,
    setTimer,
  };
}

// Archiving the made-up sessions (shared/fixture-sessions.ts) says what Paseo would have archived: each with its sub-agents
// and worktree, and a kept worktree tried again, whose row goes with it [ATT-22, FRESH-04].
function fixtureArchive(agentIds: string[], worktrees: string[]): ArchiveResult {
  const { agents } = fixtureEntries(Date.now());
  const archivedAgents = [...agentIds, ...subAgentsOf(agents, agentIds).map((agent) => agent.id)];
  const own = agents.filter((agent) => agentIds.includes(agent.id) && agent.workspaceId).map((agent) => agent.workspaceId!);
  for (const id of worktrees) fixtureDismissKept(id);
  return { ok: true, kept: [], archivedAgents, archivedWorkspaces: [...new Set([...own, ...worktrees])] };
}

// Wrap up rows whose worktree stayed, one for each reason [ATT-22].
const keptRow = (number: number, title: string, fields: Pick<KeptRow, "name" | "reason" | "detail" | "agentId">): KeptRow => ({
  workspaceId: `WS_kept_${number}`,
  ...fields,
  itemKey: `${REPO}#${number}`,
  title,
  repo: REPO,
  number,
  kind: "pr",
  at: new Date().toISOString(),
});
export const FIXTURE_KEPT: KeptRow[] = [
  keptRow(176, "Round prices per currency", { name: "Round prices per currency", reason: "session", detail: "Fix flaky price test", agentId: "agent-101" }),
  keptRow(178, "Cache the tax tables", { name: "cache-tax-tables", reason: "terminal", detail: "dev server" }),
  keptRow(179, "Drop the legacy exporter", { name: "Drop the legacy exporter", reason: "refused", detail: "worktree is locked" }),
];

// Made-up kept rows dismissed in this layout; each layout's first refresh brings them back, like the notes.
const dismissedKept = new Set<string>();
export const fixtureDismissKept = (workspaceId: string) => void dismissedKept.add(workspaceId);

// A view that tells the app to show the made-up sessions, as the preview daemon has no agents (shared/fixture-sessions.ts),
// and kept worktrees for it to show [ATT-22]. While `fixture-no-started` exists in `dir`, the sessions started on issues
// are as good as archived, so Doing can clear [SES-11].
export const fixtureView =
  (dir: string) =>
  (view: AttentionView): AttentionView => ({
    ...view,
    fixture: true,
    fixtureNoStarted: existsSync(join(dir, "fixture-no-started")),
    kept: [...(view.kept ?? []), ...FIXTURE_KEPT.filter((row) => !dismissedKept.has(row.workspaceId))],
  });

// The sheet's, picker's, session's and setup's asks, answered from made-up data; gh counts as signed in.
export const fixtureAnswers = {
  ghStatus: async (): Promise<SetupStatus["gh"]> => ({ found: true, login: "me", error: null }),
  myOrgs: async () => FIXTURE_MY_ORGS,
  coverageOnGitHub: async (kind: CoverageKind, name: string): Promise<CoverageCheck> => {
    const known = (kind === "org" ? FIXTURE_ORGS : FIXTURE_REPOS).find((candidate) => sameName(candidate, name));
    return known ? { name: known, error: null } : { name: null, error: `${name} wasn't found on GitHub` };
  },
  reviewerChoices: async (_target: Target, recent: Reviewer[]) => fixtureReviewerChoices(recent),
  itemDetails: async (subject: { kind: "pr" | "issue"; repo: string; number: number }, target: Target | undefined, checks: boolean) => fixtureDetails(subject, target, checks),
  defaultBranch: async () => "main",
  sessionContext: async () => FIXTURE_CONTEXT,
};

// Made-up Bitbucket Cloud, for previews and tests [SRC-03].
export const FIXTURE_BITBUCKET_REPOS = ["acme/billing", "acme/portal"];

export function fixtureBitbucket(now: Date, quiet = false, fresh = false): BitbucketData {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const user = (name: string, id: string): BbUser => ({ display_name: name, uuid: `{${id}}`, account_id: `acct-${id}` });
  const meBb = user("Me", "me");
  const dana = user("Dana", "dana");
  const lee = user("Lee", "lee");
  const pr = (id: number, title: string, overrides: Partial<BbPr> = {}): BbPr => ({
    id,
    title,
    draft: false,
    created_on: daysAgo(3),
    updated_on: daysAgo(1),
    comment_count: 0,
    author: meBb,
    source: { branch: { name: `feature/pr-${id}` }, commit: { hash: `hash${id}` } },
    destination: { branch: { name: "main" }, repository: { full_name: "acme/billing" } },
    links: { html: { href: `https://bitbucket.org/acme/billing/pull-requests/${id}` } },
    participants: [],
    ...overrides,
  });
  const reviewer = (who: BbUser, state: "approved" | "changes_requested" | null, days = 1) => ({ role: "REVIEWER" as const, approved: state === "approved", state, participated_on: state ? daysAgo(days) : null, user: who });
  const inline = (id: number, who: BbUser, days: number, text: string, parent?: number): BbComment => ({ id, created_on: daysAgo(days), content: { raw: text }, user: who, inline: { path: "src/invoice.py", to: 42 }, ...(parent ? { parent: { id: parent } } : {}) });
  if (quiet) return { me: meBb, mine: [], reviewing: [], comments: {}, statuses: {}, commits: {} };
  const changes = pr(412, "Round invoice totals per currency", { comment_count: fresh ? 3 : 2, ...(fresh ? { updated_on: now.toISOString() } : {}), participants: [reviewer(dana, "changes_requested", 1)] });
  const ready = pr(415, "Add the tax summary export", { participants: [reviewer(dana, "approved", 1), reviewer(lee, "approved", 2)] });
  const waiting = pr(418, "Retry failed webhook deliveries", { participants: [reviewer(lee, null)] });
  // Dana asked for changes before my latest push: Ask again offers her [PRS-16].
  const pushed = pr(424, "Split invoice PDFs by page", { participants: [reviewer(dana, "changes_requested", 2)] });
  const failing = pr(421, "Cache exchange rates", { participants: [reviewer(dana, null)] });
  const review = pr(430, "Move ledger writes to a queue", { author: dana, participants: [reviewer(meBb, null)], destination: { branch: { name: "main" }, repository: { full_name: "acme/portal" } }, links: { html: { href: "https://bitbucket.org/acme/portal/pull-requests/430" } } });
  const key = (p: BbPr) => bbPrKey(p);
  return {
    me: meBb,
    mine: [changes, ready, waiting, failing, pushed],
    reviewing: [review],
    comments: {
      [key(changes)]: [
        inline(1, dana, 1, "This rounds half-cents the wrong way for JPY."),
        inline(2, dana, 1, "Should the rounding mode be configurable?"),
        ...(fresh ? [{ id: 7, created_on: now.toISOString(), content: { raw: "I pushed a failing test for the JPY case." }, user: dana }] : []),
      ],
    },
    statuses: { [key(failing)]: [{ state: "FAILED", name: "unit tests" }], [key(ready)]: [{ state: "SUCCESSFUL", name: "build" }] },
    commits: { [key(changes)]: daysAgo(3), [key(ready)]: daysAgo(2), [key(waiting)]: daysAgo(1), [key(failing)]: daysAgo(1), [key(pushed)]: daysAgo(1) },
  };
}

// Made-up Bitbucket History: a PR of mine Dana merged, and one of Lee's I reviewed [BB-02].
export function fixtureBitbucketHistory(now: Date, quiet = false): BitbucketHistory {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const user = (name: string, id: string): BbUser => ({ display_name: name, uuid: `{${id}}`, account_id: `acct-${id}` });
  const meBb = user("Me", "me");
  const dana = user("Dana", "dana");
  const lee = user("Lee", "lee");
  const pr = (id: number, title: string, author: BbUser, closedBy: BbUser, days: number, repo = "acme/billing"): BbPr => ({
    id,
    title,
    created_on: daysAgo(days + 2),
    updated_on: daysAgo(days),
    closed_on: daysAgo(days),
    closed_by: closedBy,
    author,
    source: { branch: { name: `feature/pr-${id}` } },
    destination: { branch: { name: "main" }, repository: { full_name: repo } },
    links: { html: { href: `https://bitbucket.org/${repo}/pull-requests/${id}` } },
    participants: author === meBb ? [] : [{ role: "REVIEWER", approved: true, state: "approved", participated_on: daysAgo(days + 1), user: meBb }],
  });
  if (quiet) return { me: meBb, merged: [], reviewed: [] };
  return {
    me: meBb,
    merged: [pr(409, "fix: Keep empty invoices out of the monthly export", meBb, dana, 2), pr(406, "feat: Send receipts in the customer's language", meBb, meBb, 5)],
    reviewed: [pr(311, "Batch ledger reconciliation jobs", lee, lee, 3, "acme/portal")],
  };
}

// Made-up Jira Cloud, for previews and tests [SRC-04].
const FIXTURE_JIRA_PROJECTS = ["OPS", "PAY"];
export const FIXTURE_JIRA_PRIORITIES: JiraPriority[] = [
  { id: "1", name: "Highest", statusColor: "#d04437" },
  { id: "2", name: "High", statusColor: "#f15C75" },
  { id: "3", name: "Medium", statusColor: "#f79232" },
  { id: "4", name: "Low", statusColor: "#707070" },
];

export function fixtureJira(now: Date): JiraData {
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const projects: Record<string, string> = { OPS: "Operations", PAY: "Payments" };
  const issue = (key: string, summary: string, type: string, priority: string, status: [string, string], age: number): JiraIssueRaw => ({
    key,
    url: `https://acme.atlassian.net/browse/${key}`,
    summary,
    created: daysAgo(age),
    status: { name: status[0], statusCategory: { key: status[1] } },
    issueType: { name: type },
    priority: { id: FIXTURE_JIRA_PRIORITIES.find((p) => p.name === priority)?.id, name: priority },
    project: { key: key.split("-")[0], name: projects[key.split("-")[0]] },
  });
  return {
    assigned: [issue("PAY-311", "Refunds over 30 days need a manager's approval", "Story", "High", ["In Progress", "indeterminate"], 9)],
    unclaimed: [
      issue("OPS-87", "Nightly backup job skips the ledger database", "Bug", "Highest", ["To Do", "new"], 3),
      issue("PAY-342", "Show the exchange rate used on each receipt", "Task", "Medium", ["To Do", "new"], 21),
    ],
    priorities: FIXTURE_JIRA_PRIORITIES,
  };
}
