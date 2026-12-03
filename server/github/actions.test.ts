import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Item, Target } from "../../shared/attention";
import type { SessionKind } from "../../shared/config";
import { GITHUB_HOST } from "../../shared/identity";
import { contextText } from "../session-context";
import { check, gitHub, type PullRequest, SHOP } from "./fake";
import { gitHubOnGh } from "./source";
import type { Source } from "../source";
import { at, harness, MINUTE, now } from "../test-harness";

// What's done on GitHub, and what's asked of it on demand, from the app's request to what it leaves on GitHub or says.

let site = gitHub();
vi.mock("node:child_process", async (original) => ({ ...(await original<object>()), spawn: (_command: string, args: string[]) => site.spawn(args) }));

const DAY = 24 * 60 * MINUTE;

async function shown(config: Record<string, unknown> = {}) {
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: (clock) => [gitHubOnGh(clock)] });
  await h.start();
  // GitHub's source does everything.
  const github = h.service.sourceAt(GITHUB_HOST) as Required<Source>;
  return { ...h, github, view: await now(h.service), refresh: () => (h.jump(MINUTE), h.service.get("live")) };
}
const items = (view: AttentionView): Item[] => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
const card = (view: AttentionView, number: number) => items(view).find((item) => item.number === number)!;
const pull = (number: number) => site.prs.find((one) => one.number === number)!;
const issue = (number: number) => site.issues.find((one) => one.number === number)!;

beforeEach(() => {
  site = gitHub();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("pull requests", () => {
  it("PRS-04: Merge goes in at the head I saw, by the repo's method", async () => {
    site.repo(SHOP, { squashMergeAllowed: false, mergeCommitAllowed: true });
    site.pr(1, { decision: "APPROVED" });
    const { github, view } = await shown();
    await github.merge(card(view, 1).target);
    expect([pull(1).state, pull(1).mergedBy, pull(1).mergedWith]).toEqual(["MERGED", "me", "MERGE"]);
  });

  it("PRS-04: a head pushed since I looked isn't merged, and the tap says so", async () => {
    site.pr(1, { decision: "APPROVED" });
    const { github, view } = await shown();
    pull(1).commits.push(site.commit(at(0)));
    await expect(github.merge(card(view, 1).target)).rejects.toThrow(/Head branch was modified/);
    expect(pull(1).state).toBe("OPEN");
  });

  it("PRS-10: auto-merge goes on at the head I saw, by the repo's method, and off again", async () => {
    site.repo(SHOP, { autoMergeAllowed: true });
    site.pr(1, { decision: "APPROVED", commits: [site.commit(at(-DAY), [check("build", null)])] });
    const { github, view } = await shown();
    await github.setAutoMerge(card(view, 1).target, true);
    expect(pull(1).autoMerge).toMatchObject({ method: "SQUASH" });
    await github.setAutoMerge(card(view, 1).target, false);
    expect(pull(1).autoMerge).toBeNull();
  });

  it("UPS-03: Update branch brings it up to its base, unless it moved since", async () => {
    site.pr(1, { behind: 3 });
    const { github, view, refresh } = await shown();
    await github.updateBranch(card(view, 1).target);
    expect(pull(1).behind).toBe(0);
    pull(1).behind = 2;
    await expect(github.updateBranch(card(view, 1).target)).rejects.toThrow();
    expect(card(await refresh(), 1).chips.map(({ text }) => text)).toContain("2 behind main");
  });

  it("PRS-07: closing a stale draft says why only when I wrote why", async () => {
    site.pr(1, { isDraft: true, updatedAt: at(-90 * DAY) });
    site.pr(2, { isDraft: true, updatedAt: at(-90 * DAY) });
    const { github, view } = await shown();
    await github.close(card(view, 1).target, "  Superseded by #3  ");
    await github.close(card(view, 2).target, " ");
    expect([pull(1).state, pull(1).comments.map(({ author, body }) => `${author}: ${body}`)]).toEqual(["CLOSED", ["me: Superseded by #3"]]);
    expect([pull(2).state, pull(2).comments]).toEqual(["CLOSED", []]);
  });

  it("PRS-11: Ready for review, and back to draft for Undo", async () => {
    site.pr(1, { isDraft: true });
    const { github, view } = await shown();
    await github.setReady(card(view, 1).target, true);
    expect(pull(1).isDraft).toBe(false);
    await github.setReady(card(view, 1).target, false);
    expect(pull(1).isDraft).toBe(true);
  });

  it("PRS-12, ATT-14: asks people and teams to review, keeping who's asked, and withdraws them for Undo", async () => {
    site.org("acme").teams.frontend = ["carol"];
    site.pr(1, { reviewRequests: [{ reviewer: "bob" }] });
    const { github, view } = await shown();
    const { target } = card(view, 1);
    await github.requestReviewers(target, ["dave", "acme/frontend"], true);
    expect(pull(1).reviewRequests.map(({ reviewer }) => reviewer)).toEqual(["bob", "dave", "acme/frontend"]);
    await github.requestReviewers(target, ["dave"], false);
    expect(pull(1).reviewRequests.map(({ reviewer }) => reviewer)).toEqual(["bob", "acme/frontend"]);
    await expect(github.requestReviewers(target, ["mallory"], true)).rejects.toThrow(/collaborators/);
  });

  it("PRS-12: the picker suggests GitHub's picks but me, the repo's teams, and says why teams are missing", async () => {
    site.org("acme").teams = { frontend: ["carol"], backend: ["dave"] };
    site.pr(1, { suggested: ["me", "alice"] });
    const h = await shown();
    const recent = [{ login: "bob", team: false }];
    const choices = await h.github.reviewerChoices(card(h.view, 1).target, recent, "me");
    expect(choices).toMatchObject({ suggested: [{ login: "alice", team: false }], recent, teams: [{ login: "acme/frontend" }, { login: "acme/backend" }] });
    site.scopes = ["repo"];
    expect(await h.github.reviewerChoices(card(h.view, 1).target, recent, "me")).toMatchObject({ teams: [], teamsNote: expect.stringContaining("read:org") });
  });
});

describe("issues", () => {
  // An issue nobody has, in Next up.
  const unclaimed = async () => {
    site.issue(12);
    const h = await shown({ orgs: ["acme"] });
    const found = h.view.unclaimed.find(({ number }) => number === 12)!;
    const target: Target = { kind: "issue", repo: found.repo, number: found.number, title: found.title, url: found.url };
    return { ...h, target };
  };

  it("NXT-05, NXT-07: Claim assigns me, and Unclaim hands it back", async () => {
    const { github, target } = await unclaimed();
    await github.claim(target);
    expect(issue(12).assignees).toEqual(["me"]);
    await github.unclaim(target);
    expect(issue(12).assignees).toEqual([]);
  });

  it("NXT-11: Close closes it as not planned or completed, with my words if I wrote any; Undo reopens it, the words stay", async () => {
    const { github, target } = await unclaimed();
    await github.closeIssue(target, "not_planned", " Out of scope ");
    expect([issue(12).state, issue(12).stateReason, issue(12).comments.map(({ body }) => body)]).toEqual(["CLOSED", "NOT_PLANNED", ["Out of scope"]]);
    await github.reopenIssue(target);
    expect([issue(12).state, issue(12).comments.length]).toEqual(["OPEN", 1]);
    await github.closeIssue(target, "completed");
    expect(issue(12).stateReason).toBe("COMPLETED");
  });
});

describe("👍", () => {
  it("MEN-07: 👍 on the comments I picked clears them as mentions; Undo takes it back", async () => {
    site.issue(80, { comments: [site.comment("alice", "@me can you check this?", at(-DAY)), site.comment("alice", "@me and this?", at(-DAY))] });
    const h = await shown();
    const ids = card(h.view, 80).person!.comments!.map(({ id }) => String(id));
    await h.github.react(ids, true);
    expect(items(await h.refresh()).map(({ number }) => number)).not.toContain(80);
    await h.github.react([ids[0]], false);
    expect(issue(80).comments.map(({ reactions }) => reactions.length)).toEqual([0, 1]);
    expect(items(await h.refresh()).map(({ number }) => number)).toContain(80);
  });
});

describe("the sheet", () => {
  it("ATT-06, PRS-09: an issue's card: its PR's size, the PRs that close it, and their failing checks with the run to rerun", async () => {
    const run = site.run();
    site.issue(50, { title: "Export" });
    site.pr(1, {
      closes: [50],
      size: { additions: 30, deletions: 4, changedFiles: 3 },
      commits: [site.commit(at(-DAY), [check("test", "FAILURE", { run: run.id }), check("deploy", null, { kind: "StatusContext", state: "FAILURE" })])],
    });
    const h = await shown();
    const { target } = card(h.view, 50);
    const details = await h.github.itemDetails({ kind: "issue", repo: SHOP, number: 50 }, target, true);
    expect(details).toMatchObject({
      size: { additions: 30, deletions: 4, files: 3 },
      linked: [{ number: 1, title: "PR 1", state: "OPEN" }],
      failing: [
        {
          pr: 1,
          checks: [
            { name: "test", rerunnable: true },
            { name: "deploy", rerunnable: false },
          ],
          runs: [{ id: run.id, attempt: 1 }],
        },
      ],
    });
    // Rerun reruns only the failed jobs of that run.
    await h.github.rerunFailed(target, details.failing);
    expect([run.attempt, site.head(pull(1)).checks.map(({ conclusion }) => conclusion)]).toEqual([2, [null, null]]);
  });

  it("ATT-06: an issue's open PRs only; a PR's issues", async () => {
    site.issue(50);
    site.pr(1, { author: "alice", closes: [50] });
    site.closed(site.pr(2, { author: "bob", closes: [50] }), "bob");
    const h = await shown();
    const details = await h.github.itemDetails({ kind: "issue", repo: SHOP, number: 50 }, undefined, false);
    expect(details.linked.map(({ number }) => number)).toEqual([1]);
    // A PR's are the issues it closes.
    expect((await h.github.itemDetails({ kind: "pr", repo: SHOP, number: 2 }, undefined, false)).linked).toMatchObject([{ number: 50, state: "OPEN" }]);
  });
});

describe("Settings", () => {
  it("SRC-02: an org or repo is checked before it's saved, keeping GitHub's exact name", async () => {
    site.user("alice");
    const { github } = await shown();
    const { checkCoverage } = github;
    expect(await checkCoverage("repo", " https://github.com/ACME/Shop/ ")).toEqual({ name: SHOP, error: null });
    expect(await checkCoverage("org", "Acme")).toEqual({ name: "acme", error: null });
    expect((await checkCoverage("repo", "acme/shpo")).error).toMatch(/acme\/shpo wasn't found/);
    expect((await checkCoverage("repo", "shop")).error).toMatch(/owner\/name/);
    expect((await checkCoverage("org", "acme/shop")).error).toMatch(/organization's name/);
    expect((await checkCoverage("org", "alice")).error).toMatch(/alice is a person/);
  });

  it("NXT-04: only the orgs I belong to can be picked", async () => {
    site.org("globex");
    site.org("initech", { members: ["bob"] });
    expect(await (await shown()).github.myOrgs()).toEqual(["acme", "globex"]);
  });

  it("NXT-04: the fields offered are every org's single-select ones, merged by name, first spelling kept, sorted", async () => {
    site.org("acme", {
      fields: [
        { name: "Priority", options: [{ name: "P0" }, { name: "P1" }] },
        { name: "Effort", options: [{ name: "S" }] },
      ],
    });
    site.org("globex", { fields: [{ name: "priority", options: [{ name: "High" }] }] });
    const h = await shown({ orgs: ["acme", "globex"], repos: ["me/tool"] });
    expect(await h.service.issueFields(GITHUB_HOST)).toEqual([
      { name: "Effort", options: ["S"], orgs: ["acme"] },
      { name: "Priority", options: ["P0", "P1"], orgs: ["acme", "globex"] },
    ]);
  });
});

describe("a session's context", () => {
  const context = async (h: Awaited<ReturnType<typeof shown>>, kind: SessionKind, target: Target) => contextText(await h.github.sessionContext(kind, target));
  // Someone else's issue that mentions me, and what Start knows of it.
  const mentioned = async (body: string, comments: string[] = []) => {
    site.issue(35, { body, comments: [...comments.map((said, n) => site.comment(`u${n}`, said, at(-DAY))), site.comment("alice", "@me thoughts?", at(-MINUTE))] });
    const h = await shown();
    return { h, target: card(h.view, 35).target };
  };

  it("SES-04: Start sends the whole description, however long", async () => {
    const body = `${"word ".repeat(1500)}\nRecording: https://jam.dev/c/13189e9c`;
    const { h, target } = await mentioned(body);
    expect(await context(h, "start", target)).toMatch(new RegExp(`^Description:\\n${body.trim().replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n`));
  });

  it("SES-04: shows the last five comments, saying where the rest are, and nothing of older ones where there are none", async () => {
    const { h, target } = await mentioned("Body", ["c1", "c2", "c3", "c4", "c5", "c6"]);
    const said = await context(h, "start", target);
    expect(said).toContain(`Showing the last 5 of 7 comments; the rest are at ${target.url}`);
    expect(said).not.toContain("c1");
    expect(said).toContain("@u5: c6");
    site.issues = [];
    const few = await mentioned("Body", ["c1"]);
    expect(await context(few.h, "start", few.target)).toBe("Description:\nBody\n\nRecent comments:\n@u0: c1\n\n@alice: @me thoughts?");
  });

  it("SES-04: a long comment is cut, listing every link from the cut part once, whole", async () => {
    const links = [
      "https://en.wikipedia.org/wiki/Function_(mathematics)",
      "https://example.com/file_",
      "HTTPS://jam.dev/c/123",
      "https://md.example/a",
      "https://angle.example/b",
      "https://bold.example/c",
      "https://em.example/d",
      "https://code.example/e",
    ];
    const long = `${"a".repeat(700)} https://kept.example/x ${"a".repeat(60)} https://jam.dev/c/13189e9c-f95e. ${links[0]}, ${links[1]} and ${links[2]}. [md](${links[3]}) <${links[4]}> **${links[5]}** _${links[6]}_ \`${links[7]}\` (https://jam.dev/c/13189e9c-f95e)`;
    const { h, target } = await mentioned("Body", [long]);
    const said = await context(h, "start", target);
    expect(said).toContain(`@u0: ${long.slice(0, 800)}\n…(truncated)\nLinks in the cut part:\n${["https://jam.dev/c/13189e9c-f95e", ...links].map((url) => `- ${url}`).join("\n")}\n\n`);
    expect(said).not.toContain("- https://kept.example/x");
  });

  it("ATT-04: Review of a stack links each PR asking for review instead of quoting it, asking GitHub nothing more", async () => {
    site.pr(5, { headRefName: "a" });
    site.pr(6, { author: "bob", headRefName: "b", baseRefName: "a", reviewRequests: [{ reviewer: "me" }] });
    const h = await shown();
    const stacked = items(h.view).find(({ target }) => (target.stack?.length ?? 0) > 1)!;
    const before = site.requests.length;
    expect(await context(h, "review", stacked.target)).toBe(`Stack, bottom first:\n- #5: a (on main), mine\n- #6: b (on a), review requested: https://github.com/${SHOP}/pull/6`);
    expect(site.requests.length).toBe(before);
  });

  it("PRS-09: Fix gives the failing checks and their failed logs", async () => {
    const run = site.run(SHOP, "FAIL src/cart.test.ts\nexpected 2, got 3");
    site.pr(1, { commits: [site.commit(at(-DAY), [check("test", "FAILURE", { run: run.id }), check("lint")])] });
    const h = await shown();
    const said = await context(h, "fix", card(h.view, 1).target);
    expect(said).toContain(`Failing checks:\n- test https://github.com/${SHOP}/actions/runs/${run.id}/job/1`);
    expect(said).toContain(`Failed log of run ${run.id}`);
    expect(said).toContain("expected 2, got 3");
    expect(said).not.toContain("lint");
  });

  describe("Address", () => {
    // My PR with changes requested, `reviews` and `threads` on it.
    const addressing = async (reviews: number, threads: { comments: number; resolved?: boolean }[]) => {
      site.pr(7, {
        reviews: Array.from({ length: reviews }, (_, n) => site.review("rev", n ? "COMMENTED" : "CHANGES_REQUESTED", at(-DAY), { body: n && n === reviews - 1 ? "Looks off" : "" })),
        threads: threads.map(({ comments, resolved }) =>
          site.thread(
            Array.from({ length: comments }, (_, n) => site.comment("rev", `note ${n}`)),
            { path: "src/a.ts", line: 3, isResolved: !!resolved },
          ),
        ),
      });
      const h = await shown();
      return context(h, "address", card(h.view, 7).target);
    };
    const url = `https://github.com/${SHOP}/pull/7`;

    it("SES-04: gives the unresolved threads, and nothing extra when everything fit", async () => {
      expect(await addressing(1, [{ comments: 1 }, { comments: 1, resolved: true }])).toBe("Unresolved review threads:\n- src/a.ts:3\n  @rev: note 0");
    });

    it("SES-04: says how many reviews, threads and comments were left out, and where to read them", async () => {
      const said = await addressing(23, [{ comments: 26 }, ...Array.from({ length: 129 }, () => ({ comments: 1, resolved: true }))]);
      expect(said).toContain(`  6 more comments not shown, see ${url}`);
      expect(said).toContain(`3 older reviews not shown, see ${url}`);
      expect(said).toContain(`30 more review threads (resolved or not) not shown, see ${url}`);
    });

    it("SES-04: doesn't claim there are no unresolved threads when some weren't fetched", async () => {
      const said = await addressing(
        1,
        Array.from({ length: 101 }, () => ({ comments: 1, resolved: true })),
      );
      expect(said).not.toContain("No unresolved review threads.");
      expect(said).toContain(`1 more review threads (resolved or not) not shown, see ${url}`);
    });
  });

  describe("Review asked for again", () => {
    // Alice's PR #7, asking me again after `mine`, my reviews, with others' `beside` them and `threads` on it.
    const asking = async ({
      mine,
      beside = [],
      threads = [],
      head,
    }: {
      mine: [string, string, (string | null)?][];
      beside?: [string, string, string][];
      threads?: { resolved: boolean; said: [string, string][] }[];
      head?: string;
    }) => {
      const pr: PullRequest = site.pr(7, { author: "alice", body: "Body", headRefName: "feature", reviewRequests: [{ reviewer: "me" }] });
      const reviewed = mine.map(([state, body, commit = "old"]) => site.review("me", state, "2026-11-10T00:00:00Z", { body, commit }));
      pr.reviews = [...reviewed.slice(0, 1), ...beside.map(([by, state, body]) => site.review(by, state, "2026-11-10T00:00:00Z", { body, commit: "old" })), ...reviewed.slice(1)];
      pr.threads = threads.map(({ resolved, said }) =>
        site.thread(
          said.map(([by, body]) => site.comment(by, body)),
          { path: "src/cart.ts", line: 12, isResolved: resolved },
        ),
      );
      if (head) pr.commits = [{ ...site.head(pr), oid: head }];
      const h = await shown();
      return { h, pr, target: card(h.view, 7).target };
    };

    it("REV-02: gives what I said last time, the threads I'm in with their replies, and how to find the commits since", async () => {
      const { h, target, pr } = await asking({
        mine: [
          ["CHANGES_REQUESTED", "Rounding is off"],
          ["COMMENTED", ""],
        ],
        beside: [["bob", "APPROVED", "LGTM"]],
        threads: [
          {
            resolved: false,
            said: [
              ["me", "Round per line"],
              ["alice", "Done in abc"],
            ],
          },
          { resolved: true, said: [["bob", "Nit"]] },
        ],
      });
      const said = await context(h, "review", target);
      const head = site.head(pr).oid;
      expect(said).toContain("Description:\nBody");
      expect(said).toContain("Your last review: commented on 2026-11-10T00:00:00Z.");
      expect(said).toContain(`You reviewed commit old; the head is now ${head}.`);
      expect(said).toContain(`\`git diff old..${head}\``);
      expect(said).toContain(`\`git range-diff old...${head}\``);
      expect(said).toContain("What you wrote in your reviews:\n- changes_requested, 2026-11-10T00:00:00Z: Rounding is off");
      expect(said).toContain("- src/cart.ts:12 (unresolved)\n  you: Round per line\n  @alice: Done in abc");
      expect(said).toContain("If one of them merges main in, what came with it isn't the PR's");
      expect(said).toContain(`\`git log --first-parent --no-merges old..${head}\``);
      expect(said).toContain("`git show --remerge-diff <merge>`");
      expect(said).not.toContain("LGTM");
      expect(said).not.toContain("Nit");
    });

    it("REV-02: finds my reviews however many others' came after", async () => {
      const others = Array.from({ length: 30 }, (): [string, string, string] => ["bob", "COMMENTED", "More"]);
      const { h, pr, target } = await asking({ mine: [["CHANGES_REQUESTED", "Rounding is off"]] });
      pr.reviews.push(...others.map(([by, state, body]) => site.review(by, state, "2026-11-11T00:00:00Z", { body })));
      expect(await context(h, "review", target)).toContain("Your last review: changes_requested on 2026-11-10T00:00:00Z.");
    });

    it("REV-02: says how many long threads weren't read far enough to tell whether I'm in them", async () => {
      const long: [string, string][] = Array.from({ length: 30 }, (_, n) => ["bob", `Point ${n}`]);
      const { h, target } = await asking({
        mine: [["COMMENTED", ""]],
        threads: [
          { resolved: false, said: long },
          { resolved: false, said: [["me", "Mine"]] },
        ],
      });
      const said = await context(h, "review", target);
      expect(said).toContain(`1 long review thread was read only to comment 20 and may have yours further down; see https://github.com/${SHOP}/pull/7`);
      expect(said).toContain("you: Mine");
    });

    it("REV-02: with no review of mine in GitHub's answer, still goes from the commit the list saw, threads and all", async () => {
      const { h, pr, target } = await asking({ mine: [["COMMENTED", ""]], threads: [{ resolved: false, said: [["me", "Round per line"]] }] });
      pr.reviews = [];
      const said = await context(h, "review", target);
      expect(said).toContain("Your last review: on 2026-11-10T00:00:00Z.");
      expect(said).toContain("`git diff old..");
      expect(said).toContain("you: Round per line");
    });

    it("REV-02: says when there's nothing new to diff, or the commit I reviewed is gone", async () => {
      const still = await asking({ mine: [["COMMENTED", ""]], head: "old" });
      expect(await context(still.h, "review", still.target)).toContain("No commits since: the head is still old.");
      site.prs = [];
      const gone = await asking({ mine: [["COMMENTED", "", null]] });
      expect(await context(gone.h, "review", gone.target)).toContain("GitHub no longer has the commit you reviewed, so review the whole diff against main");
    });

    it("REV-02, ATT-04: a stack gets a part for each PR asked again, after its branches; nothing extra where none is", async () => {
      site.pr(5, { author: "bob", headRefName: "a", reviewRequests: [{ reviewer: "me" }], reviews: [site.review("me", "COMMENTED", "2026-11-10T00:00:00Z", { commit: "old" })] });
      site.pr(6, { author: "bob", headRefName: "b", baseRefName: "a", reviewRequests: [{ reviewer: "me" }] });
      site.pr(8, { author: "carol", body: "Body", reviewRequests: [{ reviewer: "me" }] });
      const h = await shown();
      const said = await context(h, "review", items(h.view).find(({ target }) => (target.stack?.length ?? 0) > 1)!.target);
      expect(said).toMatch(/^Stack, bottom first:/);
      expect(said).toContain("Your last review of #5: commented");
      expect(said).not.toContain("of #6");
      expect(await context(h, "review", card(h.view, 8).target)).toBe("Description:\nBody");
    });
  });
});
