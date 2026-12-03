import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { check, gitHub } from "../server/github/fake";
import { type MockHas, mockAdapter, mockHost } from "../server/mock/source";
import { paseoCli } from "../server/test-harness";
import { themeName } from "../shared/feedback";
import { prefillRepo } from "../shared/new-issue";
import { changeModel, issueModel, personAt } from "../shared/test-builders";
import { feedbackStart, newIssueStart } from "./starts";
import { type App, type AppOptions, app, card, nextUp } from "./test-app";

// What a session started from the screen is told, and with which agent: the prompt Paseo got for each action, a new issue
// and feedback [SES-04, ISS-01, FB-01, SAFE-01].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawn: (command: string, args: string[], options: object) => (command === "gh" ? site.spawn(args) : real.spawn(command, args, options)) };
});

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const started = (a: App) => a.paseo.agents.at(-1)!;
// What the session `kind` started on card #`number` is told, once its spinner stops.
async function told(a: App, number: number, kind: "review" | "fix" | "address" | "rebase" | "start") {
  await a.listSessions();
  const item = card(a.view(), number);
  if (item) await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).act(item, kind));
  else
    await a.tap(() =>
      a.actions.issueActions.onStart(
        nextUp(a.view()).find((issue) => issue.number === number)!,
        false,
      ),
    );
  expect(a.errors()).toEqual([]);
  return started(a).prompt!;
}

// The stack #7 (feature) → #8 (next) of mine, behind main.
function stack() {
  site.pr(7, { title: "Split invoices", headRefName: "feature", behind: 2, mergeable: "CONFLICTING" });
  site.pr(8, { headRefName: "next", baseRefName: "feature" });
}

describe("an action's session", () => {
  it("SES-04: Fix CI is told the PR and its failing log, with nothing left unfilled", async () => {
    const run = site.run("acme/shop", "Error: expected 2, got 3");
    site.pr(5, { commits: [site.commit(undefined, [check("lint", "FAILURE", { run: run.id })])] });
    const prompt = await told(await app(), 5, "fix");
    expect(prompt).toContain("acme/shop#5");
    expect(prompt).toContain("Error: expected 2, got 3");
    expect(prompt).not.toContain("{{");
  });

  it("UPS-05, UPS-06, ATT-04: Rebase of a stack goes bottom first, pushes a clean result itself, and after resolving conflicts only when I reply push", async () => {
    stack();
    const prompt = await told(await app(), 7, "rebase");
    expect(prompt).toContain("#7 → #8");
    expect(prompt).toMatch(/no conflicts, push .*--force-with-lease/);
    expect(prompt).toContain('reply "push"');
  });

  it("SAFE-01: Review never posts to GitHub; Address doesn't reply there, and commits without pushing", async () => {
    site.pr(9, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    site.pr(10, { decision: "CHANGES_REQUESTED", reviews: [site.review("bob", "CHANGES_REQUESTED")] });
    const a = await app();
    expect(await told(a, 9, "review")).toContain("Do not post anything to GitHub.");
    const address = await told(a, 10, "address");
    expect(address).toContain("Do not reply on GitHub.");
    expect(address).toContain("Commit, but don't push.");
  });

  it("ATT-04: Review of others' stack checks out its top and reviews only the PRs asking for me; my Rebase lists only my branches", async () => {
    site.pr(6, { author: "bob", headRefName: "theirs", reviewRequests: [{ reviewer: "me" }] });
    site.pr(7, { headRefName: "feature", baseRefName: "theirs", behind: 1, mergeable: "CONFLICTING" });
    site.pr(8, { headRefName: "next", baseRefName: "feature" });
    const a = await app();
    expect(await told(a, 6, "review")).toContain("Review the pull requests #6 in acme/shop, part of the stack #6 → #7 → #8");
    expect(a.paseo.workspaces.at(-1)?.source).toMatchObject({ checkoutSource: { number: 8 } });
    // The stack's one card offers my Rebase too.
    expect(await told(a, 6, "rebase")).toContain("Stack, bottom first: #7 → #8\n");
    expect(a.paseo.workspaces.at(-1)?.source).toMatchObject({ checkoutSource: { number: 7 } });
  });

  it("SES-04: a template in config.json replaces the built-in one, in the provider's words, and leaves what it doesn't know as written", async () => {
    stack();
    const fix = "{{Change}} {{repo}}{{sigil}}{{number}} on {{head}} into {{base}}, {{aPr}} on {{provider}} ({{pr}}, {{changes}}): {{title}} {{url}} {{stack}} {{review}} {{mine}}";
    const prompt = await told(await app({ config: { prompts: { rebase: fix } } }), 7, "rebase");
    expect(prompt).toBe("Pull request acme/shop#7 on feature into main, a PR on GitHub (PR, pull requests): Split invoices https://github.com/acme/shop/pull/7 #7 → #8 #7, #8 {{mine}}");
  });

  it("ATT-03: Start on a GitHub issue asks for no branch name of its own", async () => {
    site.issue(11, { assignees: ["me"] });
    expect(await told(await app(), 11, "start")).not.toMatch(/Name the branch/);
  });
});

describe("review asked for again", () => {
  // Reviewed by me at the commit "old", and asked again since.
  const before = () => ({ reviews: [site.review("me", "COMMENTED", "2026-11-10T00:00:00Z", { commit: "old" })], reviewRequests: [{ reviewer: "me" }] });

  it("REV-02: the built-in Review looks at what changed since, from the commit I reviewed, and how my earlier comments were taken up, posting nothing", async () => {
    site.pr(9, { author: "alice", ...before() });
    const prompt = await told(await app(), 9, "review");
    expect(prompt).toContain("what changed since your last review");
    expect(prompt).toContain("Your earlier comments, each: addressed, partly, or not");
    expect(prompt).toContain("`git diff old..");
    expect(prompt).toContain("Do not post anything to GitHub.");
  });

  it("REV-02: a first review isn't told of a last one", async () => {
    site.pr(9, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    expect(await told(await app(), 9, "review")).not.toContain("since your last review");
  });

  it("REV-02, SES-04: a review template in config.json still applies, with what changed as its context", async () => {
    site.pr(9, { author: "alice", ...before() });
    expect(await told(await app({ config: { prompts: { review: "Look at {{repo}}#{{number}}. {{context}}" } } }), 9, "review")).toMatch(/^Look at acme\/shop#9\. .*`git diff old\.\./s);
  });

  it("REV-02, ATT-04: a stack asked again says so, and still reviews only the PRs asking for it", async () => {
    site.pr(5, { author: "bob", headRefName: "a", ...before() });
    site.pr(6, { author: "bob", headRefName: "b", baseRefName: "a", reviewRequests: [{ reviewer: "me" }] });
    site.pr(7, { author: "bob", headRefName: "c", baseRefName: "b" });
    const prompt = await told(await app(), 5, "review");
    expect(prompt).toContain("You reviewed some of them before");
    expect(prompt).toContain("Review only #5, #6; the rest of the stack is context.");
  });
});

describe("on another host", () => {
  const HOST = "git.example.com";
  const REPO = `${HOST}/group/sub/app`;
  const url = (sigil: string, number: number) => `https://${REPO}/-/${sigil === "!" ? "merge_requests" : "issues"}/${number}`;
  const gitLab = (has: Partial<MockHas>): AppOptions => ({
    adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", HOST, Date.now, { has })] })],
    projects: ["acme/shop", REPO],
  });

  it.each([
    ["fix", { checks: "failing" as const }],
    ["rebase", { conflicts: true }],
    ["address", { decision: "changes_requested" as const }],
  ] as const)("SES-04: %s on a merge request speaks of merge requests, as GitLab does", async (kind, fields) => {
    const me = personAt("me", HOST);
    const a = await app(gitLab({ login: "me", live: { mine: [changeModel(`${REPO}!7`, me, { url: url("!", 7), decision: "undecided", ...fields })] } }));
    const prompt = await told(a, 7, kind);
    expect(prompt).toMatch(/[Mm]erge requests? .*!7\b/);
    expect(prompt).not.toMatch(/GitHub|pull request|\bPRs?\b|#7|\{\{/i);
  });

  it("SES-04: Review of a merge request, and Start on a GitLab issue, are in GitLab's words", async () => {
    const a = await app(
      gitLab({
        login: "me",
        live: {
          reviews: [changeModel(`${REPO}!7`, personAt("alice", HOST), { url: url("!", 7), requested: [personAt("me", HOST)] })],
          assigned: [issueModel(`${REPO}#9`, { url: url("#", 9) })],
        },
      }),
    );
    const review = await told(a, 7, "review");
    expect(review).toContain("Do not post anything to GitLab.");
    expect(review).not.toMatch(/GitHub|pull request|\bPRs?\b|\{\{/i);
    const start = await told(a, 9, "start");
    expect(start).toContain(`${REPO}#9`);
    expect(start).not.toMatch(/GitHub|pull request|\bPRs?\b|!9|\{\{/i);
  });

  it("ATT-03: Start on a Jira issue asks for its key in the branch and the title, so what's made for it is linked", async () => {
    const jira = mockHost("jira", "acme.atlassian.net", Date.now, { has: { login: "me", live: { assigned: [issueModel("acme.atlassian.net/OPS-87")] } } });
    const a = await app({ adapters: [mockAdapter("jira", Date.now, { hosts: [jira] })], config: { codeRepos: { "acme.atlassian.net/OPS": "acme/shop" } } });
    expect(await told(a, 87, "start")).toMatch(/branch after OPS-87\b.*title .*with it/);
  });
});

describe("the agent a session gets", () => {
  const review = async (options: AppOptions = {}, set: (a: App) => void = () => {}) => {
    site.pr(9, { author: "alice", reviewRequests: [{ reviewer: "me" }] });
    const a = await app(options);
    set(a);
    await a.listSessions();
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).act(card(a.view(), 9)!, "review"));
    return { a, agent: a.paseo.agents.at(-1)?.config, title: a.paseo.agents.at(-1)?.title };
  };

  it("SES-06, SES-09: without a profile, the first ready provider's default model, skipping one listing none; named as a review", async () => {
    const { agent, title } = await review({}, (a) =>
      a.paseo.providers.splice(
        0,
        1,
        { provider: "claude", label: "Claude", status: "loading", enabled: true, models: [{ id: "opus" }] },
        { provider: "gemini", label: "Gemini", status: "ready", enabled: true, models: [] },
        { provider: "codex", label: "Codex", status: "ready", enabled: false, models: [{ id: "gpt-4" }] },
        { provider: "codex2", label: "Codex", status: "ready", enabled: true, models: [{ id: "gpt-5" }, { id: "gpt-5-pro", isDefault: true }] },
      ),
    );
    expect(agent).toMatchObject({ provider: "codex2/gpt-5-pro" });
    expect(title).toBe("Review PR 9: PR 9");
  });

  it("SES-09: work on my own PRs and issues is named by them alone, within 120 characters", async () => {
    site.pr(5, { title: "x".repeat(200), commits: [site.commit(undefined, [check("lint", "FAILURE")])] });
    site.issue(11, { title: "Customers forget unpaid invoices", assignees: ["me"] });
    const a = await app();
    await told(a, 5, "fix");
    expect(started(a).title).toBe(`PR 5: ${"x".repeat(114)}`);
    await told(a, 11, "start");
    expect(started(a).title).toBe("Issue 11: Customers forget unpaid invoices");
  });

  it("SES-06: with no provider ready, it says so and starts nothing", async () => {
    const { a } = await review({}, (a) => void (a.paseo.providers.length = 0));
    expect([a.errors(), a.paseo.agents]).toEqual([["Starting the session failed: No agent provider is ready on this host."], []]);
  });

  it("SES-01: the profile config.json names for the action, with its provider's default model unless it names one, or Paseo's when that provider isn't ready", async () => {
    const profiles = (a: App) =>
      a.paseo.profiles.push(
        { id: "p1", name: "Review", provider: "claude", modeId: "plan" },
        { id: "p2", name: "Deep", provider: "claude", model: "sonnet" },
        { id: "p3", name: "Gem", provider: "gemini" },
      );
    expect((await review({ config: { profiles: { review: "Review" } } }, profiles)).agent).toMatchObject({ provider: "claude/opus", modeId: "plan" });
    expect((await review({ config: { profiles: { default: "Deep" } } }, profiles)).agent).toMatchObject({ provider: "claude/sonnet" });
    expect((await review({ config: { profiles: { review: "Gem" } } }, profiles)).agent).toMatchObject({ provider: "gemini" });
  });
});

describe("New issue", () => {
  const sheet = (a: App, fields: Partial<Parameters<typeof newIssueStart>[2]> = {}) =>
    newIssueStart(a.paseo.api as never, a.calls, {
      view: a.view(),
      repo: "acme/shop",
      codeRepo: "acme/shop",
      checkout: { repo: "acme/shop", projectId: "project-acme/shop", rootPath: "/src/acme/shop" },
      message: "Export fails\non empty months",
      profile: null,
      request: {},
      from: null,
      withContext: true,
      ...fields,
    });
  const filed = async (a: App, fields: Partial<Parameters<typeof newIssueStart>[2]> = {}) => {
    expect(await a.actions.startElsewhere(sheet(a, fields))).toBe(true);
    return { prompt: started(a).prompt!, title: started(a).title! };
  };

  const offered = async (options: AppOptions) => (await app(options)).view().newIssue.repos;

  it("ISS-01: offers the chosen repositories, my projects and shown items under a chosen org, once each, sorted; not an org a name merely starts", async () => {
    site.pr(1, { repo: "acme/web" });
    site.pr(2);
    const config = { orgs: ["acme"], repos: ["solo/tool"], nextUp: { repos: ["Acme/Web"] } };
    expect(await offered({ config, projects: ["acme/api", "other/thing", "acmeish/app"] })).toEqual(["acme/api", "acme/shop", "Acme/Web", "solo/tool"]);
  });

  it("ISS-01: covers all my projects when nothing is chosen, and my own account's when Next up looks in my repos", async () => {
    expect(await offered({ projects: ["b/two", "a/one"] })).toEqual(["a/one", "b/two"]);
    expect(await offered({ config: { nextUp: { mine: true } }, projects: ["me/dots", "acme/api"] })).toEqual(["me/dots"]);
  });

  it("ISS-01: the sheet starts on the workspace's repository, then Next up's, then the last one used, skipping one it doesn't cover", async () => {
    const a = await app({ config: { repos: ["acme/api", "acme/web", "solo/tool"] } });
    const starts = (from: { workspace?: string; nextUp?: string }) => prefillRepo(a.view().newIssue.repos, { ...from, last: a.view().newIssue.repo });
    expect(starts({ workspace: "stranger/repo" })).toBeNull();
    await a.actions.startElsewhere(sheet(a, { repo: "solo/tool" }));
    expect([starts({ workspace: "ACME/web", nextUp: "acme/api" }), starts({ workspace: "stranger/repo", nextUp: "acme/api" }), starts({})]).toEqual(["acme/web", "acme/api", "solo/tool"]);
    expect(prefillRepo(await offered({ config: { repos: ["only/one"] }, projects: [] }), {})).toBe("only/one");
  });

  it("ISS-01, ISS-02, SAFE-01: starts from my words, quoted, in my checkout, changing nothing there; follows the repository's ways, and posts only once I approve", async () => {
    const { prompt } = await filed(await app());
    expect(prompt).toContain("> Export fails\n> on empty months");
    expect(prompt).toContain("You are in my checkout of acme/shop at /src/acme/shop.");
    expect(prompt).toContain("change nothing");
    for (const said of [
      ".github/ISSUE_TEMPLATE/` in the checkout",
      "gh label list --repo acme/shop",
      "issueTypes",
      "File anyway / Comment there instead / Cancel",
      "Post it / Change something / Cancel",
    ])
      expect(prompt).toContain(said);
    expect(prompt).not.toContain("{{");
  });

  it("ISS-01: archives only its own agent, by the title it's started with, never my checkout's workspace", async () => {
    const { prompt, title } = await filed(await app());
    expect(prompt).toContain(`the one agent titled exactly "${title}"`);
    expect(prompt).toContain("more than one has that title, archive nothing");
    expect(prompt).toContain("never the workspace");
  });

  it("ISS-01: says where the code lives when it's kept apart from the issues, and takes the issues' templates, not the checkout's", async () => {
    const { prompt } = await filed(await app(), { repo: "acme/issues" });
    expect(prompt).toContain("checkout of acme/shop at /src/acme/shop, where acme/issues's code lives");
    expect(prompt).toContain("`gh api repos/acme/issues/contents/.github/ISSUE_TEMPLATE`; not the checkout's");
  });

  it("ISS-01: brings the last few things said in the session I came from, cut short, when I let it", async () => {
    const a = await app();
    const from = a.paseo.finished("acme/shop#1");
    a.paseo.agents.find((agent) => agent.id === from)!.timeline = [
      { item: { type: "user_message", text: "an opening word" } },
      { item: { type: "user_message", text: "why\ntwice?" } },
      { item: { type: "tool_call" } },
      { item: { type: "reasoning", text: "hidden" } },
      { item: { type: "assistant_message", text: "a race" } },
      { item: { type: "user_message", text: "  " } },
      { item: { type: "user_message", text: "and?" } },
      { item: { type: "assistant_message", text: "x".repeat(900) } },
    ];
    const workspace = { projectId: "project-acme/shop", name: "shop", directory: "/src/acme/shop", branch: "fix-login" };
    const { prompt } = await filed(a, { request: { agentId: from }, from: workspace });
    expect(prompt).toContain('I started this from the Paseo session "On acme/shop#1" in shop on branch fix-login.');
    expect(prompt).toContain(`> **Me:** why\n> twice?\n>\n> **Agent:** a race\n>\n> **Me:** and?\n>\n> **Agent:** ${"x".repeat(800)}…`);
    expect(prompt).not.toContain("an opening word");
    expect(prompt).toContain("nothing private");
    expect((await filed(a, { request: { agentId: from }, from: workspace, withContext: false })).prompt).not.toContain("I started this from");
  });

  it("ISS-01, ISS-02, SAFE-01: on GitLab it's the host's project, templates and tools, with the draft approved all the same", async () => {
    const REPO = "git.example.com/acme/sub/web";
    const a = await app({ adapters: [mockAdapter("gitlab", Date.now, { hosts: [mockHost("gitlab", "git.example.com", Date.now, { has: { login: "me" } })] })] });
    const checkout = { repo: REPO, projectId: "p", rootPath: "/src/web" };
    const { prompt } = await filed(a, { repo: REPO, codeRepo: REPO, checkout });
    for (const said of [
      "GitLab at git.example.com",
      `glab issue list -R https://${REPO}`,
      ".gitlab/issue_templates/",
      `glab issue create -R https://${REPO}`,
      "File anyway / Comment there instead / Cancel",
      "Post it / Change something / Cancel",
    ])
      expect(prompt).toContain(said);
    expect(prompt).not.toMatch(/GitHub|`gh |\{\{/);
    expect((await filed(a, { repo: REPO, codeRepo: "acme/shop" })).prompt).toContain("projects/acme%2Fsub%2Fweb/templates/issues`; not the checkout's");
  });
});

describe("feedback", () => {
  const screen = { device: "phone" as const, platform: "ios", theme: themeName("#101014"), tab: "waiting" as const, refreshError: null as string | null };
  const sent = async (a: App, kind: "problem" | "idea", fields: Partial<typeof screen> = {}) => {
    const make = feedbackStart(a.paseo.api as never, a.calls, { kind, title: "Feedback", screen: { ...screen, ...fields }, message: "Waiting shows a PR\nthat I merged", config: a.view().config });
    expect(await a.actions.startElsewhere(make)).toBe(true);
    return started(a).prompt!;
  };

  it("FB-01: starts from my words, quoted, with the device, theme and tab, and a failed refresh", async () => {
    const a = await app();
    site.down = { stdout: "", stderr: "gh: not logged in", code: 1 };
    await a.refresh();
    const prompt = await sent(a, "problem", { refreshError: a.view().feeds.live.error });
    expect(prompt).toContain("> Waiting shows a PR\n> that I merged");
    expect(prompt).toMatch(/Attention Span .*, phone \(ios\), dark theme, opened from the waiting tab, the last refresh failed: gh: not logged in\./);
    expect(await sent(a, "idea", { theme: themeName("#fafafa") })).toContain("light theme");
  });

  it.each([
    "GraphQL: Could not resolve to a Repository with the name 'acme/shop'. (repository)",
    "git.example.com: GitHub left something out of acme/shop#1, acme/shop#2.",
    'Can\'t read /home/acme/shop/config.json: `acme` "shop"',
  ])("FB-01: says what kind of problem a failed refresh had, never whose repository, host or file: %s", async (error) => {
    const a = await app();
    site.down = { stdout: "", stderr: error, code: 1 };
    await a.refresh();
    const prompt = await sent(a, "problem", { refreshError: a.view().feeds.live.error });
    expect(prompt).toContain("the last refresh failed:");
    expect(prompt.replaceAll("andrioid/", "")).not.toMatch(/\bacme|shop\b|example\.com/);
  });

  it("FB-01: posts only after approval, keeping private details out, with each kind's own checklist", async () => {
    const a = await app();
    const problem = await sent(a, "problem");
    const idea = await sent(a, "idea");
    for (const prompt of [problem, idea])
      for (const said of ["Post it / Change something / Cancel", 'post only after they reply "post"', "Nothing from them goes in the post"]) expect(prompt).toContain(said);
    expect([problem.includes("Wrong list"), problem.includes("Proposed requirement"), idea.includes("Proposed requirement")]).toEqual([true, false, true]);
  });

  it("FB-01: reads the plugin's source where Paseo installed it, else from GitHub, and closes by archiving its own workspace", async () => {
    const a = await app();
    expect(await sent(a, "idea")).toContain("gh api repos/andrioid/paseo-attention-span/contents/<path>");
    await paseoCli(a.server.dir);
    const prompt = await sent(a, "idea");
    expect(prompt).toContain(`The plugin's installed source is at ${a.server.dir}/paseo-home/attention-span`);
    expect(prompt).toContain("archive its workspace with Paseo's archive_workspace tool");
  });
});
