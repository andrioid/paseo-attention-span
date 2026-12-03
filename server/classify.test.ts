import { describe, expect, it } from "vitest";
import { GITHUB_HOST } from "../shared/identity";
import { type AttentionView, type Item, itemSessions, projectFilterIds, SECTIONS } from "../shared/attention";
import { closedBranches, linkedSessions } from "../shared/linked-sessions";
import { EMPTY_LEDGER } from "./changes";
import { fixtureChanges, fixtureGotIt } from "./mock/preview";
import type { MockHas } from "./mock/source";
import type { Change, Conversation, Issue, ItemRef, MergedChange, Message, Person, Review } from "./model";
import { harness, MINUTE, now, onMock, START } from "./test-harness";
import { changeModel, clock, closedIssueModel, conversationModel, issueModel, mergedChangeModel, messageModel, personAt, sheetActions, sheetDetail } from "../shared/test-builders";

// What Attention Span makes of what a host has, as the screen shows it: the mock GitHub has the facts in Attention Span's own
// models, the service refreshes, and the view says where each card is, with which chips, and what its sheet offers. How
// GitHub's answers become those models is server/github's.

const NOW = new Date(START);
const REPO = "acme/shop";
const { daysAgo } = clock(NOW);
const key = (n: number) => `${REPO}#${n}`;
const chips = (item: { chips: { text: string }[] }) => item.chips.map((chip) => chip.text);
const sections = (items: Item[]) => items.map((item) => [item.number, item.section]);
const avatar = (id: number) => `https://avatars.githubusercontent.com/u/${id}?v=4`;

const me = personAt("me");
const alice: Person = { ...personAt("alice"), avatarUrl: avatar(1) };
const bob: Person = { ...personAt("bob"), avatarUrl: avatar(2) };
const bot: Person = { ...personAt("reviewbot"), kind: "bot" };
const team: Person = { ...personAt("acme/frontend"), kind: "team", avatarUrl: "https://avatars/t" };
const copilot: Person = { ...personAt("copilot"), kind: "bot", avatarUrl: "https://avatars/c" };
// Someone a comment tags, with the picture GitHub has for that name [WAI-02].
const tagged = (login: string): Person => ({ ...personAt(login), avatarUrl: `https://github.com/${login}.png?size=64` });

const pushed = (days: number) => ({ lastCommitAt: daysAgo(days), pushedAt: daysAgo(days) });
// A PR of mine: undecided, current, nobody asked, pushed a day ago, and passing unless `checks` says, unless `fields` says otherwise.
const pr = (number: number, fields: Partial<Change> = {}, checks: Change["checks"] = "passing"): Change =>
  changeModel(key(number), me, {
    id: `PR_${number}`,
    title: `PR ${number}`,
    createdAt: daysAgo(2),
    updatedAt: daysAgo(1),
    headCommit: `oid${number}`,
    defaultBranch: "main",
    mergeMethods: ["squash", "rebase"],
    mergesBehind: false,
    decision: "undecided",
    describes: [],
    ...pushed(1),
    checks,
    ...fields,
  });
const review = (by: Person | null, state: Review["state"], days: number, commit?: string): Review => ({ by, state, at: daysAgo(days), ...(commit ? { commit } : {}) });
let comments = 0;
const comment = (author: Person | null, body: string, days: number, fields: Partial<Message> = {}): Message =>
  messageModel(author, body, daysAgo(days), { id: `IC_${++comments}`, url: `https://github.com/${REPO}/issues/1#c${comments}`, ...fields });
const thread = (author: Person, days: number) => ({ resolved: false, openedBy: author, messages: [comment(author, "", days)] });
// Where I may be mentioned: alice's issue with these last comments, unless `fields` says otherwise.
const mention = (number: number, messages: Message[], fields: Partial<Conversation> = {}): Conversation =>
  conversationModel(key(number), alice, messages, { title: `Issue ${number}`, opening: { author: alice, body: "no mention here", createdAt: daysAgo(5), mention: null }, ...fields });
// A thread I've a part in: `by`'s issue, opened 20 days ago and all of it read, unless `fields` says otherwise.
const issue = (number: number, messages: Message[], fields: Partial<Conversation> = {}, by: Person = alice): Conversation =>
  conversationModel(key(number), by, messages, { title: `Issue ${number}`, opening: { author: by, createdAt: daysAgo(20) }, ...fields });
// An issue to pick up, a Bug created 10 days ago, with these field values and the options their org has for them.
const pickable = (number: number, values: Record<string, string>, fields: Partial<Issue> = {}, options: Record<string, string[]> = {}): Issue =>
  issueModel(key(number), {
    title: `Issue ${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    createdAt: daysAgo(10),
    type: "Bug",
    defaultBranch: "main",
    fields: Object.entries(values).map(([name, value]) => ({ name, value, options: options[name] })),
    ...fields,
  });
const created = (days: number) => ({ createdAt: daysAgo(days) });
const issue50: ItemRef = { key: key(50), repo: REPO, number: 50, title: "Issue 50", url: "https://x/50" };
const closes = { linkedIssues: [issue50] };
const asked = { requested: [bob] };

// What the screen shows once GitHub has `live`, and `history`, as the service refreshed them.
async function shows(live: MockHas["live"], { config = {}, history = {} }: { config?: Record<string, unknown>; history?: MockHas["history"] } = {}): Promise<AttentionView> {
  const h = harness({ orgs: ["acme"], refreshMinutes: 600, ...config }, { gitHub: { live, history } });
  await h.start();
  return now(h.service);
}
// Every card on Doing and Waiting, once each, in the order they show.
const cardsIn = (view: AttentionView): Item[] => {
  const seen = new Set<string>();
  return [...view.doing.flatMap((section) => section.items), ...view.waiting.flatMap((group) => group.items)].filter((item) => !seen.has(item.key) && !!seen.add(item.key));
};
const cards = async (live: MockHas["live"], config: Record<string, unknown> = {}) => cardsIn(await shows(live, { config }));
const card = async (live: MockHas["live"], config: Record<string, unknown> = {}) => (await cards(live, config))[0];
// My one PR's card.
const mine = (number: number, fields: Partial<Change> = {}, checks: Change["checks"] = "passing", config: Record<string, unknown> = {}) => card({ mine: [pr(number, fields, checks)] }, config);
// What the card's sheet offers, in its words.
const offers = (item: Item) => sheetActions(item);

describe("Doing", () => {
  it("ATT-02: puts each card once, under its most urgent reason, in section order, newest news from others first", async () => {
    const shown = await cards({
      mine: [pr(1, { decision: "approved" }), pr(2, {}, "failing"), pr(3, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 0.5)] }, "failing")],
      reviews: [pr(9, { author: alice })],
    });
    expect(sections(shown)).toEqual([
      [9, "review"],
      [3, "ci"],
      [2, "ci"],
      [1, "ready"],
    ]);
  });

  it("ATT-02, MEN-01: someone waiting on me comes first, on a draft too", async () => {
    const waiting = mention(4, [comment(alice, "@me which one?", 0.5)], { kind: "pr" });
    expect(sections(await cards({ mine: [pr(4, { draft: true }, "failing")], mentions: [waiting] }))).toEqual([[4, "reply"]]);
  });

  it("REV-01, ATT-19: lists PRs requesting my review, showing the author as the author", async () => {
    const shown = await card({ reviews: [pr(9, { author: alice })] });
    expect(shown).toMatchObject({ section: "review", person: { login: "alice", avatarUrl: alice.avatarUrl, role: "author" } });
    expect(offers(shown)).toEqual(["Review"]);
  });

  it("ATT-19: a review bot's comments left to address say so; someone waiting on me is a quote, without a role", async () => {
    expect(await mine(1, { threads: [thread(bot, 1)] })).toMatchObject({ section: "changes", person: { login: "review bot", bot: true, role: "changes" } });
    const mentioned = await card({ mine: [pr(2)], mentions: [mention(2, [comment(alice, "@me which one?", 0.5)], { kind: "pr" })] });
    expect(mentioned).toMatchObject({ section: "reply", person: { login: "alice" } });
    expect(mentioned.person?.role).toBeUndefined();
  });

  it("PRS-01, PRS-09: a PR of mine with failing checks offers Fix, and Rerun beside it, flagged as failing", async () => {
    const shown = await mine(2, {}, "failing");
    expect(shown.section).toBe("ci");
    expect(offers(shown)).toEqual(["Fix CI", "Rerun failed jobs"]);
    expect(shown.chips).toContainEqual({ text: "CI failing", tone: "bad" });
  });

  it("PRS-02: unresolved threads wait on me; once I answered, or pushed after changes were asked, it waits on that reviewer", async () => {
    const threads = await mine(3, { threads: [thread(alice, 1)] });
    expect([threads.section, offers(threads)]).toEqual(["changes", ["Address comments"]]);
    const answered = { reviews: [review(alice, "commented", 1.5)], threads: [thread(me, 1)], requested: [alice] };
    expect((await mine(3, answered)).section).toBe("wait_reviewer");
    const pushedSince = await mine(3, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 1.5)] });
    expect(pushedSince).toMatchObject({ section: "wait_reviewer", person: undefined, waitingOn: [{ login: "alice", team: false }] });
  });
});

describe("ready to merge and behind base", () => {
  const approved = { decision: "approved" as const };
  it.each<[string, Partial<Change>, Change["checks"], string[], string[]]>([
    ["PRS-03, PRS-04: approved and passed against the current base offers Merge", approved, "passing", ["Merge"], ["approved", "CI passed"]],
    ["PRS-04: with no checks at all, where nothing says none ran, it's passed too", approved, "none", ["Merge"], ["approved", "CI passed"]],
    ["PRS-10: waiting on CI, it offers Auto-merge where the repo allows it", { ...approved, autoMergeAllowed: true }, "pending", ["Auto-merge"], ["approved", "CI running"]],
    ["PRS-10: waiting on CI where the repo doesn't, nothing yet", approved, "pending", [], ["approved", "CI running"]],
    ["UPS-03, PRS-04: behind its base, it offers Update instead of Merge", { ...approved, behindBy: 1 }, "passing", ["Update branch"], ["approved", "1 behind main"]],
    ["PRS-13: blocked only while CI runs is CI, not a rule", { ...approved, mergeBlocked: true }, "pending", [], ["approved", "CI running"]],
    ["PRS-12: a bot's approval is an approval, when the repo counts it", { ...approved, reviews: [review(bot, "approved", 1)] }, "passing", ["Merge"], ["approved", "CI passed"]],
    [
      "PRS-14: with required checks passing, failing optional ones leave it ready",
      { ...approved, requiredChecks: { required: 2, failing: 0, pending: 0 } },
      "failing",
      ["Merge"],
      ["approved", "optional checks failing"],
    ],
    [
      "PRS-14: with required checks passing, optional ones running don't hold up Merge",
      { ...approved, requiredChecks: { required: 1, failing: 0, pending: 0 } },
      "pending",
      ["Merge"],
      ["approved", "required checks passed"],
    ],
    ["PRS-14: a required check still running holds it up", { ...approved, requiredChecks: { required: 2, failing: 0, pending: 1 } }, "pending", [], ["approved", "CI running"]],
    [
      "PRS-14: a required check that hasn't reported yet shows as CI running",
      { ...approved, mergeBlocked: true, requiredChecks: { required: 1, failing: 0, pending: 0 } },
      "pending",
      [],
      ["approved", "CI running"],
    ],
  ])("%s", async (_name, fields, checks, offered, shownChips) => {
    const shown = await mine(1, fields, checks);
    expect([shown.section, offers(shown), chips(shown)]).toEqual(["ready", offered, shownChips]);
  });

  it.each([
    ["PRS-14: a failing required check", { requiredChecks: { required: 2, failing: 1, pending: 0 } }],
    ["PRS-14: where the repo requires no checks, any failing one", { requiredChecks: { required: 0, failing: 0, pending: 0 } }],
    ["PRS-14: where what's required isn't known, any failing one", {}],
  ])("%s puts an approved PR in CI failing", async (_name, fields) => {
    expect((await mine(1, { decision: "approved", ...fields }, "failing")).section).toBe("ci");
  });

  it("PRS-10, WAI-01: with auto-merge on, a PR waiting on CI waits in CI running, which says why rather than a missing request", async () => {
    const shown = await mine(1, { decision: "approved", autoMerge: true }, "pending");
    expect(shown).toMatchObject({ section: "wait_ci", wait: { reason: undefined } });
    expect(chips(shown)).toEqual(expect.arrayContaining(["auto-merge on", "CI running"]));
  });

  it("UPS-01, UPS-07: a PR that conflicts with its base needs upstream, with Rebase; the behind chip stays neutral however far behind", async () => {
    const shown = await mine(1, { conflicts: true, behindBy: 2307 });
    expect([shown.section, offers(shown)]).toEqual(["upstream", ["Rebase"]]);
    expect(shown.chips).toEqual([
      { text: "conflicts", tone: "bad" },
      { text: "2307 behind main", tone: "neutral" },
    ]);
  });

  it("UPS-07: being behind alone never puts a PR in Doing", async () => {
    expect((await mine(1, { ...asked, behindBy: 400 })).section).toBe("wait_review");
  });

  it("PRS-13: approved and green but blocked by a repo rule, it waits for review without Merge or a person, however long", async () => {
    const shown = await mine(1, { decision: "approved", mergeBlocked: true, ...pushed(30), threads: [thread(me, 20)] });
    expect(shown).toMatchObject({ section: "wait_review", person: undefined, waitingOn: undefined, wait: { reason: undefined, since: daysAgo(20) } });
    expect([offers(shown), chips(shown), shown.wait?.tooLong]).toEqual([[], ["approved", "blocked by repo rules"], undefined]);
  });

  it("PRS-13: what we already know explains a block, so it doesn't count as a rule", async () => {
    expect(chips(await mine(1, { mergeBlocked: true, ...asked }))).not.toContain("blocked by repo rules");
  });

  it("PRS-04: merges by the method from config, else the first the repo allows", async () => {
    expect(sheetDetail(await mine(1, { decision: "approved", mergeMethods: ["merge", "rebase"] }), "merge")).toBe("Merges #1 into main (merge) now");
    expect(sheetDetail(await mine(1, { decision: "approved" }, "passing", { mergeMethods: { [REPO]: "rebase" } }), "merge")).toBe("Merges #1 into main (rebase) now");
  });
});

describe("needs a reviewer", () => {
  it.each<[string, Partial<Change>, Change["checks"], string[]]>([
    ["PRS-12: nobody asked, it's mine, with Merge once CI passed on the current base", {}, "passing", ["Request review", "Merge"]],
    ["PRS-12: nobody asked and behind its base, no Merge", { behindBy: 2 }, "passing", ["Request review"]],
    ["PRS-12, PRS-13: nobody asked, Merge only when the repo's rules allow it", { mergeBlocked: true }, "passing", ["Request review"]],
    ["PRS-12: nobody asked, it stays mine while CI runs", {}, "pending", ["Request review"]],
    ["PRS-12: nobody asked, it never waits too long", pushed(9), "passing", ["Request review", "Merge"]],
    ["PRS-12: my own review doesn't count as asking", { reviews: [review(me, "commented", 1)] }, "passing", ["Request review", "Merge"]],
    ["PRS-12: a person's review that only commented, with nobody asked again, is mine to re-request", { reviews: [review(alice, "commented", 1)] }, "passing", ["Request review", "Merge"]],
    ["PRS-12: so is a bot's", { reviews: [review(bot, "commented", 1)], mergeBlocked: true }, "passing", ["Request review"]],
  ])("%s", async (_name, fields, checks, offered) => {
    const shown = await mine(1, fields, checks);
    expect([shown.section, offers(shown), shown.person, shown.wait?.tooLong]).toEqual(["needs_reviewer", offered, undefined, undefined]);
  });

  it("PRS-12: while CI runs, the card says so", async () => {
    expect(chips(await mine(1, {}, "pending"))).toContain("CI running");
  });

  it.each([
    ["WAI-01, PRS-12: a request to a team, showing the team", { requested: [team] }, [{ login: "acme/frontend", avatarUrl: "https://avatars/t", team: true }]],
    ["PRS-12: a request I can't see the reviewer of", { requested: [null] }, undefined],
  ])("%s waits for review", async (_name, fields, waitingOn) => {
    const shown = await mine(1, fields);
    expect(shown.section).toBe("wait_review");
    if (waitingOn) expect(shown.waitingOn).toMatchObject(waitingOn);
  });

  it("ATT-04, PRS-12: the bottom PR decides; a PR above it nobody was asked on says so", async () => {
    const shown = await card({ mine: [pr(10, asked), pr(11, { base: "branch-10" })] });
    expect(shown.section).toBe("wait_review");
    expect(chips(shown.children[0])).toContain("no reviewer");
  });

  it("PRS-12: Request review offers who reviewed or was asked on my PRs in the repo, latest first, without me or bots", async () => {
    const h = harness(
      { orgs: ["acme"] },
      {
        gitHub: {
          live: {
            mine: [pr(1, { reviews: [review(alice, "approved", 3), review(me, "commented", 1), review(bot, "commented", 1)] }), pr(2, { reviews: [review(bob, "commented", 1)], requested: [alice] })],
          },
        },
      },
    );
    await h.start();
    expect(h.service.reviewers(REPO).recent.map((reviewer) => reviewer.login)).toEqual(["bob", "alice"]);
  });
});

describe("stacks", () => {
  const bottom = pr(10, { head: "a" });
  const middle = pr(11, { base: "a", head: "b", draft: true, decision: "approved" });
  const top = pr(12, { base: "b", head: "c", draft: true });

  it("ATT-04: shows a stack as one card led by its bottom PR; only a child behind its parent needs attention", async () => {
    const shown = await cards({ mine: [top, bottom, { ...middle, behindBy: 279 }] });
    expect(shown.map((item) => item.number)).toEqual([10]);
    expect(shown[0].children.map((child) => [child.number, child.draft, chips(child), child.attention])).toEqual([
      [11, true, ["2/3", "approved", "279 behind #10"], true],
      [12, true, ["3/3"], false],
    ]);
  });

  it("UPS-02, UPS-04: a stacked PR behind its parent puts the stack under Needs upstream with Rebase stack", async () => {
    const shown = await card({ mine: [bottom, { ...middle, behindBy: 3 }, top] });
    expect([shown.section, offers(shown)]).toEqual(["upstream", ["Rebase stack"]]);
    expect(chips(shown)).toContain("stack of 3");
  });

  it("UPS-03: a stacked ready PR behind its base gets Rebase, not Update", async () => {
    const shown = await card({ mine: [pr(10, { head: "a", decision: "approved", behindBy: 2 }), middle] });
    expect([shown.section, offers(shown)]).toEqual(["ready", ["Rebase stack"]]);
  });
});

describe("stacks whoever opened them", () => {
  // Alice's stack asking for my review, and my PR on top of her top one.
  const hers = pr(20, { author: alice, head: "x" });
  const hersTop = pr(21, { author: alice, base: "x", head: "y" });
  const minesOnHers = pr(22, { base: "y", head: "z" }, "failing");

  it("ATT-04, REV-01: a stack asking for my review is one card with one Review for all of it", async () => {
    const shown = await cards({ reviews: [hersTop, hers] });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ number: 20, section: "review", person: { login: "alice" } });
    expect([offers(shown[0]), chips(shown[0])]).toEqual([["Review stack"], ["stack of 2"]]);
    expect(sheetDetail(shown[0], "review")).toBe("An agent reviews #20, #21 in a checkout of the stack's top and reports back. Nothing is posted");
    expect(shown[0].children.map((child) => [child.number, chips(child)])).toEqual([[21, ["2/2"]]]);
  });

  it("ATT-04: shows CI failing on a stack asking for my review when any PR in it fails", async () => {
    expect(chips(await card({ reviews: [hers, pr(21, { author: alice, base: "x" }, "failing")] }))).toEqual(["CI failing", "stack of 2"]);
  });

  it("ATT-04, MEN-01: a mention on an upper PR of the stack makes the whole stack a reply", async () => {
    const mentioned = mention(21, [comment(bob, "@me can you look at this one first?", 0.5)], { kind: "pr" });
    const shown = await cards({ reviews: [hers, hersTop], mentions: [mentioned] });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ number: 20, section: "reply", person: { login: "bob" } });
    expect(offers(shown[0])).toEqual(["Reply ↗", "Acknowledge", "Review stack"]);
  });

  it("ATT-04: my PR on someone else's asking for my review is one card: Review first, then my actions on my PR", async () => {
    const shown = await cards({ mine: [minesOnHers], reviews: [hers, hersTop] });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ number: 20, section: "review" });
    expect(offers(shown[0])).toEqual(["Review stack", "Fix CI", "Rerun failed jobs"]);
    expect(sheetDetail(shown[0], "review")).toContain("#20, #21 in a checkout");
    expect(shown[0].children.map((child) => child.number)).toEqual([21, 22]);
    expect(chips(shown[0])).toEqual(["stack of 3"]);
  });

  it("ATT-04: someone else's PR on mine is one card, the more urgent part leading", async () => {
    const mine = pr(30, { head: "m" }, "failing");
    const theirs = pr(31, { author: alice, base: "m" });
    const shown = await cards({ mine: [mine], reviews: [theirs] });
    expect(shown.map((item) => [item.number, item.section, offers(item)])).toEqual([[30, "review", ["Review stack", "Fix CI", "Rerun failed jobs"]]]);
    // A mention on my PR outranks the review.
    const mentioned = mention(30, [comment(bob, "@me ping", 0.5)], { kind: "pr" });
    const replied = await card({ mine: [mine], reviews: [theirs], mentions: [mentioned] });
    expect([replied.section, offers(replied)]).toEqual(["reply", ["Reply ↗", "Acknowledge", "Review stack"]]);
  });

  it("ATT-04, UPS-02: my PR behind the PR of someone else's it builds on says so", async () => {
    const shown = await card({ mine: [{ ...minesOnHers, behindBy: 2 }], reviews: [hers, hersTop] });
    const child = shown.children.find((one) => one.number === 22)!;
    expect(child.attention).toBe(true);
    expect(chips(child)).toContain("2 behind #21");
  });

  it("ATT-04: a PR from a fork never parents another, whatever its branch is called", async () => {
    const fork = pr(40, { author: alice, head: "main-fix", fromFork: true });
    const other = pr(41, { author: bob, base: "main-fix" });
    expect((await cards({ reviews: [fork, other] })).map((item) => item.number).sort((a, b) => a - b)).toEqual([40, 41]);
  });

  it("REV-01: a stack only asking for my review stays a pull request, even if it closes an issue", async () => {
    expect(await card({ reviews: [pr(20, { author: alice, ...closes })] })).toMatchObject({ kind: "pr", number: 20 });
  });

  it("SES-03, SES-08: a session on any PR in the stack shows on its card", async () => {
    const shown = await card({ reviews: [hers, hersTop] });
    // Started from Paseo on the top PR, outside Attention Span.
    const linked = linkedSessions([], [{ id: "a", status: "running", workspaceId: "w" }], [{ id: "w", workspaceKind: "worktree", githubRuntime: { pullRequest: { url: hersTop.url } } }]);
    expect(itemSessions(linked, shown).map((agent) => agent.id)).toEqual(["a"]);
  });
});

describe("review asked for again", () => {
  const mineReview = (state: Review["state"], days: number, oid = "reviewed") => review(me, state, days, oid);
  // Asked for my review again, after these reviews.
  const again = (number: number, reviews: Review[], fields: Partial<Change> = {}) => pr(number, { author: alice, reviews, askedAgain: {}, ...fields });
  const reviewing = (...prs: Change[]) => card({ reviews: prs });

  it.each(["changes_requested", "commented", "approved", "dismissed"] as const)(
    "REV-02: after a review of mine (%s), it's marked review again, and the sheet reviews what changed since",
    async (state) => {
      const shown = await reviewing(again(1, [mineReview(state, 2)]));
      expect([shown.section, chips(shown), offers(shown)]).toEqual(["review", ["review again"], ["Review again"]]);
      expect(sheetDetail(shown, "review")).toBe("An agent reviews what changed since your last review and checks your earlier comments. Nothing is posted");
      // The session starts from the commit I reviewed.
      expect(shown.target.stack?.[0].reviewed).toEqual({ at: daysAgo(2), oid: "reviewed" });
    },
  );

  it("REV-02: a review GitHub kept no commit for still counts, without one", async () => {
    expect((await reviewing(again(1, [review(me, "commented", 1)]))).target.stack?.[0].reviewed).toEqual({ at: daysAgo(1) });
  });

  it.each([
    ["a first request", pr(1, { author: alice })],
    ["one where only others reviewed", pr(1, { author: alice, reviews: [review(bob, "approved", 1, "x")] })],
    ["one I merely reviewed, that the provider doesn't say is asked again", pr(1, { author: alice, reviews: [mineReview("commented", 1)] })],
  ])("REV-01, REV-02: %s is a plain review", async (_name, change) => {
    const shown = await reviewing(change);
    expect([chips(shown), offers(shown)]).toEqual([[], ["Review"]]);
  });

  it("REV-02, ATT-04: in a stack, only the PRs I reviewed before carry it; the stack is marked once", async () => {
    const shown = await reviewing(again(20, [mineReview("commented", 3, "old20")], { head: "x" }), pr(21, { author: alice, base: "x", head: "y" }));
    expect([chips(shown), offers(shown)]).toEqual([["review again", "stack of 2"], ["Review stack again"]]);
    expect(shown.target.stack?.map((p) => [p.number, p.reviewed?.oid])).toEqual([
      [20, "old20"],
      [21, undefined],
    ]);
  });

  it("REV-02, ATT-08: asking again is others' latest activity, where its time is known", async () => {
    const reviewed = [mineReview("commented", 2)];
    expect((await reviewing(again(1, reviewed, { updatedAt: daysAgo(1) }))).othersActivityAt).toBe(daysAgo(1));
    expect((await reviewing(again(1, reviewed, { updatedAt: daysAgo(1), askedAgain: { since: daysAgo(0.5) } }))).othersActivityAt).toBe(daysAgo(0.5));
  });

  it("REV-02: my own PRs aren't reviews, whoever reviewed them", async () => {
    const shown = await mine(1, { reviews: [mineReview("commented", 1)], ...asked });
    expect(chips(shown)).not.toContain("review again");
    expect(offers(shown)).not.toContain("Review again");
  });
});

describe("drafts", () => {
  it("PRS-05: lists my drafts after everything that isn't a draft", async () => {
    expect((await cards({ mine: [pr(1, { draft: true }), pr(2, {}, "failing")] })).map((item) => item.section)).toEqual(["ci", "drafts"]);
  });

  it("PRS-06: other people's drafts show only where they ask something of me", async () => {
    expect(sections(await cards({ reviews: [pr(90, { author: alice, draft: true })] }))).toEqual([[90, "review"]]);
    expect(await cards({ involved: [issue(90, [comment(alice, "wip, pushing more tonight", 1)], { title: "Draft", kind: "pr" })] })).toEqual([]);
  });

  it.each<[string, Partial<Change>, Change["checks"], string[]]>([
    ["PRS-11: a healthy draft offers Ready for review", {}, "passing", ["Ready for review"]],
    ["PRS-11: so does one whose CI runs", {}, "pending", ["Ready for review"]],
    ["PRS-11: an approved, passing one is still a draft: Ready for review, never Merge", { decision: "approved", autoMergeAllowed: true }, "passing", ["Ready for review"]],
    ["PRS-11: a failing one, Fix and Rerun", {}, "failing", ["Fix CI", "Rerun failed jobs"]],
    ["PRS-11: a conflicting one, Rebase", { conflicts: true }, "passing", ["Rebase"]],
    ["PRS-07: one untouched for 30 days, Refresh and Close", { updatedAt: daysAgo(60), conflicts: true }, "passing", ["Refresh draft", "Close draft"]],
  ])("%s", async (_name, fields, checks, offered) => {
    const shown = await mine(1, { draft: true, ...fields }, checks);
    expect([shown.section, offers(shown)]).toEqual(["drafts", offered]);
  });

  it("PRS-07: a stale draft says how long it's been untouched", async () => {
    expect(chips(await mine(1, { draft: true, updatedAt: daysAgo(60) }))).toContain("untouched 2 months");
  });

  it("PRS-08: leaves out my PRs assigned to someone else", async () => {
    const handedOver = pr(1, { draft: true, assignees: [alice] });
    const shared = pr(2, { draft: true, assignees: [alice, me] });
    expect((await cards({ mine: [handedOver, shared] })).map((item) => item.number)).toEqual([2]);
  });
});

describe("issues", () => {
  it("ATT-03: groups PRs under the issue they close, led by the issue, and Next up leaves it out", async () => {
    const view = await shows({ mine: [pr(1, closes, "failing"), pr(2, { ...closes, decision: "approved" })], assigned: [pickable(50, {})] });
    const [shown, ...rest] = cardsIn(view);
    expect(rest).toEqual([]);
    expect(shown).toMatchObject({ kind: "issue", number: 50, section: "ci", target: { number: 1 } });
    expect(offers(shown)).toEqual(["Fix CI", "Rerun failed jobs"]);
    expect(shown.children.map((child) => child.number)).toEqual([1, 2]);
    expect(view.assigned).toEqual([]);
  });

  it("ATT-03: a mention on the issue makes it a reply, without the waiting PR's duration chip", async () => {
    const shown = await card({ mine: [pr(1, closes)], mentions: [mention(50, [comment(bob, "@me weekends too?", 0.5)])] });
    expect(shown).toMatchObject({ kind: "issue", number: 50, section: "reply", person: { login: "bob" } });
    expect(chips(shown)).toEqual(["PR #1"]);
  });

  describe("a stack GitHub links to no issue", () => {
    const issues = { [key(50)]: issue50 };
    const bottom = (closing: string[] = []) => pr(10, { head: "a", closing });
    const top = (closing: string[] = []) => pr(11, { base: "a", closing });
    const led = async (live: MockHas["live"]) => (await cards(live)).map((item) => [item.kind, item.number, item.children.map((child) => child.number)]);

    it.each<[string, MockHas["live"], (string | number | number[])[][]]>([
      ["groups it under the issue its top PR closes", { mine: [bottom(), top([key(50)])], assigned: [pickable(50, {})], issues }, [["issue", 50, [10, 11]]]],
      ["leaves it alone when its descriptions close nothing, though an open issue is known", { mine: [bottom(), top()], issues }, [["pr", 10, [11]]]],
      ["leaves it alone when what it closes isn't an open issue", { mine: [bottom([key(50)]), top()] }, [["pr", 10, [11]]]],
      [
        "puts PRs that each close the issue under one card, and one that doesn't beside them",
        { mine: [pr(1, { closing: [key(50)] }), pr(2, { closing: [key(50)] }), pr(3)], issues },
        [
          ["issue", 50, [1, 2]],
          ["pr", 3, []],
        ],
      ],
    ])("ATT-03: %s", async (_name, live, expected) => {
      expect(await led(live)).toEqual(expected);
    });
  });
});

// Waiting's groups: whom each waits on, and the cards under them.
const groups = (view: AttentionView) => view.waiting.map((group) => [group.who?.login, group.items.map((item) => [item.number, item.section])]);
const follow = { followThreads: true };
const onlyQuestions = { onlyQuestionsWait: true };

describe("Waiting", () => {
  it("WAI-01: groups my work by whom it waits on, saying why and since when", async () => {
    const view = await shows({
      mine: [pr(1, asked), pr(2, asked, "pending")],
      involved: [issue(70, [comment(me, "which shops?", 1)]), issue(72, [comment(alice, "", 1)])],
    });
    expect(groups(view)).toEqual([
      [
        "bob",
        [
          [1, "wait_review"],
          [2, "wait_ci"],
        ],
      ],
      [undefined, [[70, "wait_answer"]]],
    ]);
    expect(view.waiting[0].who).toEqual({ login: "bob", avatarUrl: bob.avatarUrl, team: false, since: daysAgo(1) });
    expect(view.waiting[0].items[0]).toMatchObject({ chips: [], wait: { reason: "review", since: daysAgo(1) } });
    expect(view.waiting[1].items[0].wait).toEqual({ reason: "question", since: daysAgo(1) });
  });

  it("WAI-01: says why each waits: a re-review after I pushed for changes asked, or a review nobody can see the reviewer of", async () => {
    expect(await mine(1, { decision: "changes_requested", reviews: [review(alice, "changes_requested", 2)] })).toMatchObject({ section: "wait_reviewer", wait: { reason: "re-review" } });
    expect((await mine(3, { requested: [null] })).wait?.reason).toBe("review");
  });

  it("WAI-03: a requested bot is fetched and marked, in a group of its own", async () => {
    const view = await shows({ mine: [pr(1, { requested: [copilot] })] });
    expect(view.waiting.map((group) => group.who)).toEqual([{ login: "copilot", avatarUrl: "https://avatars/c", team: false, bot: true, since: daysAgo(1) }]);
  });

  it("WAI-02: a PR waits on everyone I asked, while CI runs too, and after my reply on whoever asked for changes", async () => {
    const waiting = (item: Item) => [item.section, item.waitingOn?.map((who) => who.login)];
    expect(waiting(await mine(1, { requested: [bob, alice] }, "pending"))).toEqual(["wait_ci", ["bob", "alice"]]);
    const changes = { decision: "changes_requested" as const, reviews: [review(alice, "changes_requested", 2)], ...asked };
    expect(waiting(await mine(2, changes))).toEqual(["wait_reviewer", ["alice", "bob"]]);
    expect(waiting(await mine(3, changes, "pending"))).toEqual(["wait_ci", ["bob"]]);
  });

  it("WAI-02: where one person in two spellings is one, both are waited on once", async () => {
    const shown = await mine(1, { requested: [personAt("bob"), personAt("Bob")] });
    expect(shown.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
  });

  it("PRS-15: an approved PR stays ready to merge, and shows in Waiting under whom I asked that hasn't reviewed yet", async () => {
    const approvals = [review(alice, "approved", 1)];
    const view = await shows({ mine: [pr(1, { decision: "approved", reviews: approvals, ...asked })] });
    const [shown] = cardsIn(view);
    expect(shown).toMatchObject({ section: "ready", wait: { reason: "review", since: daysAgo(1) } });
    expect(offers(shown)).toEqual(["Merge"]);
    expect(groups(view)).toEqual([["bob", [[1, "ready"]]]]);
    const nobody = await shows({ mine: [pr(2, { decision: "approved", reviews: approvals })] });
    expect([cardsIn(nobody)[0].waitingOn, nobody.waiting]).toEqual([undefined, []]);
  });

  it("PRS-15: any of my PRs in Doing shows whom I asked, people and teams but not bots, approved or not", async () => {
    const shown = await mine(1, { requested: [alice, copilot, team] }, "failing");
    expect(shown.section).toBe("ci");
    expect(shown.waitingOn?.map((who) => [who.login, who.team])).toEqual([
      ["alice", false],
      ["acme/frontend", true],
    ]);
  });

  it("PRS-15, PRS-13: a PR the repo's rules block waits on nobody, so it's under no reviewer in Waiting, even when a mention brings it to Doing", async () => {
    const blocked = { decision: "approved" as const, mergeBlocked: true, ...asked };
    expect(groups(await shows({ mine: [pr(1, blocked)] }))).toEqual([[undefined, [[1, "wait_review"]]]]);
    const mentioned = await card({ mine: [pr(1, blocked)], mentions: [mention(1, [comment(alice, "@me ok?", 0.5)], { kind: "pr" })] });
    expect([mentioned.section, mentioned.waitingOn, mentioned.wait]).toEqual(["reply", undefined, undefined]);
  });

  it("PRS-15: whom my PR waits on survives grouping: under a stack I'm asked to review, and under an issue someone tagged me on", async () => {
    const approved = { decision: "approved" as const, ...asked, ...pushed(5) };
    const stacked = await cards({ reviews: [pr(1, { author: alice, head: "a-1" })], mine: [pr(2, { ...approved, base: "a-1", head: "a-2" })] });
    expect(stacked).toHaveLength(1);
    expect(stacked[0]).toMatchObject({ section: "review", wait: { reason: "review", tooLong: true } });
    expect(stacked[0].waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    const led = await card({ mine: [pr(3, { ...approved, ...closes })], mentions: [mention(50, [comment(alice, "@me which shops?", 0.5)])] });
    expect(led).toMatchObject({ kind: "issue", section: "reply", wait: { reason: "review", since: daysAgo(5) } });
    expect(led.waitingOn?.map((who) => who.login)).toEqual(["bob"]);
    // I owe the reply first, so nudging bob isn't fair yet [ATT-11].
    expect(led.wait?.tooLong).toBeUndefined();
  });

  it("PRS-15, ATT-04: on a stack, only the bottom PR's requests show", async () => {
    const shown = await cards({ mine: [pr(1, { decision: "approved" }), pr(2, { base: "branch-1", head: "branch-2", ...asked })] });
    expect(shown.map((item) => [item.number, item.section, item.waitingOn])).toEqual([[1, "ready", undefined]]);
  });

  it("WAI-02: a question waits on who my comments tag since the last answer, outside quotes, from their first tag", async () => {
    const thread = issue(70, [
      comment(me, "", 5, { tags: [tagged("carol")] }),
      comment(alice, "", 4),
      comment(me, "> @alice said so\n\n@bob @acme/frontend which shops?", 3, { tags: [tagged("bob"), { ...personAt("acme/frontend"), kind: "team" }] }),
      comment(bot, "labelled", 2.5),
      comment(me, "", 2, { asks: true, tags: [tagged("Bob"), tagged("me"), tagged("dave")] }),
    ]);
    const shown = await card({ involved: [thread] });
    expect(shown.section).toBe("wait_answer");
    expect(shown.waitingOn).toEqual([
      { login: "bob", team: false, avatarUrl: "https://github.com/bob.png?size=64", since: daysAgo(3) },
      { login: "acme/frontend", team: true, avatarUrl: undefined, since: daysAgo(3) },
      { login: "dave", team: false, avatarUrl: "https://github.com/dave.png?size=64", since: daysAgo(2) },
    ]);
    expect(shown.person).toBeUndefined();
  });

  it("WAI-02: a question that tags nobody waits on nobody", async () => {
    expect(await card({ involved: [issue(70, [comment(me, "@bob which shops?", 1)])] })).toMatchObject({ section: "wait_answer", waitingOn: undefined });
  });

  it("WAI-01: a message whose question and tags weren't read waits on nobody", async () => {
    const said = { author: me, createdAt: daysAgo(1) };
    expect(await cards({ involved: [conversationModel(key(70), me, [said])] })).toEqual([]);
    expect(await card({ involved: [conversationModel(key(70), me, [{ ...said, asks: true }])] })).toMatchObject({ section: "wait_answer" });
  });

  it("WAI-01, WAI-02: a statement that tags someone waits on them, unless only questions wait", async () => {
    const stated = issue(70, [comment(me, "@bob deployed to staging", 1, { tags: [tagged("bob")] })]);
    expect(await card({ involved: [stated] })).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "tagged", since: daysAgo(1) } });
    expect(await cards({ involved: [stated] }, onlyQuestions)).toEqual([]);
    expect(await cards({ involved: [issue(72, [comment(me, "deployed to staging", 1)])] })).toEqual([]);
    const both = issue(71, [comment(me, "@bob which shops?", 2, { tags: [tagged("bob")] }), comment(me, "found the logs", 1)]);
    expect(await card({ involved: [both] }, onlyQuestions)).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob" }], wait: { reason: "question" } });
  });

  it("WAI-01, WAI-02: an issue I opened waits on whom its opening tags, until someone comments", async () => {
    const opened = (messages: Message[], body: string) => issue(70, messages, { title: "Mine", opening: { author: me, createdAt: daysAgo(2), asks: body.includes("?"), tags: [tagged("bob")] } }, me);
    const byTag = opened([], "@bob please take a look");
    expect(await card({ involved: [byTag] })).toMatchObject({ section: "wait_answer", waitingOn: [{ login: "bob", since: daysAgo(2) }], wait: { reason: "tagged", since: daysAgo(2) } });
    expect(await cards({ involved: [byTag] }, onlyQuestions)).toEqual([]);
    expect(await card({ involved: [opened([], "@bob can you take a look?")] }, onlyQuestions)).toMatchObject({ wait: { reason: "question" } });
    // My comment after it keeps my words going; someone else's ends them.
    expect(await card({ involved: [opened([comment(me, "logs attached", 1)], "@bob please take a look")] })).toMatchObject({ waitingOn: [{ login: "bob" }] });
    expect(await cards({ involved: [opened([comment(bob, "on it", 1, { reacted: true })], "@bob please take a look")] })).toEqual([]);
    // When older comments weren't fetched, the opening isn't next to my last words.
    expect(await cards({ involved: [{ ...opened([comment(me, "logs attached", 1)], "@bob please take a look"), complete: false }] })).toEqual([]);
  });

  it("ATT-11: after 3 days work waits too long, and stays in Waiting, under whoever it waits on", async () => {
    const view = await shows({ mine: [pr(1, { ...asked, ...pushed(4) })], involved: [issue(71, [comment(me, "any news?", 5)])] });
    expect(groups(view)).toEqual([
      ["bob", [[1, "wait_review"]]],
      [undefined, [[71, "wait_answer"]]],
    ]);
    expect(cardsIn(view).map((item) => item.wait)).toEqual([
      { reason: "review", since: daysAgo(4), tooLong: true },
      { reason: "question", since: daysAgo(5), tooLong: true },
    ]);
    expect((await mine(2, { ...asked, ...pushed(2) })).wait).toEqual({ reason: "review", since: daysAgo(2) });
  });

  it("ATT-08, ATT-11: a nudge on my PR brings back its dismissal, but its wait still counts from my push", async () => {
    const waiting = { ...asked, ...pushed(4) };
    const h = await onMock({ mine: [pr(1, waiting)] });
    await h.service.dismiss(key(1));
    expect(cardsIn(await h.refresh({ mine: [pr(1, waiting)] }))).toEqual([]);
    const [nudged] = cardsIn(await h.refresh({ mine: [pr(1, { ...waiting, comments: [comment(me, "@bob any update?", 1)] })] }));
    expect(nudged).toMatchObject({ section: "wait_review", wait: { since: daysAgo(4), tooLong: true } });
  });

  it("ATT-08: my new question on a thread brings back its dismissal", async () => {
    const asking = [comment(me, "@bob which shops?", 2)];
    const h = await onMock({ involved: [issue(70, asking)] });
    await h.service.dismiss(key(70));
    expect(cardsIn(await h.refresh({ involved: [issue(70, asking)] }))).toEqual([]);
    expect(sections(cardsIn(await h.refresh({ involved: [issue(70, [...asking, comment(me, "and which version?", 1)])] })))).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-11, PRS-15: my PR in Doing waits too long on whom I asked only when nudging them is fair", async () => {
    const old = { ...asked, ...pushed(5) };
    expect(await mine(1, { ...old, decision: "approved" })).toMatchObject({ section: "ready", wait: { reason: "review", since: daysAgo(5), tooLong: true } });
    const unfair = await cards({
      mine: [pr(2, old, "failing"), pr(3, { ...old, conflicts: true }), pr(4, { ...old, decision: "approved" }, "pending"), pr(5, old, "pending"), pr(6, old)],
      mentions: [mention(6, [comment(alice, "@me which one?", 0.5)], { kind: "pr" })],
    });
    expect(unfair.map((item) => [item.number, item.section, item.wait?.tooLong])).toEqual([
      [6, "reply", undefined],
      [2, "ci", undefined],
      [4, "ready", undefined],
      [3, "upstream", undefined],
      [5, "wait_ci", undefined],
    ]);
  });
});

describe("answered", () => {
  it("ATT-16: a recent comment after mine on my issue, without a mention, is mine, with Reply and 👍 on it", async () => {
    const shown = await card({ involved: [issue(70, [comment(me, "which shops?", 2), comment(alice, "Only **the Danish** one", 0.5)], { title: "Mine" }, me)] });
    expect(shown).toMatchObject({ section: "answered", person: { login: "alice", snippet: "Only the Danish one", since: daysAgo(0.5) }, chips: [], othersActivityAt: daysAgo(0.5) });
    expect(offers(shown)).toEqual(["Reply ↗", "Acknowledge"]);
    expect(sheetDetail(shown, "acknowledge")).toBe("Reacts to alice's comment, which clears it");
    expect(shown.person?.comments?.map((c) => c.body)).toEqual(["Only **the Danish** one"]);
  });

  it("ATT-16, MEN-02, WAI-01: replying with a question makes it wait again, an untagged statement doesn't; a 👍 on the answer clears it", async () => {
    const replied = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, which version?", 0.5)]);
    expect(sections(await cards({ involved: [replied] }))).toEqual([[70, "wait_answer"]]);
    const stated = issue(72, [comment(me, "which shops?", 2), comment(alice, "Danish", 1), comment(me, "thanks, looking", 0.5)]);
    expect(await cards({ involved: [stated] })).toEqual([]);
    const reacted = issue(71, [comment(me, "which shops?", 2), comment(alice, "Danish", 1, { reacted: true })]);
    expect(await cards({ involved: [reacted] })).toEqual([]);
  });

  it("ATT-16, MEN-05: a bot commenting after my question doesn't answer it", async () => {
    expect(sections(await cards({ involved: [issue(70, [comment(me, "?", 1), comment(bot, "labelled", 0.5)])] }))).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-17: replies on someone else's thread that don't tag me are left out, unless I allow it", async () => {
    const thread = issue(70, [comment(me, "which shops?", 2), comment(alice, "Danish", 0.5)]);
    expect(await cards({ involved: [thread] })).toEqual([]);
    expect(await card({ involved: [thread] }, follow)).toMatchObject({ section: "answered", person: { login: "alice" } });
  });

  it("ATT-16, ATT-17: even when allowed, only comments from the last mentionDays count", async () => {
    expect(await cards({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "+1", 40)])] }, follow)).toEqual([]);
    const shown = await card({ involved: [issue(70, [comment(me, "same here", 400), comment(alice, "+1", 300), comment(bob, "fixed in 2.4?", 2)])] }, follow);
    expect(shown).toMatchObject({ section: "answered", person: { login: "bob" } });
    expect(shown.person?.comments?.map((c) => c.author)).toEqual(["bob"]);
  });

  it("ATT-16: on my own issue, any recent comment is an update, even if I never commented", async () => {
    const mineIssue = issue(70, [comment(alice, "can't reproduce", 1)], { title: "Mine" }, me);
    expect(await card({ involved: [mineIssue] })).toMatchObject({ section: "answered", person: { login: "alice" } });
    expect(await cards({ involved: [{ ...mineIssue, comments: [comment(alice, "old", 60)] }] })).toEqual([]);
  });

  it("ATT-16: a conversation comment on my PR leads it, with Reply and 👍", async () => {
    const thread = issue(1, [comment(bob, "could you split this?", 0.2)], { title: "PR 1", kind: "pr" }, me);
    const shown = await card({ mine: [pr(1, asked)], involved: [thread] });
    expect(shown).toMatchObject({ section: "answered", person: { login: "bob" } });
    expect(offers(shown)).toEqual(["Reply ↗", "Acknowledge"]);
  });

  it("PRS-08: a PR I handed over stays out, even with comments after mine", async () => {
    const thread = issue(1, [comment(bob, "?", 0.2)], { title: "PR 1", kind: "pr" }, me);
    expect(await cards({ mine: [pr(1, { assignees: [bob] })], involved: [thread] })).toEqual([]);
  });

  it("PRS-08: a change assigned to my handle on another host was handed over; my handle in another case is mine", async () => {
    expect(await cards({ mine: [pr(1, { assignees: [personAt("me", "gitlab.com")] })] })).toEqual([]);
    expect(await cards({ mine: [pr(1, { assignees: [personAt("ME")] })] })).toHaveLength(1);
  });

  it("ATT-11: a question on my own issue stays however old; on someone else's, only while fresh", async () => {
    const shown = await card({ involved: [issue(70, [comment(me, "still needed?", 45)], { title: "Mine" }, me)] });
    expect(shown).toMatchObject({ section: "wait_answer", wait: { reason: "question", since: daysAgo(45), tooLong: true } });
    expect(await cards({ involved: [issue(71, [comment(me, "still needed?", 45)])] })).toEqual([]);
  });

  it("ATT-16: once my comment is out of the last ones on someone else's thread, the conversation has moved on", async () => {
    expect(await cards({ involved: [issue(70, [comment(alice, "", 3), comment(bob, "", 2)])] })).toEqual([]);
  });

  it("ATT-16: a thread both searches found is listed once", async () => {
    const mineIssue = issue(70, [comment(me, "still needed?", 5)], { title: "Mine" }, me);
    expect(sections(await cards({ involved: [mineIssue, mineIssue] }))).toEqual([[70, "wait_answer"]]);
  });

  it("ATT-03, ATT-16: an answer on an issue my PR closes leads its card", async () => {
    const shown = await cards({
      mine: [pr(1, { ...closes, ...asked })],
      involved: [issue(50, [comment(me, "which shops?", 2), comment(alice, "Danish", 1)], { title: "Issue 50" }, me)],
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ kind: "issue", section: "answered", person: { login: "alice" } });
    expect(offers(shown[0])).toEqual(["Reply ↗", "Acknowledge"]);
  });
});

describe("mentions", () => {
  it("MEN-01: lists a thread where a person mentioned me and is waiting", async () => {
    const shown = await card({ mentions: [mention(80, [comment(alice, "hey @me can you check the login flow?", 3)])] });
    expect(shown).toMatchObject({ section: "reply", person: { login: "alice", avatarUrl: alice.avatarUrl, bot: false } });
    expect(offers(shown)).toEqual(["Reply ↗", "Acknowledge"]);
    expect(shown.person?.snippet).toContain("@me can you check");
  });

  it("MEN-01: a mention on my own PR makes it a reply", async () => {
    const shown = await cards({ mine: [pr(1, {}, "failing")], mentions: [mention(1, [comment(alice, "@me why?", 1)], { kind: "pr" })] });
    expect(shown.map((item) => [item.section, offers(item)])).toEqual([["reply", ["Reply ↗", "Acknowledge"]]]);
  });

  it.each([
    ["replying", mention(80, [comment(alice, "@me ?", 3), comment(me, "done", 2)])],
    ["reacting", mention(81, [comment(alice, "@me ?", 3, { reacted: true })])],
    ["submitting a review", mention(82, [comment(alice, "@me anything harmful here?", 3)], { kind: "pr", reviews: [{ by: me, at: daysAgo(1) }] })],
    ["a 👍 on the description", mention(86, [], { opening: messageModel(alice, "@me please look", daysAgo(5), { id: "I_86", reacted: true }) })],
  ])("MEN-02, MEN-07: %s clears a mention", async (_name, conversation) => {
    expect(await cards({ mentions: [conversation] })).toEqual([]);
  });

  it("MEN-02: a review before the mention doesn't clear it", async () => {
    expect(await cards({ mentions: [mention(83, [comment(alice, "@me one more thing", 1)], { kind: "pr", reviews: [{ by: me, at: daysAgo(3) }] })] })).toHaveLength(1);
  });

  it("MEN-01, MEN-02: someone else's reply under my handle on another host doesn't clear a mention, and theirs may be one", async () => {
    const otherMe = personAt("me", "gitlab.com");
    const asking = comment(alice, "@me ?", 3);
    expect(await cards({ mentions: [mention(80, [asking, comment(me, "", 2)])] })).toEqual([]);
    expect((await card({ mentions: [mention(80, [asking, comment(otherMe, "", 2)])] })).person?.login).toBe("alice");
    expect((await card({ mentions: [mention(80, [comment(otherMe, "@me ?", 2)])] })).section).toBe("reply");
  });

  it("MEN-05, MEN-06: a bot counts only when it opened an unresolved thread, marked as a bot", async () => {
    const said = mention(84, [comment(bot, "@me deploy finished", 1)], { kind: "pr" });
    expect(await cards({ mentions: [said] })).toEqual([]);
    const opened = { ...said, threads: [{ resolved: false, openedBy: bot, messages: [comment(bot, "@me this leaks a token", 1)] }] };
    const shown = await card({ mentions: [opened] });
    expect(shown).toMatchObject({ number: 84, person: { bot: true, login: "reviewbot" } });
    expect(shown.person?.snippet).toContain("leaks a token");
  });

  it("MEN-07: offers 👍 for every waiting comment, including a description that mentions me", async () => {
    const node = mention(85, [comment(alice, "@me first", 2), comment(bob, "@me and this", 1)], { opening: messageModel(bob, "@me see below", daysAgo(3), { id: "I_85" }) });
    const shown = await card({ mentions: [node] });
    expect(sheetDetail(shown, "acknowledge")).toBe("Pick which of the 3 waiting comments to react to");
    expect(shown.person?.comments?.map((c) => [c.id, c.author])).toEqual([
      ["I_85", "bob"],
      [node.comments[0].id, "alice"],
      [node.comments[1].id, "bob"],
    ]);
  });

  it("MEN-07: without comment ids there is nothing to react to, so only Reply", async () => {
    expect(offers(await card({ mentions: [mention(87, [comment(alice, "@me ?", 1, { id: undefined })])] }))).toEqual(["Reply ↗"]);
  });
});

describe("history", () => {
  const merged = (number: number, title: string, days: number, fields: Partial<MergedChange> = {}) => mergedChangeModel(key(number), daysAgo(days), { title, url: "u", ...fields });
  const closed = (number: number, title: string, days: number, fields = {}) => closedIssueModel(key(number), daysAgo(days), { title, url: "u", ...fields });
  const reviewed = (number: number, title: string, labels: string[] = []) => ({ key: key(number), repo: REPO, number, title, url: "u", mergedAt: daysAgo(3), mergedBy: null, author: alice, labels });
  // History as the screen shows it, once GitHub's History has `history`.
  const history = async (found: MockHas["history"]) => (await shows({}, { history: found })).history;
  const byNumber = (items: Item[]) => [...items].sort((a, b) => a.number - b.number);

  it("HIS-01, ATT-03: lists closed issues with the PRs GitHub links or whose description closes them, and lone merged PRs", async () => {
    const shown = await history({
      closed: [closed(60, "Backups", 1)],
      merged: [merged(61, "Verify backups", 1, { linked: [key(60)] }), merged(62, "Step", 1, { closing: [key(60)] }), merged(63, "Fix VAT", 2)],
    });
    expect(shown.map((item) => [item.number, item.section, item.closedAt, item.children.map((child) => child.number)])).toEqual([
      [60, "done", daysAgo(1), [61, 62]],
      [63, "done", daysAgo(2), []],
    ]);
  });

  it("HIS-05: says who merged my PR when it wasn't me, alone or under the issue it closed", async () => {
    const by = (number: number, login: string | null) => merged(number, "Step", 1, { mergedBy: login ? personAt(login) : null });
    expect(byNumber(await history({ merged: [by(70, "dave"), by(71, "ME"), by(72, null)] })).map((item) => [item.number, item.mergedBy])).toEqual([
      [70, "dave"],
      [71, undefined],
      [72, undefined],
    ]);
    const [issue] = await history({ closed: [closed(60, "Backups", 1)], merged: [{ ...by(61, "dave"), linked: [key(60)] }] });
    expect(issue.children.map((child) => [child.number, child.mergedBy])).toEqual([[61, "dave"]]);
  });

  it("ATT-22: merged PRs carry their branch, alone or under their issue, so a session left on it finds its row", async () => {
    const branches = closedBranches({
      history: await history({
        closed: [closed(60, "Backups", 1)],
        merged: [merged(61, "Verify", 3, { head: "verify-backups", linked: [key(60)] }), merged(62, "Fix VAT", 2, { head: "fix-vat" })],
      }),
    });
    expect([branches.get(`${REPO}\0verify-backups`), branches.get(`${REPO}\0fix-vat`)]).toEqual([key(61), key(62)]);
  });

  it("HIS-02, ATT-19: lists PRs I reviewed apart from my own work, with their author", async () => {
    expect(await history({ reviewed: [reviewed(63, "Onboarding")] })).toMatchObject([{ section: "reviewed", person: { login: "alice", role: "author" } }]);
  });

  it("HIS-04: tells each finished item's kind from its type, labels or title, on a chip", async () => {
    const shown = await history({
      closed: [
        closed(60, "Backups", 1, { type: "Bug", labels: ["enhancement"] }),
        closed(64, "Notes", 5),
        closed(66, "Planner", 5, { type: "Epic" }),
        closed(67, "fix: renderer", 5, { type: "Spike", labels: ["bug"] }),
      ],
      merged: [merged(61, "chore: tidy", 2), merged(62, "Speed up", 3, { labels: ["kind/feature"] }), merged(63, "Tidy", 4), merged(68, "refactor: one pipeline", 4)],
      reviewed: [reviewed(65, "Onboarding", ["bug"])],
    });
    expect(byNumber(shown).map((item) => [item.number, chips(item)])).toEqual([
      [60, ["bug"]],
      [61, ["task"]],
      [62, ["feature"]],
      [63, []],
      [64, []],
      [65, ["bug"]],
      [66, ["epic"]],
      [67, ["spike"]],
      [68, ["debt"]],
    ]);
  });

  it("HIS-03: a not planned issue is marked, and the PRs that referred to it are listed on their own", async () => {
    const shown = await history({ closed: [closed(60, "Dark mode", 1, { notPlanned: true })], merged: [merged(61, "Spike dark mode", 2, { linked: [key(60)] })] });
    expect(shown.map((item) => [item.number, item.notPlanned, item.children.length])).toEqual([
      [60, true, 0],
      [61, undefined, 0],
    ]);
  });
});

describe("next up", () => {
  const nextUp = { nextUp: { priority: { field: "Priority" }, effort: { field: "Effort", order: ["Tiny", "Small", "Medium", "Large"] }, scope: { field: "Scope" } } };
  const priorities = ["🌋 P0 Urgent", "🏔 P1 High", "🏕P2 Medium", "🏝 P3 Low"];
  const options = { Priority: priorities };
  const nextUpOf = (live: MockHas["live"], config: Record<string, unknown> = {}) => shows(live, { config });

  it("NXT-01, NXT-02: orders unclaimed issues by priority, then effort, then age", async () => {
    const view = await nextUpOf(
      {
        unclaimed: [
          pickable(1, { Priority: "🏝 P3 Low", Effort: "🦑 Large (1-2w)" }, created(50), options),
          pickable(2, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, created(5), options),
          pickable(3, { Priority: "🏝 P3 Low", Effort: "🐇 Small (0.5-2d)" }, created(20), options),
          pickable(4, { Priority: "🏔 P1 High", Effort: "🦑 Large (1-2w)" }, {}, options),
          pickable(5, {}),
        ],
      },
      nextUp,
    );
    expect(view.unclaimed.map((issue) => issue.number)).toEqual([4, 3, 2, 1, 5]);
    expect(view.unclaimed[0]).toMatchObject({ work: { name: "bug", kind: "bug" }, priority: "🏔 P1 High", effort: "🦑 Large (1-2w)", defaultBranch: "main" });
  });

  it("NXT-15: tells each issue's kind as History does: its type, else its labels, else its title, and a type it doesn't know by name", async () => {
    const labelled = (number: number, type: string | undefined, title: string, ...labels: string[]) => pickable(number, {}, { type, title, labels });
    const view = await nextUpOf({
      unclaimed: [
        labelled(1, undefined, "Calendar drops events", "bug"),
        labelled(2, "Epic", "Planner"),
        labelled(3, undefined, "Old tables", "tech debt"),
        labelled(4, "Spike", "fix: faster PDFs", "bug"),
        labelled(5, undefined, "Devcontainers"),
      ],
    });
    expect(Object.fromEntries(view.unclaimed.map((issue) => [issue.number, issue.work]))).toEqual({
      1: { name: "bug", kind: "bug" },
      2: { name: "epic", kind: "epic" },
      3: { name: "debt", kind: "debt" },
      4: { name: "spike" },
      5: undefined,
    });
  });

  it("NXT-10: says which open PRs already close an issue, and where its priority ranks", async () => {
    const opened = { openChanges: [{ number: 9, url: `https://github.com/${REPO}/pull/9`, author: alice }] };
    const view = await nextUpOf({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }, opened, options), pickable(2, {})] }, nextUp);
    expect(view.unclaimed[0]).toMatchObject({ priorityRank: 1, openPrs: [{ number: 9, author: "alice" }] });
    expect(view.unclaimed[1]).toMatchObject({ priorityRank: undefined, openPrs: [] });
  });

  it("NXT-10: tints priority with its org's colors, and leaves the card to rank it where the org colored none", async () => {
    const colors = { "🏔 P1 High": "ORANGE" as const, "🏝 P3 Low": "GRAY" as const };
    const priority = (number: number, value: string, colored: boolean) => pickable(number, {}, { fields: [{ name: "Priority", value, options: priorities, ...(colored ? { colors } : {}) }] });
    const shown = async (colored: boolean) =>
      (await nextUpOf({ unclaimed: [priority(1, "🏔 P1 High", colored), priority(2, "🏝 P3 Low", colored)] }, nextUp)).unclaimed.map((issue) => issue.priorityColor);
    expect(await shown(true)).toEqual(["ORANGE", "GRAY"]);
    expect(await shown(false)).toEqual([undefined, undefined]);
  });

  it("NXT-02: ranks each issue's priority by its own org's order, as two orgs may order the same field differently", async () => {
    // globex lists Low first: its Low is its top priority, and acme's High its second.
    const elsewhere = pickable(2, { Priority: "Low" }, { repo: "globex/api", key: "globex/api#2" }, { Priority: ["Low", "High"] });
    const view = await nextUpOf({ unclaimed: [pickable(1, { Priority: "🏔 P1 High" }, {}, options), elsewhere] }, nextUp);
    expect(view.unclaimed.map((issue) => [issue.number, issue.priorityRank])).toEqual([
      [2, 0],
      [1, 1],
    ]);
  });

  it("NXT-12, NXT-03: puts each issue on its open projects with its Status, and lists those projects with every status in board order", async () => {
    const statuses = [
      { name: "Backlog", color: "GRAY" as const },
      { name: "Todo", color: "BLUE" as const },
    ];
    const view = await nextUpOf({
      unclaimed: [
        pickable(1, {}, { boards: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }] }),
        pickable(2, {}, { boards: [{ id: "P_ideas", title: "Ideas" }] }),
        pickable(3, {}, { boards: [] }),
        // Projects weren't read: unknown, not "on none".
        pickable(4, {}),
      ],
      boardStatuses: { P_todo: statuses, P_ideas: statuses },
    });
    expect(Object.fromEntries(view.unclaimed.map((issue) => [issue.number, issue.projects]))).toEqual({
      1: [{ id: "P_todo", title: "TODO", status: "Todo", color: "BLUE" }],
      2: [{ id: "P_ideas", title: "Ideas" }],
      3: [],
      4: undefined,
    });
    expect(view.projects.map((project) => [project.title, project.statuses.map((status) => status.name)])).toEqual([
      ["Ideas", ["Backlog", "Todo"]],
      ["TODO", ["Backlog", "Todo"]],
    ]);
    // Unknown matches no tick, so a project filter hides it rather than call it on no project.
    expect(Object.fromEntries(view.unclaimed.map((issue) => [issue.number, projectFilterIds(issue)]))).toEqual({ 1: ["status:P_todo:Todo"], 2: ["nostatus:P_ideas"], 3: ["noproject"], 4: [] });
  });

  it("NXT-06: lists issues assigned to me, ranked the same way", async () => {
    expect((await nextUpOf({ assigned: [pickable(7, { Effort: "Large" }), pickable(8, { Effort: "Tiny" })] }, nextUp)).assigned.map((issue) => issue.number)).toEqual([8, 7]);
  });

  it("NXT-04: reads only the configured fields", async () => {
    expect((await nextUpOf({ unclaimed: [pickable(1, { Scope: "🔙 Backend", Other: "x" })] }, nextUp)).unclaimed[0]).toMatchObject({ scope: "🔙 Backend", priority: undefined });
  });

  it("NXT-04: until I choose, uses the fields named Priority, Effort and Scope, whatever their case; null turns one off", async () => {
    const lower = { priority: priorities };
    const issues = { unclaimed: [pickable(1, { priority: "🏝 P3 Low", Scope: "🔙 Backend" }, {}, lower), pickable(2, { priority: "🏔 P1 High", Effort: "Small" }, {}, lower)] };
    expect((await nextUpOf(issues)).unclaimed.map((issue) => [issue.number, issue.priority, issue.effort, issue.scope, issue.priorityRank])).toEqual([
      [2, "🏔 P1 High", "Small", undefined, 1],
      [1, "🏝 P3 Low", undefined, "🔙 Backend", 3],
    ]);
    const off = await nextUpOf(issues, { nextUp: { priority: null, scope: { field: "Effort" } } });
    expect(off.unclaimed.map((issue) => [issue.number, issue.priority, issue.scope])).toEqual([
      [1, undefined, undefined],
      [2, undefined, "Small"],
    ]);
  });

  it("NXT-09: keeps each source that found an issue", async () => {
    expect((await nextUpOf({ unclaimed: [pickable(1, {}, { sources: ["org:acme", "repo:acme/shop"] })] })).unclaimed[0].sources).toEqual(["org:acme", "repo:acme/shop"]);
  });
});

describe("the preview", () => {
  it("covers every section with the preview's made-up GitHub and what others did there", async () => {
    // Changed by others comes from what an earlier refresh noted, not the searches [HIS-06, HIS-07].
    const h = harness({}, { state: { hosts: { [GITHUB_HOST]: { changes: { ...EMPTY_LEDGER, events: fixtureChanges(NOW), gotIt: fixtureGotIt(NOW) } } } } });
    await h.start();
    const view = await now(h.service);
    // Every section but Wrap up, which the screen builds from its sessions [ATT-22].
    const shown = new Set([...cardsIn(view), ...view.history].map((item) => item.section));
    expect([...shown].sort()).toEqual(
      Object.keys(SECTIONS)
        .filter((id) => id !== "wrap")
        .sort(),
    );
  });
});

describe("what isn't known", () => {
  // A PR of mine that's approved, passing and current, as changeModel makes it, unless `fields` says otherwise.
  const known = (fields: Partial<Change> = {}) => card({ mine: [changeModel(key(1), me, fields)] });

  it("PRS-04: one whose behind count or checks weren't read is neither offered Merge nor Auto-merge, and no chip says so", async () => {
    for (const fields of [{ behindBy: undefined }, { behindBy: undefined, checks: "pending" as const }, { checks: undefined }]) {
      const shown = await known({ ...fields, unread: true, autoMergeAllowed: true });
      expect([shown.section, offers(shown)]).toEqual(["ready", []]);
      expect(chips(shown)).not.toContain("CI passed");
    }
  });

  it.each(["checks", "conflicts", "mergeBlocked", "behindBy"] as const)("PRS-04, PRS-14: an approved change with unknown %s is neither offered Merge nor said to have passed", async (fact) => {
    const shown = await known({ [fact]: undefined });
    expect([shown.section, offers(shown), chips(shown)]).toEqual(["ready", [], ["approved"]]);
  });

  it("PRS-12, PRS-04: an unknown review decision isn't an approval; with nobody asked, only asking someone is offered", async () => {
    expect(offers(await known({ decision: "undecided" }))).toEqual(["Request review", "Merge"]);
    const unknown = await known({ decision: undefined });
    expect([unknown.section, offers(unknown)]).toEqual(["needs_reviewer", ["Request review"]]);
  });

  it("PRS-04: one its provider calls approved is ready, though nobody reviewed it and nobody is asked to", async () => {
    const shown = await known({ decision: "approved", reviews: [], requested: [] });
    expect([shown.section, offers(shown), chips(shown)]).toEqual(["ready", ["Merge"], ["approved", "CI passed"]]);
  });

  it("PRS-04, PRS-10: while the provider works out whether it may merge, the card says so and offers neither Merge, Auto-merge nor a block", async () => {
    const checking = { checking: true, mergeBlocked: undefined };
    for (const fields of [checking, { checking: true }, { ...checking, checks: "pending" as const, autoMergeAllowed: true }]) {
      const shown = await known(fields);
      expect([shown.section, offers(shown)]).toEqual(["ready", []]);
    }
    expect((await known({ ...checking, autoMergeAllowed: true })).chips).toEqual([
      { text: "approved", tone: "good" },
      { text: "checking if it can merge", tone: "neutral" },
    ]);
    const nobodyAsked = await known({ ...checking, decision: "undecided" });
    expect([offers(nobodyAsked), chips(nobodyAsked)]).toEqual([["Request review"], ["checking if it can merge"]]);
  });

  it("FRESH-01: one whose verdict is being worked out is asked about again soon, as running checks are, and one that's merely unknown isn't", async () => {
    for (const [before, again] of [
      [{ checking: true, mergeBlocked: undefined }, true],
      [{ mergeBlocked: undefined }, false],
      [{}, false],
    ] as const) {
      const h = await onMock({ mine: [changeModel(key(1), me, before)] });
      h.serve({ mine: [changeModel(key(1), me, { checks: "failing" })] });
      await h.advance(5 * MINUTE);
      expect([before, cardsIn(await now(h.service))[0].section]).toEqual([before, again ? "ci" : "ready"]);
    }
  });

  it("PRS-04: a provider that doesn't choose how per merge names no method, whatever is configured", async () => {
    expect(sheetDetail(await known(), "merge")).toBe("Merges #1 into main (squash) now");
    const shown = await card({ mine: [changeModel(key(1), me, { mergeMethods: [] })] }, { mergeMethods: { [REPO]: "rebase" } });
    expect([offers(shown), sheetDetail(shown, "merge")]).toEqual([["Merge"], "Merges #1 into main now"]);
  });

  it.each([
    [3, "3 behind main"],
    [true, "behind main"],
  ] as const)("PRS-04, UPS-07: behind (%s) is updated first, unless the provider says it may merge; either way the card says so", async (behindBy, text) => {
    for (const fields of [{ behindBy }, { behindBy, mergesBehind: false }]) expect(chips(await known(fields))).toEqual(["approved", text]);
    expect(offers(await known({ behindBy, mergesBehind: false }))).toEqual(["Update branch"]);
    const merges = await known({ behindBy, mergesBehind: true });
    expect([merges.section, offers(merges), chips(merges)]).toEqual(["ready", ["Merge"], ["approved", text]]);
    expect(offers(await known({ behindBy, decision: "undecided" }))).toEqual(["Request review"]);
    expect(offers(await known({ behindBy, decision: "undecided", mergesBehind: true }))).toEqual(["Request review", "Merge"]);
  });

  it("PRS-04: an unknown behind isn't merged, whatever the provider would merge", async () => {
    expect(offers(await known({ behindBy: undefined, mergesBehind: true }))).toEqual([]);
  });

  it("UPS-02: a stacked one behind its parent, counted or not, is out of sync whatever the provider would merge", async () => {
    const shown = await card({ mine: [changeModel(key(1), me), changeModel(key(2), me, { base: "branch-1", behindBy: true, mergesBehind: true, decision: "undecided" })] });
    expect(shown.children[0]).toMatchObject({ attention: true, chips: [{ text: "2/2" }, { text: "no reviewer" }, { text: "behind #1" }] });
  });

  it("REV-02: a review asked for again is marked so, though my review itself isn't known", async () => {
    expect(chips(await card({ reviews: [changeModel(key(1), alice, { decision: "undecided", requested: [me], askedAgain: {} })] }))).toEqual(["review again"]);
  });
});

describe("every state of my PRs", () => {
  // Every combination of what a PR of mine may be, known or not, each on its own branch off main: the facts a card's section
  // and actions hang on, in each situation it may be in.
  const facts: Partial<Change>[] = [];
  for (const checks of ["passing", "failing", "pending", "none", undefined] as const)
    for (const decision of ["approved", "changes_requested", "undecided", undefined] as const)
      for (const conflicts of [false, true, undefined])
        for (const mergeBlocked of [false, true, undefined]) for (const behindBy of [0, 3, undefined]) facts.push({ checks, decision, conflicts, mergeBlocked, behindBy });
  const situations: Partial<Change>[] = [];
  for (const draft of [false, true])
    for (const [autoMergeAllowed, autoMerge] of [
      [false, false],
      [true, false],
      [true, true],
    ])
      for (const requested of [[], [bob]]) for (const checking of [false, true]) situations.push({ draft, autoMergeAllowed, autoMerge, requested, checking });
  const unknown = (state: Partial<Change>) => state.checking || [state.checks, state.decision, state.conflicts, state.mergeBlocked, state.behindBy].includes(undefined);

  it("ATT-02, PRS-04, PRS-10, PRS-11: each is on the screen, and neither a draft nor one whose verdict isn't known is offered Merge or Auto-merge", async () => {
    const offered = { Merge: 0, "Auto-merge": 0 };
    for (const situation of situations) {
      const states = facts.map((fact) => ({ ...situation, ...fact }));
      const shown = new Map((await cards({ mine: states.map((state, index) => pr(index + 1, state)) })).map((item) => [item.number, offers(item)]));
      expect(shown.size).toBe(states.length);
      for (const [index, state] of states.entries())
        for (const offer of shown.get(index + 1)!.filter((offer) => offer === "Merge" || offer === "Auto-merge")) {
          expect(unknown(state) || state.draft, JSON.stringify(state)).toBe(false);
          offered[offer]++;
        }
    }
    expect(offered.Merge).toBeGreaterThan(0);
    expect(offered["Auto-merge"]).toBeGreaterThan(0);
  });
});
