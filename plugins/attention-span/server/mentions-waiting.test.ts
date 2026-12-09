import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, type Item, liftActive } from "../shared/attention";
import { alsoWaitingOn, nudgeList } from "../shared/item-view";
import { waitingClear } from "../shared/still";
import { agent, changeModel, conversationModel, messageModel, personAt, sheetActions, sheetDetail } from "../shared/test-builders";
import type { Change, Conversation, Message, Person } from "./model";
import type { MockHas } from "./mock/source";
import { at, now, onMock, START } from "./test-harness";
import { app, card } from "../client/test-app";

// Mentions waiting on me, and my work waiting on others [MEN-01…MEN-07, WAI-01…WAI-04]: where the server puts each and whom
// it names, on the mock; what a 👍 reaches, in the app over a made-up GitHub.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

const REPO = "acme/shop";
const key = (number: number) => `${REPO}#${number}`;
const daysAgo = (days: number) => at(-days * 86_400_000);
const [me, alice, bob] = [personAt("me"), personAt("alice"), personAt("bob")];
const bot: Person = { ...personAt("reviewbot"), kind: "bot" };
const copilot: Person = { ...personAt("copilot"), kind: "bot" };
const team: Person = { ...personAt("acme/frontend"), kind: "team" };
// A PR of mine, undecided and passing, pushed `days` ago, asking these to review.
const pr = (number: number, days: number, requested: Person[], fields: Partial<Change> = {}) =>
  changeModel(key(number), me, { id: `PR_${number}`, title: `PR ${number}`, decision: "undecided", lastCommitAt: daysAgo(days), pushedAt: daysAgo(days), requested, ...fields });
let ids = 0;
const said = (author: Person, body: string, days: number, fields: Partial<Message> = {}) => messageModel(author, body, daysAgo(days), { id: `c${++ids}`, ...fields });
// `by`'s issue #`number`, opened 20 days ago, with these comments.
const thread = (number: number, comments: Message[], fields: Partial<Conversation> = {}, by = alice) =>
  conversationModel(key(number), by, comments, { title: `Issue ${number}`, url: `https://github.com/${REPO}/issues/${number}`, opening: { author: by, createdAt: daysAgo(20) }, ...fields });
// alice's issue where my last words, `days` ago, ask a question tagging these.
const asked = (number: number, days: number, ...tags: Person[]) => thread(number, [said(me, "which shops?", days, { tags })]);
const shown = async (live: MockHas["live"], config: Record<string, unknown> = {}) => now((await onMock(live, { config: { orgs: ["acme"], ...config } })).service);
const cards = (view: AttentionView) => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
const numbers = (items: Item[]) => items.map((item) => item.number);
const groups = (view: AttentionView) => view.waiting.map((group) => [group.who?.login ?? null, numbers(group.items)]);
const waitsOn = (item: Item | undefined) => [item?.section, item?.wait?.reason, item?.waitingOn?.map((who) => who.login)];

describe("mentions", () => {
  it("MEN-01, MEN-03: someone who tagged me and waits is a reply in their words, on someone else's draft too", async () => {
    const view = await shown({ mentions: [thread(80, [said(alice, "hey @me can you check the login flow?", 3)]), thread(81, [said(bob, "@me early look?", 1)], { kind: "pr" })] });
    expect(cards(view).map((item) => [item.number, item.section, item.person?.login])).toEqual([
      [81, "reply", "bob"],
      [80, "reply", "alice"],
    ]);
    expect([card(view, 80)?.person?.snippet, sheetActions(card(view, 80)!)]).toEqual([expect.stringContaining("@me can you check"), ["Reply ↗", "Acknowledge"]]);
  });

  it("MEN-02: replying or reacting clears a mention; a review before the mention doesn't", async () => {
    const asking = () => said(alice, "@me one more thing?", 2);
    const cleared = await shown({
      mentions: [
        thread(80, [asking(), said(me, "done", 1)]),
        thread(
          81,
          [asking()].map((one) => ({ ...one, reacted: true })),
        ),
      ],
    });
    expect(cards(cleared)).toEqual([]);
    const reviewedBefore = await shown({ mentions: [thread(82, [asking()], { kind: "pr", reviews: [{ by: me, state: "commented", at: daysAgo(3) }] })] });
    expect(numbers(cards(reviewedBefore))).toEqual([82]);
  });

  it("MEN-05, MEN-06: a bot counts only where it opened a thread I need to resolve, and is marked as a bot", async () => {
    const statement = thread(84, [said(bot, "@me deploy finished", 1)], { kind: "pr" });
    expect(cards(await shown({ mentions: [statement] }))).toEqual([]);
    const opened = { ...statement, threads: [{ resolved: false, openedBy: bot, messages: [said(bot, "@me this leaks a token", 1)] }] };
    expect(cards(await shown({ mentions: [opened] }))[0]?.person).toMatchObject({ login: "reviewbot", bot: true, snippet: expect.stringContaining("leaks a token") });
  });

  it("MEN-07: 👍 offers every comment waiting on me, the description too, and reacts to those I pick there, which clears it", async () => {
    const description = messageModel(bob, "@me see below", at(-3 * 86_400_000), { id: "I_85" });
    const mention = thread(85, [said(alice, "@me first", 2), said(bob, "@me and this", 1)], { opening: description });
    const a = await app({ has: { live: { mentions: [mention] } } });
    const item = card(a.view(), 85)!;
    expect(sheetDetail(item, "acknowledge")).toBe("Pick which of the 3 waiting comments to react to");
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).acknowledge(item, ["I_85", ...mention.comments.map((one) => one.id!)]));
    const onGitHub = a.github.has.live.mentions![0];
    expect([card(a.view(), 85)?.chips[0]?.text, [onGitHub.opening, ...onGitHub.comments].map((one) => one.reacted)]).toEqual(["acknowledged", [true, true, true]]);
    await a.refresh();
    expect(card(a.view(), 85)).toBeUndefined();
  });
});

describe("Waiting", () => {
  it("WAI-01: grouped by whom it waits on, whoever blocks most first, bots after people, work nobody holds up last, oldest first in each", async () => {
    const view = await shown({
      mine: [pr(1, 2, [bob]), pr(4, 1, [team]), pr(2, 6, [copilot])],
      involved: [asked(70, 3, alice, bob), asked(71, 4)],
    });
    expect(groups(view)).toEqual([
      ["bob", [70, 1]],
      ["alice", [70]],
      ["acme/frontend", [4]],
      ["copilot", [2]],
      [null, [71]],
    ]);
    expect(waitsOn(card(view, 1))).toEqual(["wait_review", "review", ["bob"]]);
    expect(card(view, 1)?.wait?.since).toBe(daysAgo(2));
  });

  it("WAI-01: in a group, work whose session needs me comes first, then one working", async () => {
    const view = await shown({ mine: [1, 2, 3].map((number) => pr(number, 5 - number, [bob])) });
    const agents = [agent("b", key(2), { status: "running" }), agent("c", key(3), { requiresAttention: true })];
    expect(numbers(liftActive(view.waiting[0].items, agents))).toEqual([3, 2, 1]);
  });

  it("WAI-01: a PR waits for review only once someone's asked; a thread once my last words ask or tag, or only a question when I choose", async () => {
    const statement = thread(72, [said(me, "@bob deployed to staging", 1, { tags: [bob] })]);
    const view = await shown({ mine: [pr(1, 1, [])], involved: [statement, thread(73, [said(me, "deployed to staging", 1)]), asked(74, 1)] });
    expect([groups(view), waitsOn(card(view, 72))]).toEqual([
      [
        ["bob", [72]],
        [null, [74]],
      ],
      ["wait_answer", "tagged", ["bob"]],
    ]);
    expect(card(view, 1)?.section).not.toMatch(/^wait/);
    expect(groups(await shown({ involved: [statement, asked(74, 1)] }, { onlyQuestionsWait: true }))).toEqual([[null, [74]]]);
  });

  it("WAI-01, WAI-02: an issue I opened waits on whom its opening tags, until someone else comments", async () => {
    const opened = (comments: Message[]) => thread(70, comments, { opening: { author: me, createdAt: daysAgo(2), body: "@bob please take a look", tags: [bob] } }, me);
    expect(waitsOn(cards(await shown({ involved: [opened([said(me, "logs attached", 1)])] }))[0])).toEqual(["wait_answer", "tagged", ["bob"]]);
    expect(groups(await shown({ involved: [opened([said(bob, "on it", 1, { reacted: true })])] }))).toEqual([]);
  });

  it("WAI-02: it waits on reviewers I asked, then whoever asked for changes once I pushed, and whom my question tags; nobody where none of those", async () => {
    const changes = { decision: "changes_requested" as const, reviews: [{ by: alice, state: "changes_requested" as const, at: daysAgo(2) }] };
    const view = await shown({ mine: [pr(1, 1, [bob, alice]), pr(2, 1, [bob], changes)], involved: [asked(70, 1, bob), asked(71, 1)] });
    expect([1, 2, 70, 71].map((number) => card(view, number)?.waitingOn?.map((who) => who.login))).toEqual([["bob", "alice"], ["alice", "bob"], ["bob"], undefined]);
  });

  it("WAI-02, WAI-03: a card under one person names whom else it waits on; their nudge copies oldest first, led by why and how long", async () => {
    const view = await shown({ mine: [pr(5, 2 / 24, [bob, alice], { title: "Retire v1", url: "https://x/5" }), pr(7, 5 / 24, [bob], { title: "Round prices", url: "https://x/7" })] });
    const group = view.waiting.find((one) => one.who?.login === "bob")!;
    expect(alsoWaitingOn(card(view, 5)!, group.who ?? undefined)).toEqual(["alice"]);
    expect(nudgeList(group.items, new Date(START))).toBe("- Review 5h: [Round prices](https://x/7)\n- Review 2h: [Retire v1](https://x/5)");
  });

  it("WAI-03: a review on a card its issue leads copies the pull request's link, not the issue's", async () => {
    const issue = { key: key(90), repo: REPO, number: 90, title: "Issue 90", url: "https://x/issues/90" };
    const view = await shown({ mine: [pr(5, 2 / 24, [bob], { title: "Retire v1", url: "https://x/5", linkedIssues: [issue], closing: [key(90)] })] });
    const group = view.waiting.find((one) => one.who?.login === "bob")!;
    expect([numbers(group.items), nudgeList(group.items, new Date(START))]).toEqual([[90], "- Review 2h: [Retire v1](https://x/5)"]);
  });

  it("WAI-04: Waiting is calm only once a refresh confirmed nothing waits, not after one that failed", async () => {
    const h = await onMock({});
    expect(waitingClear(await now(h.service))).toBe(true);
    h.mock.fail();
    await h.refresh({});
    expect(waitingClear(await now(h.service))).toBe(false);
  });
});
