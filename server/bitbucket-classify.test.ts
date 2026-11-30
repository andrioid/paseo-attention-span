import { describe, expect, it } from "vitest";
import { AttentionConfig } from "../shared/config";
import { askAgainComment, BITBUCKET_ACTIONS, classifyBitbucket, classifyBitbucketHistory } from "./bitbucket-classify";
import { bbPrKey, type BbComment } from "./bitbucket-types";
import { fixtureBitbucket, fixtureBitbucketHistory } from "./fixture";

const now = new Date("2026-11-25T12:00:00Z");
const config = AttentionConfig.parse({});
const classify = (data = fixtureBitbucket(now)) => classifyBitbucket({ data, config, now });
const byNumber = (items: ReturnType<typeof classify>, number: number) => items.find((item) => item.number === number)!;

describe("Bitbucket classify", () => {
  it("SRC-03: puts Bitbucket PRs in the sections GitHub's rules choose, under a key GitHub's can't collide with", () => {
    const items = classify();
    expect(byNumber(items, 412)).toMatchObject({ section: "changes", key: "bitbucket.org/acme/billing#412", repo: "acme/billing", kind: "pr" });
    expect(byNumber(items, 415).section).toBe("ready");
    expect(byNumber(items, 418).section).toBe("wait_review");
    expect(byNumber(items, 421).section).toBe("ci");
    expect(byNumber(items, 430)).toMatchObject({ section: "review", repo: "acme/portal" });
    for (const item of items) expect(item.target.forge).toBe("bitbucket");
  });

  it("SRC-03: tells whom a PR waits on and why it needs me", () => {
    const items = classify();
    const changes = byNumber(items, 412);
    expect(changes.chips.map((chip) => chip.text)).toEqual(expect.arrayContaining(["changes requested", "2 unresolved"]));
    expect(changes.person).toMatchObject({ login: "Dana", role: "changes" });
    expect(byNumber(items, 418).waitingOn?.map((who) => who.login)).toEqual(["Lee"]);
    expect(byNumber(items, 418).wait?.reason).toBe("review");
    expect(byNumber(items, 421).chips.map((chip) => chip.text)).toContain("CI failing");
    expect(byNumber(items, 415).chips.map((chip) => chip.text)).toContain("approved");
  });

  it("SAFE-02: offers sessions, links and Ask again only, never another change on Bitbucket", () => {
    const items = classify();
    for (const item of items) for (const action of item.actions) expect(BITBUCKET_ACTIONS).toContain(action);
    expect(byNumber(items, 415).actions).toEqual([]);
    expect(byNumber(items, 412).actions).toEqual(["address"]);
    expect(byNumber(items, 421).actions).toEqual(["fix"]);
    expect(byNumber(items, 430).actions).toEqual(["review"]);
    expect(byNumber(items, 424)).toMatchObject({ section: "wait_reviewer", actions: ["ask_again"] });
  });

  it("SES-13: a ready PR offers Merge with agent once a land template gives a Bitbucket prompt, and nothing else changes", () => {
    expect(byNumber(classify(), 415).actions).not.toContain("land");
    const landing = (sessions: object) => classifyBitbucket({ data: fixtureBitbucket(now), config: AttentionConfig.parse({ sessions }), now });
    const items = landing({ land: { prompt: "/merge-pr {{number}}" } });
    expect(byNumber(items, 415).actions).toEqual(["land"]);
    for (const item of items.filter((item) => item.section !== "ready")) expect(item.actions).not.toContain("land");
    expect(byNumber(landing({ land: { github: { prompt: "/merge-pr" } } }), 415).actions).not.toContain("land");
  });

  it("SES-14: a repo's merge check failing alone leaves the PR ready for Merge with agent; with another failing, CI is failing", () => {
    const data = fixtureBitbucket(now);
    const pr = data.mine.find((candidate) => candidate.id === 415)!;
    const key = bbPrKey(pr);
    const lint = { state: "FAILED", name: "Commit Message Check" };
    const run = (statuses: { state: string; name: string }[], mergeChecks: Record<string, string[]>) =>
      byNumber(classifyBitbucket({ data: { ...data, statuses: { ...data.statuses, [key]: statuses } }, config: AttentionConfig.parse({ bitbucket: { mergeChecks }, sessions: { land: { prompt: "/merge-pr {{number}}" } } }), now }), 415);
    const repo = pr.destination.repository.full_name.toUpperCase();
    const ready = run([{ state: "SUCCESSFUL", name: "Build" }, lint], { [repo]: ["commit message check"] });
    expect(ready.section).toBe("ready");
    expect(ready.actions).toEqual(["land"]);
    expect(ready.chips.map((c) => c.text)).toContain("Commit Message Check left for merge");
    expect(run([{ state: "FAILED", name: "Build" }, lint], { [repo]: ["Commit Message Check"] }).section).toBe("ci");
    expect(run([lint], {}).section).toBe("ci");
    expect(run([lint], { "other/repo": ["Commit Message Check"] }).section).toBe("ci");
  });

  it("SRC-03: a push after requested changes hands the PR back to the reviewer", () => {
    const data = fixtureBitbucket(now);
    const pr = data.mine.find((candidate) => candidate.id === 412)!;
    data.comments[bbPrKey(pr)] = []; // no unresolved threads
    data.commits[bbPrKey(pr)] = now.toISOString();
    const item = byNumber(classify(data), 412);
    expect(item.section).toBe("wait_reviewer");
    expect(item.waitingOn?.map((who) => who.login)).toEqual(["Dana"]);
  });

  it("SRC-03: a resolved thread isn't left to address", () => {
    const data = fixtureBitbucket(now);
    const pr = data.mine.find((candidate) => candidate.id === 412)!;
    data.comments[bbPrKey(pr)] = data.comments[bbPrKey(pr)].map((comment): BbComment => ({ ...comment, resolution: { created_on: now.toISOString() } }));
    data.commits[bbPrKey(pr)] = now.toISOString();
    expect(byNumber(classify(data), 412).chips.map((chip) => chip.text)).not.toContain("2 unresolved");
  });

  it("REV-01: a review I've decided on leaves my list, unless I'm tagged", () => {
    const data = fixtureBitbucket(now);
    const review = data.reviewing[0];
    review.participants = review.participants.map((p) => (p.user.uuid === data.me.uuid ? { ...p, state: "approved" as const, approved: true, participated_on: "2026-11-24T12:00:00.000Z" } : p));
    expect(classify(data).some((item) => item.number === 430)).toBe(false);
    data.comments[bbPrKey(review)] = [{ id: 9, created_on: now.toISOString(), content: { raw: `@{${data.me.account_id}} can you look at this?` }, user: review.author }];
    const item = byNumber(classify(data), 430);
    expect(item.section).toBe("reply");
    expect(item.person?.snippet).toBe("@you can you look at this?");
  });

  // Others' PR 430, which I decided on a day ago; `state` is my decision, `pushed` when the author's latest commit is.
  const decidedOn = (state: "approved" | "changes_requested" | null, pushed?: string, comments: BbComment[] = []) => {
    const data = fixtureBitbucket(now);
    const review = data.reviewing[0];
    review.participants = review.participants.map((p) => (p.user.uuid === data.me.uuid ? { ...p, state, approved: state === "approved", participated_on: "2026-11-24T12:00:00.000Z" } : p));
    if (pushed) data.commits[bbPrKey(review)] = pushed;
    data.comments[bbPrKey(review)] = comments;
    return { data, review, item: classify(data).find((item) => item.number === 430) };
  };

  it("REV-02: a push after I asked for changes asks for my review again, focused on what changed since", () => {
    const { item } = decidedOn("changes_requested", "2026-11-25T09:00:00.000Z");
    expect(item).toMatchObject({ section: "review", actions: ["review"] });
    expect(item!.target.stack?.[0].reviewed).toEqual({ at: "2026-11-24T12:00:00.000Z" });
    expect(decidedOn("changes_requested", "2026-11-24T08:00:00.000Z").item).toBeUndefined();
  });

  it("REV-02: after an approval, only a push with the author's tag asks again; a push alone or a tag alone doesn't", () => {
    const tag = (data: ReturnType<typeof fixtureBitbucket>, by: BbComment["user"]): BbComment => ({ id: 9, created_on: "2026-11-25T10:00:00.000Z", content: { raw: `@{${data.me.account_id}} another look?` }, user: by });
    expect(decidedOn("approved", "2026-11-25T09:00:00.000Z").item).toBeUndefined();
    const base = fixtureBitbucket(now);
    const author = base.reviewing[0].author;
    const asked = decidedOn("approved", "2026-11-25T09:00:00.000Z", [tag(base, author)]).item!;
    expect(asked).toMatchObject({ section: "review", actions: ["review", "reply"] });
    expect(asked.target.stack?.[0].reviewed).toBeDefined();
    expect(decidedOn("approved", undefined, [tag(base, author)]).item).toMatchObject({ section: "reply" });
    expect(decidedOn("approved", undefined, [tag(base, author)]).item!.target.stack?.[0].reviewed).toBeUndefined();
  });

  it("REV-02: a decision Bitbucket reset on push is review again, not a first review", () => {
    const { item } = decidedOn(null, "2026-11-25T09:00:00.000Z");
    expect(item!.target.stack?.[0].reviewed).toEqual({ at: "2026-11-24T12:00:00.000Z" });
    // Never looked before: a first review.
    expect(byNumber(classify(), 430).target.stack?.[0].reviewed).toBeUndefined();
  });

  it("PRS-16: offers Ask again for reviewers who decided before my push, and once I've tagged them, waits on them again", () => {
    const data = fixtureBitbucket(now);
    const pr = data.mine.find((candidate) => candidate.id === 412)!;
    data.comments[bbPrKey(pr)] = [];
    data.commits[bbPrKey(pr)] = now.toISOString();
    const item = byNumber(classify(data), 412);
    expect(item.actions).toContain("ask_again");
    expect(item.askAgain).toEqual([expect.objectContaining({ login: "Dana", accountId: "acct-dana", decision: "changes_requested" })]);
    // Approved before my latest push too: 415's reviewers, with nothing pushed since, aren't offered.
    expect(byNumber(classify(data), 415).actions).not.toContain("ask_again");
    data.comments[bbPrKey(pr)] = [{ id: 20, created_on: now.toISOString(), content: { raw: askAgainComment(["acct-dana"], "Another look?") }, user: data.me }];
    const asked = byNumber(classify(data), 412);
    expect(asked.actions).not.toContain("ask_again");
    expect(asked.askAgain).toBeUndefined();
    expect(asked.waitingOn?.map((who) => who.login)).toEqual(["Dana"]);
    expect(asked.wait?.reason).toBe("re-review");
  });

  it("PRS-16: Ask again's comment tags each reviewer, then my words", () => {
    expect(askAgainComment(["a1", "b2"], "  Updated, another look?  ")).toBe("@{a1} @{b2} Updated, another look?");
  });

  it("MEN-02: my reply after a tag clears it", () => {
    const data = fixtureBitbucket(now);
    const review = data.reviewing[0];
    data.comments[bbPrKey(review)] = [
      { id: 9, created_on: "2026-11-25T10:00:00.000Z", content: { raw: `@{${data.me.account_id}} ping` }, user: review.author },
      { id: 10, created_on: "2026-11-25T11:00:00.000Z", content: { raw: "on it" }, user: data.me },
    ];
    expect(byNumber(classify(data), 430).section).toBe("review");
  });

  it("ATT-09: counts only what's in Doing, so a waiting PR isn't counted", () => {
    const sections = classify().map((item) => item.section);
    expect(sections).toContain("wait_review");
    expect(classify().filter((item) => ["changes", "ready", "ci", "review"].includes(item.section))).toHaveLength(4);
  });
});

describe("Bitbucket History", () => {
  it("BB-02, HIS-01, HIS-05: my merged PRs are Finished, saying who merged them when it wasn't me, keeping their branch", () => {
    const items = classifyBitbucketHistory(fixtureBitbucketHistory(now));
    const byDana = byNumber(items, 409);
    expect(byDana).toMatchObject({ section: "done", key: "bitbucket.org/acme/billing#409", kind: "pr", mergedBy: "Dana", closedAt: "2026-11-23T12:00:00.000Z" });
    expect(byDana.target).toMatchObject({ forge: "bitbucket", headRefName: "feature/pr-409" });
    expect(byNumber(items, 406).mergedBy).toBeUndefined();
  });

  it("BB-02, HIS-04: a PR's kind comes from its title, as Bitbucket has no labels", () => {
    const items = classifyBitbucketHistory(fixtureBitbucketHistory(now));
    expect(byNumber(items, 409).work?.kind).toBe("bug");
    expect(byNumber(items, 406).work?.kind).toBe("feature");
    expect(byNumber(items, 311).work).toBeUndefined();
  });

  it("BB-02, HIS-02: others' merged PRs I reviewed are Reviewed, with their author", () => {
    const reviewed = byNumber(classifyBitbucketHistory(fixtureBitbucketHistory(now)), 311);
    expect(reviewed).toMatchObject({ section: "reviewed", repo: "acme/portal", person: { login: "Lee", role: "author" } });
    expect(reviewed.mergedBy).toBe("Lee");
  });
});
