import type { GithubColor, ItemDetails, ReviewerChoices } from "../../shared/attention";
import { GITHUB_HOST } from "../../shared/identity";
import type { IssueField } from "../../shared/setup";
import type { Change, ClosedIssue, Conversation, Issue, ItemRef, LiveData, Message, MergedChange, Person, ReviewedChange } from "../model";
import { coverage, type Dressing, madeUp, NAME } from "./made-up";
import type { MockHas } from "./source";

// A made-up GitHub for previews, one of everything the screen can show, as the mock dressed as GitHub has it.

export const REPO = "piedpiper/middle-out";
// Issues kept apart from the code, as some orgs do; its code lives in REPO [SES-07].
const ISSUES_REPO = "piedpiper/issues";
const host = GITHUB_HOST;
const avatar = (id: number) => `https://avatars.githubusercontent.com/u/${id}?v=4`;

// The org issue fields settings offers for Next up [NXT-04].
const FIELDS: IssueField[] = [
  { name: "Effort", options: ["🐟 Tiny (< 4h)", "🐇 Small (0.5-2d)", "🐂 Medium (2-5d)", "🦑 Large (1-2w)"], orgs: ["piedpiper"] },
  { name: "Priority", options: ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"], orgs: ["piedpiper"] },
  { name: "Scope", options: ["🔙 Backend", "🖌 Frontend", "🕵 Full-stack", "📱 Mobile app"], orgs: ["piedpiper"] },
  { name: "Team", options: ["Platform", "PiperNet"], orgs: ["piedpiper"] },
];
// The org's colors for its priorities [NXT-10]; P3 is left gray, which shows untinted.
const PRIORITY_COLORS: Record<string, GithubColor> = { "🌋 P0 Urgent": "RED", "🏔 P1 High": "ORANGE", "🏕P2 Medium": "YELLOW", "🏝 P3 Low": "GRAY" };
// Two org projects with the board's built-in Status field [NXT-12].
const BOARD_STATUSES: LiveData["boardStatuses"] = {
  PVT_todo: [s("Backlog", "GRAY"), s("Todo", "BLUE"), s("In progress", "YELLOW"), s("Done", "GREEN")],
  PVT_ideas: [s("New", "GRAY"), s("Exploring", "PINK"), s("Shaped", "PURPLE")],
};
function s(name: string, color: GithubColor) {
  return { name, color };
}
const BOARDS = { todo: { id: "PVT_todo", title: "TODO" }, ideas: { id: "PVT_ideas", title: "Ideas" } };
// An issue's place on a board: its Status, or none.
function onBoard(board: keyof typeof BOARDS, status?: string): Issue["boards"] {
  const option = BOARD_STATUSES[BOARDS[board].id].find((one) => one.name === status);
  return [{ ...BOARDS[board], ...(option ? { status: option.name, color: option.color } : {}) }];
}

const ref = (number: number, title: string, kind: "pull" | "issues" = "pull", repo = REPO): ItemRef => ({
  key: `${repo}#${number}`,
  repo,
  number,
  title,
  url: `https://github.com/${repo}/${kind}/${number}`,
});

function live(now: Date): MockHas["live"] {
  const { ago, person, said } = madeUp(host, now);
  const me = person("richard");
  const gilfoyle = person("gilfoyle", { avatarUrl: avatar(1) });
  const dinesh = person("dinesh", { avatarUrl: avatar(2) });
  const bot: Person = { host, login: "reviewbot", kind: "bot" };
  const frontend: Person = { host, login: "piedpiper/frontend", kind: "team", avatarUrl: avatar(9919) };
  // A tag, as GitHub links the people a comment names [WAI-02].
  const tagged = (login: string): Person => person(login, { avatarUrl: `https://github.com/${login}.png?size=64` });
  let comments = 0;
  const comment = (author: Person, body: string, days: number, more: Partial<Message> = {}): Message => {
    comments += 1;
    return { id: `IC_${comments}`, ...said(author, body, days), url: `https://github.com/${REPO}/issues/1#c${comments}`, reacted: false, ...more };
  };
  // Where a comment mentions me: its text without marks.
  const mentions = (text: string, at = text.indexOf("@richard")) => ({ asks: true, mention: { text, at } });
  const thread = (author: Person, days: number, body = "", more: Partial<Message> = {}) => ({ resolved: false, openedBy: author, messages: [comment(author, body, days, more)] });
  const pushed = (days: number) => ({ lastCommitAt: ago(days), pushedAt: ago(days) });

  // Mine unless `fields` says otherwise: passing, current, and nobody asked.
  const pr = (number: number, title: string, fields: Partial<Change> = {}): Change => ({
    ...ref(number, title),
    id: `PR_${number}`,
    draft: false,
    createdAt: ago(2),
    updatedAt: ago(1),
    author: me,
    assignees: [],
    head: `branch-${number}`,
    headCommit: `oid${number}`,
    base: "main",
    fromFork: false,
    defaultBranch: "main",
    mergeMethods: ["squash", "rebase"],
    autoMergeAllowed: false,
    autoMerge: false,
    ...pushed(1),
    checks: "passing",
    unread: false,
    conflicts: false,
    mergeBlocked: false,
    checking: false,
    behindBy: 0,
    mergesBehind: true,
    decision: "undecided",
    // A team's repository, where a review is required [PRS-12].
    reviewRequired: true,
    requested: [],
    reviews: [],
    threads: [],
    comments: [],
    linkedIssues: [],
    closing: [],
    describes: [],
    ...fields,
  });
  const approved = { decision: "approved" } as const;
  // Where I'm mentioned: a conversation someone else opened, in its last comments.
  const talk = (number: number, title: string, kind: Conversation["kind"], author: Person, messages: Message[], more: Partial<Conversation> = {}): Conversation => ({
    ...ref(number, title, "issues"),
    kind,
    opening: { author, body: "no mention here", createdAt: ago(5), url: `https://github.com/${REPO}/issues/${number}`, mention: null },
    comments: messages,
    threads: [],
    reviews: [],
    ...more,
  });
  // Where I've a part: an issue someone else opened, unless `more` says otherwise, all of it read.
  const part = (number: number, title: string, messages: Message[], more: Partial<Conversation> = {}): Conversation => ({
    ...ref(number, title, "issues"),
    kind: "issue",
    opening: { author: gilfoyle, createdAt: ago(20) },
    comments: messages,
    complete: true,
    threads: [],
    reviews: [],
    ...more,
  });
  const PRIORITY = FIELDS[1].options;
  const pickable = (number: number, title: string, type: string | null, days: number, fields: Record<string, string>, more: Partial<Issue> = {}, repo = REPO): Issue => ({
    ...ref(number, title, "issues", repo),
    createdAt: ago(days),
    ...(type ? { type } : {}),
    labels: [],
    fields: Object.entries(fields).map(([name, value]) => (name === "Priority" ? { name, value, options: PRIORITY, colors: PRIORITY_COLORS } : { name, value })),
    defaultBranch: "main",
    sources: [],
    openChanges: [],
    ...more,
  });
  const fields = (priority: string, effort: string, scope: string) => ({ Priority: priority, Effort: effort, Scope: scope });
  const org = { sources: ["org:piedpiper"] };

  const mine = [
    pr(101, "Show the Weissman score on the upload page", { checks: "failing", requested: [gilfoyle, bot] }),
    pr(102, "Retry chunk uploads with backoff", { threads: [thread(gilfoyle, 1), thread(bot, 2)] }),
    pr(103, "Rebuild the compression index nightly", { ...approved, behindBy: 1, linkedIssues: [ref(90, "The compression index is a week out of date", "issues")] }),
    pr(104, "Move index storage into a service", { draft: true, base: "branch-103" }),
    // A stack GitHub links to no issue: its top PR's description closes it [ATT-03].
    pr(105, "Dialog focus returns to the trigger", { ...approved, head: "a11y-1" }),
    pr(106, "Keyboard navigation for file cards", { ...approved, draft: true, base: "a11y-1", head: "a11y-2", behindBy: 12 }),
    pr(107, "Files: jump between folders with keys", { draft: true, base: "a11y-2", head: "a11y-3", checks: "failing", closing: [`${REPO}#132`] }),
    pr(108, "Tenant-scoped storage layer", { conflicts: true, behindBy: 139 }),
    // Asked a team, and nobody has looked for 6 days [ATT-11, PRS-12].
    pr(109, "Store uploads locally in development", { requested: [frontend], ...pushed(6) }),
    pr(110, "requirements.yaml for middle-out", { draft: true, updatedAt: ago(64), behindBy: 2307 }),
    pr(111, "Faster file search", { requested: [dinesh], ...pushed(0.3) }),
    pr(112, "Translate the signup emails", { decision: "changes_requested", reviews: [{ by: gilfoyle, state: "changes_requested", at: ago(2) }] }),
    pr(113, "Upgrade the video codec", { checks: "pending", requested: [dinesh, gilfoyle] }),
    pr(114, "Cache compression ratios per file type", { ...approved, behindBy: 3, requested: [dinesh], reviews: [{ by: gilfoyle, state: "approved", at: ago(8) }], ...pushed(9) }),
    pr(115, "Split the settings page into tabs", { draft: true, conflicts: true, behindBy: 40 }),
    pr(116, "Try a faster thumbnail renderer", { draft: true, checks: "failing" }),
    pr(117, "Harden the upload endpoint", { threads: [thread(bot, 1)] }),
    pr(118, "Warn before storage runs out", { linkedIssues: [ref(95, "People hit the storage limit without warning", "issues")] }),
    pr(119, "Show the compression ratio on file cards", { draft: true }),
    pr(122, "Compress per chunk, not per file", { ...approved, checks: "pending", autoMergeAllowed: true }),
    pr(123, "Archive uploads older than a year", { ...approved, checks: "pending", autoMerge: true }),
    // Nobody asked yet, in a repository that requires no review: green, so ready to merge [PRS-03].
    pr(124, "Export usage as CSV", { reviewRequired: false, ...pushed(0.5) }),
    // Nobody asked yet where a review is required, still in CI [PRS-12]; made for a Jira issue, which its description names [ATT-03].
    pr(125, "Log slow database queries", { checks: "pending", describes: ["OPS-93"] }),
    // A review that only commented, and nobody asked again: GitHub says nobody owes a look, so it's mine to re-request [PRS-12].
    pr(126, "Tidy the admin menu", { reviews: [{ by: gilfoyle, state: "commented", at: ago(0.8) }] }),
    // Approved and green, yet a repo rule blocks it, so it waits [PRS-13].
    pr(127, "Sign the release artifacts", { ...approved, mergeBlocked: true }),
    // Only checks the repo doesn't require fail, or still run: ready all the same [PRS-14].
    pr(128, "Lazy-load file previews", { ...approved, checks: "failing", requiredChecks: { required: 2, failing: 0, pending: 0 } }),
    pr(129, "Compress API responses", { ...approved, checks: "pending", requiredChecks: { required: 1, failing: 0, pending: 0 } }),
  ];
  const reviews = [
    pr(120, "Add a status page", { author: dinesh }),
    pr(121, "Rework the chunk hashing", { author: gilfoyle }),
    // Dinesh's stack asking for my review: one item with one Review [ATT-04].
    pr(196, "Storage tiers: data model", { author: dinesh, head: "rules-1", ...pushed(0.4) }),
    pr(197, "Storage tiers: admin screen", { author: dinesh, base: "rules-1", head: "rules-2", ...pushed(0.3) }),
    // Asked again after I reviewed: one with the Review session still open, one without [REV-02].
    pr(198, "Show upload estimates in the client", { author: gilfoyle, reviews: [{ by: me, state: "changes_requested", at: ago(2), commit: "oid198old" }], askedAgain: {}, ...pushed(0.2) }),
    pr(199, "Group share emails by folder", { author: dinesh, reviews: [{ by: me, state: "commented", at: ago(3), commit: "oid199old" }], askedAgain: {}, ...pushed(0.5) }),
  ];
  const security =
    "@richard also, should the contact be the shared `security@` inbox or a person? I'd rather not put a personal address in a public file.\n\n- shared inbox: nobody owns it\n- a person: leaves with them\n\nSee [RFC 9116](https://www.rfc-editor.org/rfc/rfc9116).";
  const talks = [
    talk(95, "People hit the storage limit without warning", "issue", dinesh, [
      comment(dinesh, "@richard should the warning go out at 80% or at 90%?", 0.5, mentions("@richard should the warning go out at 80% or at 90%?")),
    ]),
    talk(121, "Rework the chunk hashing", "pr", gilfoyle, [
      comment(
        gilfoyle,
        "@richard could you look at the hashing in `chunks.ts` first? That's the **risky** part.",
        0.2,
        mentions("@richard could you look at the hashing in chunks.ts first? That's the risky part."),
      ),
    ]),
    talk(130, "Publish security.txt", "pr", gilfoyle, [
      comment(
        gilfoyle,
        "Can we make it easy to get in touch? @richard do you see anything harmful here?",
        3,
        mentions("Can we make it easy to get in touch? @richard do you see anything harmful here?"),
      ),
      comment(
        dinesh,
        security,
        2,
        mentions(
          "@richard also, should the contact be the shared security@ inbox or a person? I'd rather not put a personal address in a public file.\n\nshared inbox: nobody owns it\na person: leaves with them\n\nSee RFC 9116.",
        ),
      ),
    ]),
    talk(131, "Close two privilege escalations", "pr", gilfoyle, [], {
      threads: [thread(bot, 1, "@richard this endpoint leaks the API key in its response", { mention: { text: "@richard this endpoint leaks the API key in its response", at: 0 } })],
    }),
  ];
  const involved = [
    // Questions that tag people wait on them: several by picture, one by name [WAI-02].
    part(140, "Compression ratios round wrong", [comment(gilfoyle, "", 9), comment(me, "@gilfoyle @dinesh which people see this?", 1, { asks: true, tags: [tagged("gilfoyle"), tagged("dinesh")] })]),
    // Answered on my own issue without mentioning me [ATT-16]; and a bot after my question, which doesn't count [MEN-05].
    part(
      142,
      "Upload confirmation shows the wrong size",
      [
        comment(me, "Does this happen on every platform, or only some?", 2, { asks: true }),
        comment(gilfoyle, "Only on Android, as far as I can tell. It started after the **codec change** on Monday.", 0.4),
      ],
      { opening: { author: me, createdAt: ago(20) } },
    ),
    part(143, "Retire the v1 upload endpoint", [
      comment(me, "@dinesh can we drop the old endpoint yet?", 1, { asks: true, tags: [tagged("dinesh")] }),
      comment(bot, "This issue has been labelled `needs-triage`.", 0.5),
    ]),
    // A comment on my PR's conversation [ATT-16].
    part(111, "Faster file search", [comment(dinesh, "Big change. Could you split the index migration into its own PR?", 0.2, { asks: true })], {
      kind: "pr",
      opening: { author: me, createdAt: ago(2) },
    }),
    // A statement that tags someone waits on them, unless only questions wait [WAI-01].
    part(145, "Uploads hang on slow networks", [comment(me, "@dinesh deployed the fix to staging.", 0.5, { tags: [tagged("dinesh")] })]),
    // Someone else's old thread where people kept going after me: not mine to follow [ATT-16].
    part(144, "Crash on startup", [comment(me, "Same here on 2.3", 400), comment(dinesh, "+1", 300)]),
    // My own issue, asked about long ago and never answered [ATT-11].
    part(141, "Rotate the analytics token", [comment(me, "Is this still needed?", 40, { asks: true })], { opening: { author: me, createdAt: ago(90) } }),
  ];
  // Each on a project board, where projects can be read [NXT-12].
  const assigned = [
    pickable(150, "Usage export times out for big teams", "Bug", 20, fields("🏔 P1 High", "🐇 Small (0.5-2d)", "🔙 Backend"), { boards: onBoard("todo", "In progress") }),
    pickable(151, "Folder import skips hidden files", "Bug", 5, fields("🏕P2 Medium", "🐟 Tiny (< 4h)", "🔙 Backend"), { boards: onBoard("todo", "Todo") }, ISSUES_REPO),
    // Its PRs, #194 and #195, merged into a feature branch, so GitHub left it open: Wrap up asks to close it [ATT-24].
    pickable(152, "Usage statements as PDF", "Feature", 12, fields("🏕P2 Medium", "🐇 Small (0.5-2d)", "🖌 Frontend"), { boards: onBoard("todo", "In progress") }),
    // My question on it waits on dinesh: in Waiting, and here after the ones I can start [NXT-06].
    pickable(143, "Retire the v1 upload endpoint", "Task", 8, fields("🏕P2 Medium", "🐇 Small (0.5-2d)", "🔙 Backend"), { boards: onBoard("todo", "Todo") }),
  ];
  // Found by the preview config's Next up sources [NXT-09].
  const unclaimed = [
    pickable(160, "Follow-up emails for unfinished signups", "Feature", 40, fields("🌋 P0 Urgent", "🐂 Medium (2-5d)", "🕵 Full-stack"), { ...org, boards: onBoard("todo", "Todo") }),
    // Nobody's assigned, but gilfoyle has a PR open for it [NXT-10].
    pickable(161, "Removed member still shows in shared folders", "Bug", 15, fields("🏝 P3 Low", "🐟 Tiny (< 4h)", "🔙 Backend"), {
      ...org,
      openChanges: [{ number: 190, url: ref(190, "").url, author: { host, login: "gilfoyle" } }],
      boards: onBoard("todo", "Backlog"),
    }),
    pickable(162, "Merge the two import commands", "Debt", 30, fields("🏝 P3 Low", "🐇 Small (0.5-2d)", "🔙 Backend"), { ...org, boards: onBoard("todo", "Backlog") }),
    // In another repository, so Unclaimed has some to group [NXT-14].
    pickable(
      163,
      "Moving a file between folders loses its tags",
      null,
      8,
      fields("🏝 P3 Low", "🐇 Small (0.5-2d)", "🖌 Frontend"),
      { ...org, labels: ["bug"], boards: onBoard("todo", "Todo") },
      "piedpiper/web",
    ),
    pickable(164, "Offline mode for the desktop client", "Epic", 60, fields("🏝 P3 Low", "🦑 Large (1-2w)", "📱 Mobile app"), { ...org, boards: onBoard("ideas", "Exploring") }),
    // On a board without a status yet.
    pickable(166, "Dark mode for the file browser", "Spike", 150, { Effort: "🐂 Medium (2-5d)", Scope: "🖌 Frontend" }, { ...org, boards: onBoard("ideas") }, "piedpiper/web"),
    // On no board.
    pickable(165, "Devcontainers for pull requests", "Task", 3, {}, { sources: ["mine"], boards: [] }, "richard/tool"),
  ];
  return {
    mine,
    reviews,
    mentions: talks,
    involved,
    assigned,
    unclaimed,
    issues: { [`${REPO}#132`]: ref(132, "The file browser can't be used with a keyboard", "issues") },
    boardStatuses: BOARD_STATUSES,
  };
}
function history(now: Date): MockHas["history"] {
  const { ago } = madeUp(host, now);
  // GitHub names who merged or closed something by login alone.
  const who = (login: string): Person => ({ host, login });
  const merged = (number: number, title: string, days: number, by = "richard", fields: Partial<MergedChange> = {}): MergedChange => ({
    ...ref(number, title),
    mergedAt: ago(days),
    mergedBy: who(by),
    labels: [],
    linked: [],
    closing: [],
    ...fields,
  });
  const reviewed = (number: number, title: string, days: number, by: string, avatarAt: number, labels: string[] = []): ReviewedChange => ({
    ...ref(number, title),
    author: { host, login: by, kind: "person", avatarUrl: avatar(avatarAt) },
    mergedAt: ago(days),
    mergedBy: who(by),
    labels,
  });
  const closed = (number: number, title: string, days: number, fields: Partial<ClosedIssue> = {}): ClosedIssue => ({
    ...ref(number, title, "issues"),
    closedAt: ago(days),
    notPlanned: false,
    closedBy: who("richard"),
    labels: [],
    ...fields,
  });
  return {
    merged: [
      // Someone else merged some of them [HIS-05].
      merged(183, "Retry failed chunk uploads", 2 / 24, "monica", { labels: ["feature"] }),
      merged(172, "Fix sizes on shared links", 3, "richard", { labels: ["bug"] }),
      merged(177, "chore: bump the build image", 4, "monica"),
      merged(170, "Nightly backup check", 1, "richard", { linked: [`${REPO}#171`] }),
      // Handed over to jared before she merged it, so it isn't listed as mine [HIS-06].
      merged(179, "Move transcoding to the new queue", 1, "jared"),
      merged(173, "Speed up the file list", 9, "richard", { linked: [`${REPO}#174`] }),
      merged(175, "Remove the old importer", 16),
      merged(194, "Statement layout", 1, "richard", { closing: [`${REPO}#152`] }),
      merged(195, "Statement PDF download", 3 / 24, "richard", { closing: [`${REPO}#152`] }),
    ],
    reviewed: [
      reviewed(190, "Add the usage export", 1, "gilfoyle", 1, ["feature"]),
      reviewed(191, "Speed up the search index", 3, "dinesh", 2),
      reviewed(182, "Sentry release tracking", 11, "gilfoyle", 1),
    ],
    closed: [
      // #188 was closed by someone else [HIS-07].
      closed(188, "Export fails on empty months", 6 / 24, { closedBy: who("gilfoyle"), type: "Bug" }),
      closed(171, "Backups are never verified", 1, { type: "Feature" }),
      closed(174, "File list takes 8 seconds", 9, { labels: ["type: bug"] }),
      closed(176, "Dark mode for the admin", 10, { notPlanned: true, labels: ["enhancement"] }),
    ],
    referenced: REFERENCED,
  };
}

// The open issue #194 and #195 refer to, looked up after History's [ATT-24].
const REFERENCED = { [`${REPO}#152`]: { ...ref(152, "Usage statements as PDF", "issues"), open: true, openChange: false } };

// What a sheet shows, made up: a size, the linked issue, and failing checks for Rerun. On GitLab, which has no checks from
// outside its pipelines, only those that can be rerun.
export function sheetDetails(rerunnableOnly: boolean): Dressing["answers"]["itemDetails"] {
  return async (subject, target, checks): Promise<ItemDetails> => {
    const pr = target?.kind === "pr" ? target : undefined;
    // A matrix's jobs, a check from outside Actions, and a run rerun once already: "5 failed · lint, e2e ×3, Vercel · ↻ rerun once" [PRS-09].
    const failing = [
      { name: "lint", rerunnable: true },
      { name: "e2e (chromium)", rerunnable: true },
      { name: "e2e (firefox)", rerunnable: true },
      { name: "e2e (webkit)", rerunnable: true },
      { name: "Vercel", rerunnable: false },
    ].filter(({ rerunnable }) => rerunnable || !rerunnableOnly);
    return {
      size: pr ? { additions: 84 + (pr.number % 7) * 13, deletions: 12 + (pr.number % 5), files: 2 + (pr.number % 4) } : undefined,
      linked: subject.number === 120 ? [{ number: 200, title: "Nobody can tell when PiperNet is down", url: ref(200, "", "issues").url, state: "OPEN" }] : [],
      failing: checks && pr ? [{ pr: pr.number, checks: failing, runs: [{ id: 9001, attempt: 2 }] }] : [],
    };
  };
}

export const gitHub: Dressing = {
  provider: "github",
  host,
  login: "richard",
  live,
  history,
  referenced: REFERENCED,
  fields: FIELDS,
  status: (login) => (login ? { found: true, login, name: NAME, error: null } : { found: true, login: null, error: "You are not logged into any GitHub hosts." }),
  answers: {
    itemDetails: sheetDetails(false),
    // What a session would start with, which previews don't fetch.
    sessionContext: async (_kind, { url }) => ({ provider: "github", url, first: ["Context from GitHub would go here (fixture mode)."] }),
    // GitHub's suggestion, who reviewed my other PRs, and a team [PRS-12].
    reviewerChoices: async (_target, recent): Promise<ReviewerChoices> => ({
      suggested: [{ login: "jared", avatarUrl: avatar(3), team: false }],
      recent,
      teams: [
        { login: "piedpiper/frontend", team: true },
        { login: "piedpiper/platform", team: true },
      ],
    }),
    // The orgs Next up's org picker offers [NXT-04].
    myOrgs: async () => ["piedpiper", "hooli"],
    // What settings can add [SRC-02]; anything else isn't found. Pasted links count, as on GitHub.
    checkCoverage: async (kind, input) => {
      const name = input
        .trim()
        .replace(/^(https?:\/\/)?github\.com\//i, "")
        .replace(/\/+$/, "");
      if (kind === "org" && !/^[\w.-]+$/.test(name)) return { name: null, error: "Use the organization's name, like piedpiper" };
      if (kind === "repo" && !/^[\w.-]+\/[\w.-]+$/.test(name)) return { name: null, error: "Use owner/name, like piedpiper/middle-out" };
      return coverage({ org: ["piedpiper"], repo: [REPO, ISSUES_REPO, "piedpiper/web", "richard/tool"] }, (_kind, missing) => `${missing} wasn't found on GitHub`)(kind, name);
    },
  },
};
