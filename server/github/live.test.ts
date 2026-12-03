import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, type Item, projectFilterIds } from "../../shared/attention";
import { asks, check, gitHub, looksUp, type Request, SAML, searching, SHOP } from "./fake";
import { gitHubOnGh } from "./source";
import { mockHost } from "../mock/source";
import { at, fixtureHost, harness, type HarnessOptions, MINUTE, now, START } from "../test-harness";

// GitHub's lists, from what GitHub has to what the view shows.

let site = gitHub();
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), spawn: (_command: string, args: string[]) => site.spawn(args) }));

const DAY = 24 * 60 * MINUTE;
const probes = (request: Request) => asks(request, "projectsV2");

// The service on GitHub, refreshed only as a test says; with `projects`, my Paseo projects' repositories.
async function shown(config: Record<string, unknown> = {}, { projects, ...options }: { projects?: string[] } & Omit<HarnessOptions, "gitHub" | "adapters"> = {}) {
  const h = harness({ refreshMinutes: 600, ...config }, { ...options, gitHub: false, adapters: (clock) => [gitHubOnGh(clock)] });
  if (projects) {
    h.paseo.projectRepos = async () => projects;
    h.service.connect({} as never);
  }
  await h.start();
  return { ...h, view: await now(h.service), refresh: (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed)) };
}
const items = (view: AttentionView): Item[] => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
const card = (view: AttentionView, number: number) => items(view).find((item) => item.number === number)!;
const chips = (view: AttentionView, number: number) => card(view, number).chips.map(({ text }) => text);
const numbers = (of: { number: number }[]) => of.map(({ number }) => number).sort((a, b) => a - b);

beforeEach(() => {
  site = gitHub();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("pull requests", () => {
  it("REV-01, ATT-19: one asking for my review is its author's, with their picture", async () => {
    site.pr(9, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    expect(card((await shown()).view, 9)).toMatchObject({ section: "review", person: { login: "alice", avatarUrl: site.user("alice").avatarUrl, role: "author" } });
  });

  it("REV-01: one asking a team I'm in isn't asking me", async () => {
    site.org("acme").teams.frontend = ["me", "carol"];
    site.pr(9, { author: "alice", reviewRequests: [{ reviewer: "acme/frontend" }] });
    site.pr(10, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    expect(numbers(items((await shown()).view))).toEqual([10]);
  });

  it("WAI-01, PRS-12: a team asked to review, which GitHub names by its org and slug, is waited on by that name and its picture", async () => {
    site.org("acme").teams.frontend = ["carol"];
    site.pr(1, { reviewRequests: [{ reviewer: "acme/frontend" }] });
    expect(card((await shown()).view, 1)).toMatchObject({ section: "wait_review", waitingOn: [{ login: "acme/frontend", avatarUrl: expect.stringMatching(/^https:/), team: true }] });
  });

  it("PRS-01, PRS-03: a check that errored fails; one that failed shows failing; with no checks at all, CI passed", async () => {
    site.pr(1, { commits: [site.commit(at(-DAY), [check("lint"), check("deploy", null, { kind: "StatusContext", state: "ERROR" })])] });
    site.pr(2, { commits: [site.commit(at(-DAY), [check("build", "FAILURE")])] });
    site.pr(3, { decision: "APPROVED", commits: [site.commit(at(-DAY), [])] });
    const { view } = await shown();
    expect([chips(view, 1), chips(view, 2)]).toEqual([expect.arrayContaining(["CI failing"]), expect.arrayContaining(["CI failing"])]);
    expect(chips(view, 3)).toEqual(["approved", "CI passed"]);
  });

  it("PRS-14: only the checks the repo requires decide; a check run passes as success, neutral or skipped", async () => {
    const required = (conclusion: string) => check(conclusion.toLowerCase(), conclusion, { required: true });
    site.pr(1, { decision: "APPROVED", commits: [site.commit(at(-DAY), [required("SUCCESS"), required("NEUTRAL"), required("SKIPPED"), check("flaky", "FAILURE")])] });
    site.pr(2, { decision: "APPROVED", commits: [site.commit(at(-DAY), [required("SUCCESS"), required("CANCELLED")])] });
    const { view } = await shown();
    expect(card(view, 1).actions).toContain("merge");
    expect(card(view, 2).actions).not.toContain("merge");
  });

  it("PRS-13: the merge state asked a few PRs at a time beats search's, which says BLOCKED for all once there are more", async () => {
    for (const number of [1, 2, 3, 4, 5, 6]) site.pr(number, { decision: "APPROVED" });
    // A repo rule holds one back.
    site.prs[5].mergeStateStatus = "BLOCKED";
    const { view } = await shown();
    expect([1, 2, 3, 4, 5].map((number) => card(view, number).actions)).toEqual(Array(5).fill(["merge"]));
    expect(card(view, 6).actions).not.toContain("merge");
  });

  it("PRS-13: an unknown merge state decides nothing", async () => {
    site.pr(1, { decision: "APPROVED", mergeStateStatus: "UNKNOWN" });
    expect(card((await shown()).view, 1)).toMatchObject({ section: "ready", actions: ["merge"] });
  });

  it("PRS-04: the merge methods are those the repo allows", async () => {
    site.repo(SHOP, { squashMergeAllowed: false, mergeCommitAllowed: true });
    site.pr(1, { decision: "APPROVED" });
    expect(card((await shown()).view, 1).target.mergeMethod).toBe("merge");
  });

  it("UPS-07: how far my PR is behind its base shows", async () => {
    site.pr(1, { behind: 4 });
    expect(chips((await shown()).view, 1)).toContain("4 behind main");
  });

  it("REV-02: any review of mine beside a request asks again, a comment or a dismissed one too; others' don't", async () => {
    const asked = (number: number, by: string, state: string) =>
      site.pr(number, { author: "alice", reviewRequests: [{ reviewer: "me" }], reviews: [site.review(by, state, at(-DAY), { commit: "old" })] });
    ["COMMENTED", "APPROVED", "DISMISSED"].forEach((state, n) => asked(n + 1, "me", state));
    asked(4, "bob", "APPROVED");
    const { view } = await shown();
    expect([1, 2, 3, 4].map((number) => chips(view, number))).toEqual([["review again"], ["review again"], ["review again"], []]);
  });

  it("PRS-02: its commit date is the push, so a head that changed alone doesn't answer requested changes", async () => {
    const mine = site.pr(77, { reviews: [site.review("bob", "CHANGES_REQUESTED", at(0))] });
    const h = await shown();
    mine.commits = [{ ...site.head(mine), oid: "b" }];
    const view = await h.refresh();
    expect(view.doing.find(({ id }) => id === "changes")?.items.map((item) => item.number)).toEqual([77]);
  });

  it("ATT-03, HIS-01: a description closes an issue by GitHub's keywords, and only mentioning it doesn't", async () => {
    site.issue(50);
    for (const [number, body] of [
      [1, "Fixes #50"],
      [2, "Closes #50"],
      [3, "Follow-up to #50"],
    ] as const)
      site.pr(number, { body });
    site.closed(site.issue(60, { assignees: ["me"] }), "me", { when: at(-DAY) });
    for (const [number, body] of [
      [61, "Fixes #60"],
      [62, "Closes #60"],
      [63, "Follow-up to #60"],
    ] as const)
      site.closed(site.pr(number, { body }), "me", { merged: true, when: at(-DAY) });
    const { view } = await shown();
    const grouped = (all: Item[]) => all.filter(({ section }) => section !== "changed").map((item) => [item.number, item.children.map((child) => child.number)]);
    expect(grouped(items(view))).toEqual([
      [50, [1, 2]],
      [3, []],
    ]);
    expect(grouped(view.history)).toEqual([
      [60, [61, 62]],
      [63, []],
    ]);
  });

  // The card my PR #1 is under once GitHub has these open issues, each of acme/shop unless it names its repo, and #1 says `body`.
  async function under(body: string, ...issues: (number | `${string}#${number}`)[]) {
    for (const one of issues) {
      const [repo, number] = typeof one === "number" ? [SHOP, one] : [one.split("#")[0], Number(one.split("#")[1])];
      site.issue(number, { repo });
    }
    site.pr(1, { body });
    const view = (await shown()).view;
    const parent = items(view).find((item) => item.children.some((child) => child.number === 1));
    return parent ? parent.key : items(view).some(({ number, kind }) => number === 1 && kind === "pr") ? "alone" : "nowhere";
  }

  it.each<[string, string, string]>([
    ["Closes #12", "acme/shop#12", "its own repo's issue"],
    ["fixes: acme/web#3", "acme/web#3", "another repo's issue, after a colon"],
    ["Resolved https://github.com/acme/api/issues/7", "acme/api#7", "a link to an issue"],
    ["This doesn't fix #12", "acme/shop#12", "a negated keyword, as GitHub reads it"],
    [">>>\n\nCloses #12\n>>>", "acme/shop#12", "between lines of >>>, which is GitLab's quote and not GitHub's"],
    [`${"\n".repeat(65_000)}Closes #12`, "acme/shop#12", "past 65,000 blank lines"],
    ["For #12, see #12", "alone", "a mention"],
    ["Part 1 of #12", "alone", "a part of it"],
    ["Follow-up to #12", "alone", "a follow-up"],
    ["See #12 for context", "alone", "context"],
    ["> Fixes #12", "alone", "a quote"],
    [">>> Fixes #12", "alone", "a quote of a quote"],
    ["<!-- Closes #12 -->", "alone", "a template comment"],
    ["`Fixes #12`", "alone", "inline code"],
    ["``Fixes #2 ` and\nFixes #12``", "alone", "inline code over lines"],
    ["```\nFixes #12\n```", "alone", "fenced code"],
    ["Example:\n\n    Fixes #12", "alone", "indented code"],
    ["Fixes https://github.com/acme/shop/pull/12", "alone", "a link to a PR"],
    ["fixes x.html#12, fixes a&#12;", "alone", "an anchor or an entity"],
  ])("ATT-03: %j puts my PR under %s: %s", async (body, parent) => {
    expect(await under(body, 12, "acme/web#3", "acme/api#7")).toBe(parent);
  });

  it("ATT-03: what GitHub links leads, then a keyword; a PR or a closed issue a keyword names doesn't count", async () => {
    for (const number of [2, 3]) site.issue(number);
    site.closed(site.issue(4), "bob");
    site.pr(1, { body: "Closes #2", closes: [3] });
    site.pr(9, { body: "Closes #2" });
    site.pr(5, { body: "Closes #9, fixes #2" });
    site.pr(6, { body: "Closes #4, fixes #2" });
    const grouped = items((await shown()).view).map((item) => [item.key, numbers(item.children)]);
    expect(grouped).toEqual(
      expect.arrayContaining([
        ["acme/shop#3", [1]],
        ["acme/shop#2", [5, 6, 9]],
      ]),
    );
    expect(grouped).toHaveLength(2);
  });

  it("ATT-03: the issue another's PR atop my stack closes is looked up, not one my PR only mentions", async () => {
    site.issue(50);
    site.issue(51);
    site.pr(30, { headRefName: "a", body: "First of two for #51" });
    site.pr(31, { author: "alice", baseRefName: "a", body: "Closes #50", reviewRequests: [{ reviewer: "me" }] });
    const parents = items((await shown()).view).map(({ number }) => number);
    expect(parents).toContain(50);
    expect(parents).not.toContain(51);
  });
});

describe("mentions and tags", () => {
  it("MEN-01, MEN-07: the quote is plain text; the 👍 picker keeps the comment's Markdown", async () => {
    const body = "> @me earlier\nhey @me can you check [the login flow](https://x/login)? It's **broken**.";
    site.issue(80, { comments: [site.comment("alice", body, at(-3 * DAY))] });
    const { person } = card((await shown()).view, 80);
    expect(person?.snippet).toBe("hey @me can you check the login flow? It's broken.");
    expect(person?.comments?.[0].body).toBe(body);
  });

  it("MEN-03: counts mentions in other people's drafts", async () => {
    site.pr(82, { author: "alice", isDraft: true, comments: [site.comment("alice", "early look please @me", at(-DAY))] });
    expect(numbers(items((await shown()).view))).toEqual([82]);
  });

  it("MEN-04: ignores team mentions and quoted mentions", async () => {
    site.org("acme").teams.me = ["me"];
    site.issue(83, { comments: [site.comment("alice", "@acme/me please look", at(-DAY)), site.comment("alice", "> @me said\nok", at(-DAY))] });
    expect(items((await shown()).view)).toEqual([]);
  });

  it("WAI-02: a comment tags whom it links, outside quotes, people with GitHub's picture for them; a bare @name tags nobody", async () => {
    site.org("acme").teams.frontend = ["carol"];
    site.issue(70, {
      comments: [
        site.comment("me", "@carol first round", at(-5 * DAY)),
        site.comment("alice", "", at(-4 * DAY)),
        site.comment("me", "> @alice said so\n\n@bob @acme/frontend which shops?", at(-3 * DAY)),
        site.comment("reviewbot", "labelled", at(-2.5 * DAY)),
        site.comment("me", "@Bob @me also @dave?", at(-2 * DAY)),
      ],
    });
    site.issue(71, { comments: [site.comment("me", "@nobody which shops?", at(-DAY))] });
    const { view } = await shown();
    expect(card(view, 70)).toMatchObject({ section: "wait_answer" });
    expect(card(view, 70).waitingOn).toEqual([
      { login: "bob", team: false, avatarUrl: "https://github.com/bob.png?size=64", since: at(-3 * DAY) },
      { login: "acme/frontend", team: true, avatarUrl: undefined, since: at(-3 * DAY) },
      { login: "dave", team: false, avatarUrl: "https://github.com/dave.png?size=64", since: at(-2 * DAY) },
    ]);
    expect(card(view, 71)).toMatchObject({ section: "wait_answer", waitingOn: undefined });
  });
});

describe("what an answer shows", () => {
  // The card of my issue #80 once alice answered with `body`.
  const answered = async (body: string) => {
    site.issue(80, { author: "me", comments: [site.comment("alice", body, at(-DAY))] });
    return card((await shown()).view, 80);
  };

  it.each<[string, string, string | RegExp]>([
    ["drops template comments and images", "<!-- Describe your change -->\r\nRetries failed deliveries.\n\n\n\n![shot](https://x/y.png)", "Retries failed deliveries."],
    ["is nothing where only a template is", "<!-- only a template -->", ""],
    [
      "keeps Markdown, stopping after the last whole block that fits",
      `Retries with **backoff**, see [the runbook](https://x/runbook).\n\n- logs each attempt\n- gives up after 5\n\n${"More detail. ".repeat(400)}`,
      "Retries with **backoff**, see [the runbook](https://x/runbook).\n\n- logs each attempt\n- gives up after 5\n\n…",
    ],
    ["keeps a code block whole, blank lines too", "Run:\n\n```sh\nnpm test\n\nnpm run check\n```", "Run:\n\n```sh\nnpm test\n\nnpm run check\n```"],
    ["closes a code block cut short", `\`\`\`\n${"line\n".repeat(1000)}\`\`\``, /^```\n(line\n)+```\n\n…$/],
    ["keeps the text of HTML like <details>, outside code", "<details><summary>Logs</summary>\n\nAll green\n</details>\n\n```html\n<b>kept</b>\n```", "Logs\n\nAll green\n\n```html\n<b>kept</b>\n```"],
    ["cuts a long paragraph at a word", "word ".repeat(1000), /^(word ){700,}word…$/],
  ])("MEN-07: its sheet's comment %s", async (_what, body, shows) => {
    const { section, person } = await answered(body);
    expect(section).toBe("answered");
    expect(person?.comments?.[0].body).toEqual(typeof shows === "string" ? shows : expect.stringMatching(shows));
  });

  it.each([
    [
      "links keep their text, and marks go",
      "See [the runbook](https://x/r), **really** and *soon*: `npm test` ~~old~~ <b>bold</b> <https://x/y>",
      "See the runbook, really and soon: npm test old bold https://x/y",
    ],
    ["quoted replies, headings, list marks and fences go, and snake_case stays", "> @me earlier\n## Plan\n- [x] done_thing\n1. next\n```ts\nconst a = 1;\n```", "Plan done_thing next const a = 1;"],
  ])("ATT-05: its card's quote is plain text: %s", async (_what, body, quote) => {
    expect((await answered(body)).person?.snippet).toBe(quote);
  });
});

describe("what my words wait on, as GitHub rendered them", () => {
  const user = (login: string, host = "https://github.com", type = "user") => `<a class="user-mention notranslate" data-hovercard-type="${type}" href="${host}/${login}">@${login}</a>`;
  const bob = '<a class="user-mention notranslate" href="https://github.com/bob">@bob</a>';
  // My issue #70, last said by me as GitHub rendered `html`.
  const said = async (html: string) => {
    site.issue(70, { author: "me", comments: [site.comment("me", "", at(-DAY), { html })] });
    return card((await shown()).view, 70);
  };

  it.each([
    [
      "the people and teams it links, skipping nested quotes, other links and repeats",
      `<blockquote><blockquote><p>${user("carol")}</p></blockquote><p>${user("dave")}</p></blockquote><p>${user("alice")} see <a href="https://github.com/bob">bob's profile</a>, <a class="team-mention js-team-mention notranslate" href="https://github.com/orgs/acme/teams/frontend">@acme/frontend</a> and ${user("Alice")}</p><p>${user("erin", "https://ghe.example.com")} <code>@frank</code> @kubernetes/sig-node</p>`,
      [
        ["alice", false],
        ["acme/frontend", true],
        ["erin", false],
      ],
    ],
    [
      "people, not bots: an app GitHub doesn't link, an organization, or a user followed by [bot]",
      `<p>${user("dependabot", undefined, "organization")} ${user("coderabbitai", undefined, "organization")} @github-actions ${user("renovate")}[bot] ${user("bob")} thanks</p>`,
      [["bob", false]],
    ],
  ])("WAI-02: tags %s", async (_what, html, tagged) => {
    expect((await said(`${html}<p>Which one?</p>`)).waitingOn?.map(({ login, team }) => [login, team])).toEqual(tagged);
  });

  it.each([
    ["a ? in my own words", `<p>${bob} which shops?</p>`, "question"],
    ["a full-width ？", `<p>${bob} Can you check？</p>`, "question"],
    ["one inside <details>", `<p>${bob}</p><details><summary>Logs</summary><p>Is this the one?</p></details>`, "question"],
    ["none at all", `<p>${bob} deployed to staging</p>`, "tagged"],
    ["one only quoted, however written", `<p>${bob}</p><blockquote><p>Can you check<br>the logs?</p><blockquote><p>why?</p></blockquote></blockquote><p>Done.</p>`, "tagged"],
    ["one only in inline code over lines", `<p>${bob} use <code>a ? b\n: c</code> here.</p>`, "tagged"],
    ["one only in highlighted code", `<p>${bob}</p><div class="highlight"><pre><code>const x = y ?? z;\n</code></pre></div>`, "tagged"],
    ["one only in code", `<p>${bob}</p><pre><code>const x = y ?? z;\n</code></pre>`, "tagged"],
    ["one only in links and their text", `<p>${bob} see <a href="http://www.example.com/path?page=2">www.example.com/path?page=2</a> and <a href="https://x.dev">this?</a></p>`, "tagged"],
  ])("WAI-01: asks a question with %s", async (_what, html, reason) => {
    expect((await said(html)).wait?.reason).toBe(reason);
  });
});

describe("what I'm in", () => {
  it("ATT-11, WAI-01: my own issues wait on an answer however old; someone else's old thread isn't mine to follow", async () => {
    // Asked long ago, never answered; opened tagging bob, and only a bot since.
    site.issue(141, { author: "me", createdAt: at(-90 * DAY), updatedAt: at(-40 * DAY), comments: [site.comment("me", "Is this still needed?", at(-40 * DAY))] });
    site.issue(143, {
      author: "me",
      body: "@bob can we drop the old endpoint?",
      createdAt: at(-60 * DAY),
      updatedAt: at(-50 * DAY),
      comments: [site.comment("reviewbot", "Labelled.", at(-50 * DAY))],
    });
    site.issue(144, { updatedAt: at(-300 * DAY), comments: [site.comment("me", "Same here on 2.3", at(-400 * DAY)), site.comment("bob", "+1", at(-300 * DAY))] });
    const { view } = await shown();
    expect(numbers(items(view))).toEqual([141, 143]);
    expect(card(view, 143).waitingOn?.map(({ login }) => login)).toEqual(["bob"]);
  });
});

describe("where it looks", () => {
  it("SRC-01: only in the configured orgs and repos", async () => {
    for (const [number, repo] of [
      [1, SHOP],
      [2, "other/tool"],
      [3, "globex/api"],
    ] as const)
      site.pr(number, { repo });
    site.pr(4, { repo: "globex/api", author: "bob", reviewRequests: [{ reviewer: "me" }] });
    expect(numbers(items((await shown({ orgs: ["acme"], repos: ["other/tool"] })).view))).toEqual([1, 2]);
  });

  it("NXT-04: Next up looks only in the repositories chosen", async () => {
    site.issue(1);
    site.issue(2, { repo: "acme/web" });
    expect(numbers((await shown({ orgs: ["acme"], nextUp: { repos: [SHOP] } })).view.unclaimed)).toEqual([1]);
  });

  it("NXT-09, NXT-04: an issue found by several sources is listed once, under each; forks aren't my repos", async () => {
    site.repo("me/tool");
    site.repo("me/fork", { isFork: true });
    site.issue(1);
    site.issue(2, { repo: "me/fork" });
    site.issue(3, { repo: "me/tool" });
    const { view } = await shown({ nextUp: { mine: true, orgs: ["acme"], repos: [SHOP] } });
    expect(view.unclaimed.map(({ number, sources }) => [number, sources])).toEqual(
      expect.arrayContaining([
        [1, ["org:acme", `repo:${SHOP}`]],
        [3, ["mine"]],
      ]),
    );
    expect(numbers(view.unclaimed)).toEqual([1, 3]);
  });

  it("NXT-08: without sources of its own, Next up looks in my Paseo projects' repos, and never in all of GitHub", async () => {
    site.issue(1);
    site.issue(2, { repo: "acme/web" });
    site.issue(3, { repo: "me/tool" });
    const { view } = await shown({}, { projects: [SHOP, "me/tool"] });
    expect([view.unclaimedFrom, numbers(view.unclaimed)]).toEqual(["projects", [1, 3]]);
    site.requests.length = 0;
    const none = await shown();
    expect([none.view.unclaimedFrom, none.view.unclaimed]).toEqual(["none", []]);
    expect(site.requests.filter((request) => searching(request, "no:assignee"))).toEqual([]);
  });

  it("NXT-04: My repos are the new account's from the first refresh", async () => {
    site.repo("me/tool");
    site.repo("someone/tool");
    site.issue(1, { repo: "me/tool" });
    site.issue(2, { repo: "someone/tool" });
    const h = await shown({ nextUp: { mine: true } });
    expect(h.view.unclaimed.map(({ repo }) => repo)).toEqual(["me/tool"]);
    site.me = "someone";
    expect((await h.refresh()).unclaimed.map(({ repo }) => repo)).toEqual(["someone/tool"]);
  });
});

describe("Next up", () => {
  const nextUp = { priority: { field: "Priority" }, effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] }, scope: { field: "Scope" } };
  const priorities = (...colors: (string | undefined)[]) => ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"].map((name, n) => ({ name, ...(colors[n] ? { color: colors[n] as "RED" } : {}) }));

  it("NXT-10: only open PRs close an issue", async () => {
    site.org("acme").fields = [{ name: "Priority", options: priorities() }];
    site.issue(1, { fields: { Priority: "🏔 P1 High" } });
    site.pr(9, { author: "alice", closes: [1] });
    site.closed(site.pr(8, { author: "bob", closes: [1] }), "bob");
    const { view } = await shown({ orgs: ["acme"], nextUp });
    expect(view.unclaimed[0]).toMatchObject({ priorityRank: 1, openPrs: [{ number: 9, author: "alice" }] });
  });

  it("NXT-10: tints priority with the org's colors, whatever the field's case, and with none where the org left them all gray", async () => {
    const acme = site.org("acme", { fields: [{ name: "priority", options: priorities(undefined, "ORANGE", undefined, "GRAY") }] });
    site.issue(1, { fields: { priority: "🏔 P1 High" } });
    site.issue(2, { fields: { priority: "🏝 P3 Low" } });
    const h = await shown({ orgs: ["acme"], nextUp });
    const colors = (view: AttentionView) => view.unclaimed.toSorted((a, b) => a.number - b.number).map((issue) => issue.priorityColor);
    expect(colors(h.view)).toEqual(["ORANGE", "GRAY"]);
    acme.fields = [{ name: "priority", options: priorities("GRAY", "GRAY", "GRAY", "GRAY") }];
    expect(colors(await h.refresh())).toEqual([undefined, undefined]);
  });

  it("NXT-10, NXT-02: ranks and tints each issue's priority by its own org, as two orgs may order and color one field differently", async () => {
    site.org("acme", { fields: [{ name: "Priority", options: priorities("RED", "RED") }] });
    // globex lists Low first, and colored nothing.
    site.org("globex", { fields: [{ name: "Priority", options: [{ name: "Low" }, { name: "🏔 P1 High" }] }] });
    site.issue(1, { fields: { Priority: "🏔 P1 High" } });
    site.issue(2, { repo: "globex/api", fields: { Priority: "Low" } });
    site.issue(3, { repo: "globex/api", fields: { Priority: "🏔 P1 High" } });
    const { view } = await shown({ orgs: ["acme", "globex"], nextUp });
    expect(Object.fromEntries(view.unclaimed.map((issue) => [issue.number, [issue.priorityRank, issue.priorityColor]]))).toEqual({
      1: [1, "RED"],
      2: [0, undefined],
      3: [1, undefined],
    });
  });

  it("NXT-12, NXT-03: an issue is on its open projects only; one cut short with none open, or not read, is on unknown ones", async () => {
    const todo = site.board("TODO", [
      { name: "Todo", color: "BLUE" },
      { name: "Done", color: "GREEN" },
    ]);
    const old = site.board("Old", [{ name: "Todo", color: "BLUE" }], { closed: true });
    const hidden = site.board("Secret", [], { hidden: true });
    const closed = Array.from({ length: 11 }, () => site.board("Old", [], { closed: true }));
    site.issue(1, { items: [{ board: todo.id, status: "Todo" }, { board: old.id, status: "Todo" }, { board: hidden.id }] });
    site.issue(3);
    site.issue(5, { items: closed.map(({ id }) => ({ board: id })) });
    const h = await shown({ orgs: ["acme"] });
    const boards = (view: AttentionView) => Object.fromEntries(view.unclaimed.map((issue) => [issue.number, [issue.projects, projectFilterIds(issue)]]));
    expect(boards(h.view)).toEqual({
      1: [[{ id: todo.id, title: "TODO", status: "Todo", color: "BLUE" }], [`status:${todo.id}:Todo`]],
      3: [[], ["noproject"]],
      5: [undefined, []],
    });
    // The board's statuses, in its order, for the filter.
    expect(h.view.projects.find(({ id }) => id === todo.id)?.statuses?.map(({ name }) => name)).toEqual(["Todo", "Done"]);
    // Without read:project, which boards each is on is unknown.
    site.scopes = ["repo", "read:org"];
    h.jump(60 * MINUTE);
    expect(Object.values(boards(await h.refresh())).map(([projects]) => projects)).toEqual([undefined, undefined, undefined]);
  });
});

describe("projects", () => {
  const boarded = () => site.issue(1, { items: [{ board: site.board("Plan").id }] });
  const titles = (view: AttentionView) => view.projects.map(({ title }) => title);

  it("NXT-12, GH-01: whether projects can be read is asked at most hourly, or when Settings asks, and shared", async () => {
    boarded();
    const h = await shown({ orgs: ["acme"] });
    const probed = () => site.requests.filter(probes).length;
    expect([titles(h.view), await h.service.projectsAccess()]).toEqual([["Plan"], expect.objectContaining({ state: "on" })]);
    expect(probed()).toBeLessThanOrEqual(1);
    h.jump(58 * MINUTE);
    await h.refresh();
    expect(probed()).toBeLessThanOrEqual(1);
    // An hour on, the token lost the scope: the next probe says so.
    site.scopes = ["repo", "read:org"];
    h.jump(MINUTE);
    await h.refresh();
    expect([probed(), (await h.service.projectsAccess()).state]).toEqual([2, "missing"]);
    site.scopes = ["repo", "read:org", "read:project"];
    expect(await Promise.all([h.service.projectsAccess(true), h.service.projectsAccess(true)])).toEqual([expect.objectContaining({ state: "on" }), expect.objectContaining({ state: "on" })]);
    expect(probed()).toBeLessThanOrEqual(3);
  });

  it("NXT-12: a probe that fails counts toward the hour, so an outage doesn't add one to every refresh", async () => {
    boarded();
    site.breaks = [{ asked: probes, whole: true, message: "Bad gateway" }];
    const h = await shown({ orgs: ["acme"] });
    expect(titles(h.view)).toEqual([]);
    site.breaks = [];
    h.jump(30 * MINUTE);
    await h.refresh();
    expect(site.requests.filter(probes).length).toBeLessThanOrEqual(1);
    expect(await h.service.projectsAccess()).toMatchObject({ state: "failed", error: "Bad gateway" });
  });

  it("NXT-12: on only when GitHub lists my projects; a partial answer, or the scope missing beside one, isn't a yes", async () => {
    site.breaks = [{ asked: probes, field: "viewer", type: "FORBIDDEN", message: SAML }];
    const h = await shown();
    const access = async () => (await h.service.projectsAccess(true)).state;
    expect(await h.service.projectsAccess()).toMatchObject({ state: "failed", error: SAML });
    site.breaks = [{ asked: probes, kept: true, type: "INSUFFICIENT_SCOPES", message: "Your token has not been granted the required scopes: ['read:project']" }];
    expect(await access()).toBe("missing");
    site.breaks = [];
    expect(await access()).toBe("on");
    // A blip after they worked leaves them on, saying what went wrong; the scope gone doesn't.
    site.breaks = [{ asked: probes, whole: true, message: "Bad gateway" }];
    expect(await h.service.projectsAccess(true)).toMatchObject({ state: "on", error: "Bad gateway" });
    site.breaks = [];
    site.scopes = ["repo"];
    expect(await access()).toBe("missing");
  });

  it("NXT-12: a search that had to go without projects turns them off until the next probe, and Settings says why", async () => {
    boarded();
    const h = await shown({ orgs: ["acme"] });
    // The scope went after the probe.
    site.scopes = ["repo", "read:org"];
    const view = await h.refresh();
    expect(numbers(view.unclaimed)).toEqual([1]);
    expect(await h.service.projectsAccess()).toMatchObject({ state: "missing", warning: expect.stringContaining("read:project") });
    const before = site.requests.length;
    await h.refresh();
    expect(site.requests.slice(before).filter((request) => asks(request, "projectItems"))).toEqual([]);
  });

  it("NXT-12: what went wrong with boards is said once each in Settings, and not after a refresh that reads them cleanly", async () => {
    const seen = site.board("Plan");
    const hidden = [site.board("A", [], { hidden: true }), site.board("B", [], { hidden: true })];
    site.issue(1, { items: [{ board: seen.id }, { board: hidden[0].id }] });
    site.issue(2, { items: [{ board: hidden[1].id }] });
    const h = await shown({ orgs: ["acme"] });
    expect(titles(h.view)).toEqual(["Plan"]);
    expect((await h.service.projectsAccess()).warning).toBe(SAML);
    for (const board of hidden) board.hidden = false;
    await h.refresh();
    expect((await h.service.projectsAccess()).warning).toBeUndefined();
  });
});

describe("History", () => {
  // Mine, merged at `when`.
  const merged = (number: number, when: string) => site.closed(site.pr(number), "me", { merged: true, when });
  const finished = (view: AttentionView) => numbers(view.history.filter(({ section }) => section === "done"));

  it("HIS-01: from midnight on the oldest week's Monday in the device's time zone, to the second", async () => {
    // A Saturday: this week's Monday 00:00 is Sunday 15:00 UTC in Tokyo, Monday 00:00 in UTC.
    expect(new Date(START).toISOString()).toBe("2026-11-14T12:00:00.000Z");
    merged(1, "2026-11-08T15:00:00Z");
    merged(2, "2026-11-08T14:59:59Z");
    merged(3, "2026-11-09T00:00:00Z");
    const h = await shown({ historyWeeks: 1 });
    expect(finished(h.view)).toEqual([3]);
    expect(finished(await h.service.get(undefined, false, "Asia/Tokyo"))).toEqual([1, 3]);
    // Three weeks back across the end of daylight saving (1 November) start at that week's own midnight.
    merged(4, "2026-10-26T07:00:00Z");
    merged(5, "2026-10-26T06:59:59Z");
    const weeks = await shown({ historyWeeks: 3 });
    expect(finished(await weeks.service.get(undefined, false, "America/Los_Angeles"))).toEqual([1, 2, 3, 4]);
  });

  it("HIS-04, HIS-07: says what kind of work each was, by its type or labels, and who closed it", async () => {
    site.closed(site.issue(1, { assignees: ["me"], type: "Bug" }), "me", { when: at(-DAY) });
    site.closed(site.issue(2, { assignees: ["me"], labels: ["enhancement"] }), "alice", { when: at(-DAY), reason: "NOT_PLANNED" });
    site.closed(site.pr(3, { labels: ["feature"] }), "me", { merged: true, when: at(-DAY) });
    const { view } = await shown();
    const done = Object.fromEntries(view.history.filter(({ section }) => section === "done").map((item) => [item.number, item]));
    expect(Object.keys(done)).toEqual(["1", "2", "3"]);
    expect(Object.values(done).map((item) => [item.number, item.work?.kind, item.closedBy, !!item.notPlanned])).toEqual([
      [1, "bug", undefined, false],
      [2, "feature", "alice", true],
      [3, "feature", undefined, false],
    ]);
  });
});

describe("Wrap up", () => {
  it("ATT-24: asks to close an issue my merged PRs close, not one they mention, while it's open and nobody's PR for it is, and not once it's closed", async () => {
    site.issue(12);
    site.issue(5);
    // Merged into a feature branch, so GitHub left it open; it only mentions #5.
    site.closed(site.pr(4, { body: "Closes #12, follow-up to #5", baseRefName: "feature" }), "me", { merged: true, when: at(-DAY) });
    const h = await shown();
    const asked = (view: AttentionView) => (view.closeAsks ?? []).map(({ number }) => number);
    expect(asked(h.view)).toEqual([12]);
    const theirs = site.pr(5, { author: "alice", closes: [12] });
    expect(asked(await h.refresh())).toEqual([]);
    site.closed(theirs, "alice");
    expect(asked(await h.refresh())).toEqual([12]);
    site.closed(
      site.issues.find(({ number }) => number === 12)!,
      "bob",
    );
    expect(asked(await h.refresh())).toEqual([]);
  });
});

describe("load on GitHub", () => {
  // An hour with an action, a refresh asked for and the schedule, on GitHub with a little of everything: how many live
  // refreshes there were, and how many requests all of it took.
  async function anHour(beside: Omit<HarnessOptions, "gitHub" | "adapters"> = {}) {
    site = gitHub();
    site.issue(900);
    site.pr(1, { body: "Closes #900", commits: [site.commit(at(-DAY), [check("build", null)])] });
    site.pr(2, { author: "bob", reviewRequests: [{ reviewer: "me" }] });
    site.issue(3, { assignees: ["me"], items: [{ board: site.board("Plan").id }] });
    site.closed(site.pr(4, { body: "Closes #900", baseRefName: "feature" }), "me", { merged: true, when: at(-DAY) });
    const h = harness({}, { ...beside, gitHub: false, adapters: (clock) => [gitHubOnGh(clock)] });
    await h.start();
    await h.service.act(`${SHOP}#1`, async () => {}, { kind: "gone" });
    await h.service.get("live");
    await h.advance(60 * MINUTE);
    return { refreshes: site.requests.filter((request) => searching(request, "is:pr", "is:open", "author:@me")).length, requests: site.requests.length };
  }

  it("GH-01: refreshes at most every 5 minutes besides the start, ⟳ and the action's follow-up, each of at most 9 searches and 9 lookups, with at most 10 for History and projects", async () => {
    const { refreshes, requests } = await anHour();
    expect(refreshes).toBeLessThanOrEqual(60 / 5 + 3);
    expect(requests).toBeLessThanOrEqual(refreshes * (9 + 9) + 10);
  });

  const OTHER = "git.example.com";
  it.each([
    ["always listed", { others: [fixtureHost(OTHER, () => START).source] }],
    ["found by its adapter", { mocks: (clock: () => number) => [fixtureHost(OTHER, clock)] }],
    ["of an adapter signed in nowhere", { mocks: (clock: () => number) => [mockHost("gitlab", OTHER, clock, { has: { login: null } })] }],
  ])("GH-01: another source, %s, costs GitHub nothing more", async (_how, beside) => {
    expect((await anHour(beside)).requests).toBeLessThanOrEqual((await anHour()).requests);
  });

  it("GH-01: lookups and boards go a batch per request", async () => {
    const boards = Array.from({ length: 120 }, (_, n) => site.board(`B${n}`));
    for (let n = 0; n < 12; n++) site.issue(100 + n, { assignees: ["me"], items: boards.slice(n * 10, n * 10 + 10).map(({ id }) => ({ board: id })) });
    const h = await shown();
    for (let n = 1; n <= 45; n++) site.assigned(site.pr(n), "bob", "bob", true, at(-MINUTE));
    const before = site.requests.length;
    await h.refresh();
    const asked = site.requests.slice(before);
    expect(h.view.projects).toHaveLength(120);
    expect(asked.filter((request) => looksUp(request, "assignee")).length).toBeLessThanOrEqual(3);
    expect(asked.filter((request) => looksUp(request, "field")).length).toBeLessThanOrEqual(3);
  });

  it("GH-01, HIS-01: History is one request when nothing it found needs looking up", async () => {
    site.closed(site.pr(1), "me", { merged: true, when: at(-DAY) });
    const h = await shown();
    const before = site.requests.length;
    await h.refresh("history");
    expect(site.requests.length - before).toBeLessThanOrEqual(1);
  });
});
