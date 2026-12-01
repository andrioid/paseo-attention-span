import { describe, expect, it } from "vitest";
import { AttentionConfig } from "../shared/config";
import { actionDetail } from "../shared/item-view";
import { changeModel, conversationModel, liveModel, personAt } from "../shared/test-builders";
import { classify } from "./classify";
import type { Change, LiveData } from "./model";

// The classifier on the models themselves, for what GitHub's payloads can't say; those are tested in classify.test.ts.

const NOW = new Date("2026-10-28T12:00:00Z");
const KEY = "acme/shop#1";
const me = personAt("me");
const run = (fields: Partial<LiveData>, config: Partial<AttentionConfig> = {}) => classify({ data: liveModel(me, fields), config: AttentionConfig.parse(config), now: NOW });
const mine = (fields: Partial<Change> = {}) => run({ mine: [changeModel(KEY, me, fields)] }).items[0];

describe("unknown facts", () => {
  it("PRS-04: everything known and fine offers Merge", () => {
    expect(mine()).toMatchObject({ section: "ready", actions: ["merge"], chips: [{ text: "approved" }, { text: "CI passed" }] });
  });

  it("PRS-04: one whose behind count or checks weren't read is neither offered Merge nor Auto-merge, and no chip says so", () => {
    for (const fields of [{ behindBy: undefined }, { behindBy: undefined, checks: "pending" as const }, { checks: undefined }]) {
      const item = mine({ ...fields, unread: true, autoMergeAllowed: true });
      expect([item.section, item.actions]).toEqual(["ready", []]);
      expect(item.chips.map(({ text }) => text)).not.toContain("can't tell if it can merge");
      expect(item.chips.map(({ text }) => text)).not.toContain("CI passed");
    }
  });

  it.each(["checks", "conflicts", "mergeBlocked", "behindBy"] as const)("PRS-04, PRS-14: an approved change with unknown %s is neither offered Merge nor said to have passed", (fact) => {
    const item = mine({ [fact]: undefined });
    expect(item).toMatchObject({ section: "ready", actions: [] });
    expect(item.chips).toMatchObject([{ text: "approved" }, { text: "can't tell if it can merge", tone: "neutral" }]);
  });

  it("PRS-12, PRS-04: an unknown review decision isn't an approval; with nobody asked, only asking someone is offered", () => {
    expect(mine({ decision: "undecided" })).toMatchObject({ section: "needs_reviewer", actions: ["request_review", "merge"] });
    expect(mine({ decision: undefined })).toMatchObject({ section: "needs_reviewer", actions: ["request_review"] });
  });

  it("PRS-14: with the required checks unknown, every check counts", () => {
    expect(mine({ checks: "failing" }).section).toBe("ci");
    expect(mine({ checks: "failing", requiredChecks: { required: 1, failing: 0, pending: 0 } }).section).toBe("ready");
  });

  it("WAI-01: a message whose question and tags weren't read waits on nobody", () => {
    const said = { author: me, createdAt: "2026-10-27T00:00:00Z" };
    expect(run({ involved: [conversationModel(KEY, me, [said])] }).items).toEqual([]);
    expect(run({ involved: [conversationModel(KEY, me, [{ ...said, asks: true }])] }).items[0]).toMatchObject({ section: "wait_answer" });
  });
});

describe("a verdict still being worked out", () => {
  const checking = { checking: true, mergeBlocked: undefined };

  it("PRS-04, PRS-10: an approved change says so, and is neither merged, auto-merged, blocked nor said to have passed", () => {
    const item = mine({ ...checking, autoMergeAllowed: true });
    expect(item).toMatchObject({ section: "ready", actions: [], chips: [{ text: "approved" }, { text: "checking if it can merge", tone: "neutral" }] });
    // Even when everything else is known and fine, or CI runs, or nobody is asked.
    expect(mine({ checking: true }).actions).toEqual([]);
    expect(mine({ ...checking, checks: "pending", autoMergeAllowed: true }).actions).toEqual([]);
    const nobodyAsked = mine({ ...checking, decision: "undecided" });
    expect(nobodyAsked).toMatchObject({ actions: ["request_review"], chips: [{ text: "checking if it can merge" }] });
  });

  it("FRESH-01: is asked about again soon, as running checks are, until it's known", () => {
    expect(run({ mine: [changeModel(KEY, me, checking)] }).checksRunning).toBe(true);
    expect(run({ mine: [changeModel(KEY, me)] }).checksRunning).toBeUndefined();
    expect(run({ mine: [changeModel(KEY, me, { mergeBlocked: undefined })] }).checksRunning).toBeUndefined();
  });
});

it("PRS-04: a provider that doesn't choose how per merge names no method, whatever is configured", () => {
  expect(mine().target.mergeMethod).toBe("squash");
  const [item] = run({ mine: [changeModel(KEY, me, { mergeMethods: [] })] }, { mergeMethods: { "acme/shop": "rebase" } }).items;
  expect([item.actions, item.target.mergeMethod]).toEqual([["merge"], undefined]);
  expect(actionDetail("merge", item)).toBe("Merges #1 into main now");
  expect(actionDetail("merge", mine())).toBe("Merges #1 into main (squash) now");
});

describe("behind its base", () => {
  it.each([
    [3, "3 behind main"],
    [true, "behind main"],
  ] as const)("PRS-04, UPS-07: behind (%s) is updated first, unless the provider says it may merge; either way the card says so", (behindBy, text) => {
    for (const fields of [{ behindBy }, { behindBy, mergesBehind: false }]) expect(mine(fields)).toMatchObject({ section: "ready", actions: ["update"], chips: [{ text: "approved" }, { text }] });
    expect(mine({ behindBy, mergesBehind: true })).toMatchObject({ section: "ready", actions: ["merge"], chips: [{ text: "approved" }, { text }] });
    const nobodyAsked = { behindBy, decision: "undecided" as const };
    expect(mine(nobodyAsked).actions).toEqual(["request_review"]);
    expect(mine({ ...nobodyAsked, mergesBehind: true }).actions).toEqual(["request_review", "merge"]);
  });

  it("UPS-02: a stacked one behind its parent, counted or not, is out of sync whatever the provider would merge", () => {
    const stack = [changeModel(KEY, me), changeModel("acme/shop#2", me, { base: "branch-1", behindBy: true, mergesBehind: true, decision: "undecided" })];
    const [item] = run({ mine: stack }).items;
    expect(item.children[0]).toMatchObject({ attention: true, chips: [{ text: "2/2" }, { text: "no reviewer" }, { text: "behind #1" }] });
  });

  it("PRS-04: an unknown one isn't merged, whatever the provider would merge", () => {
    expect(mine({ behindBy: undefined, mergesBehind: true }).actions).toEqual([]);
  });

  it("PRS-04: one its provider calls approved is ready, though nobody reviewed it and nobody is asked to", () => {
    expect(mine({ decision: "approved", reviews: [], requested: [] })).toMatchObject({ section: "ready", actions: ["merge"], chips: [{ text: "approved" }, { text: "CI passed" }] });
  });
});

describe("a review asked for again", () => {
  const alice = personAt("alice");
  const reviewed = { reviews: [{ by: me, state: "commented" as const, at: "2026-10-26T00:00:00Z", commit: "seen" }] };
  const asking = (fields: Partial<Change>) => run({ reviews: [changeModel(KEY, alice, { decision: "undecided", requested: [me], ...fields })] }).items[0];

  it("REV-02: is one the provider says is, not one I've merely reviewed", () => {
    expect(asking(reviewed)).toMatchObject({ section: "review", chips: [] });
    expect(asking(reviewed).target.stack![0].reviewed).toBeUndefined();
    const again = asking({ ...reviewed, askedAgain: {} });
    expect(again.chips).toMatchObject([{ text: "review again" }]);
    expect(again.target.stack![0].reviewed).toEqual({ at: "2026-10-26T00:00:00Z", oid: "seen" });
    // My review itself may not be known.
    expect(asking({ askedAgain: {} }).chips).toMatchObject([{ text: "review again" }]);
  });

  it("REV-02, ATT-08: asking again is others' activity, where its time is known", () => {
    expect(asking({ ...reviewed, askedAgain: {} }).othersActivityAt).toBe("2026-10-27T00:00:00Z");
    expect(asking({ ...reviewed, askedAgain: { since: "2026-10-28T00:00:00Z" } }).othersActivityAt).toBe("2026-10-28T00:00:00Z");
  });
});

describe("people of different providers with the same handle", () => {
  const otherMe = personAt("me", "gitlab.com");
  const at = (day: number) => `2026-10-${day}T00:00:00Z`;
  const mention = { text: "@me ?", at: 0 };

  it("MEN-01, MEN-02: someone else's reply under my handle doesn't clear a mention, and theirs may be one", () => {
    const asked = { author: personAt("alice"), createdAt: at(25), mention };
    expect(run({ mentions: [conversationModel(KEY, personAt("alice"), [asked, { author: me, createdAt: at(26) }])] }).items).toEqual([]);
    expect(run({ mentions: [conversationModel(KEY, personAt("alice"), [asked, { author: otherMe, createdAt: at(26) }])] }).items[0].person?.login).toBe("alice");
    expect(run({ mentions: [conversationModel(KEY, personAt("alice"), [{ author: otherMe, createdAt: at(26), mention }])] }).items[0].section).toBe("reply");
  });

  it("PRS-08: a change assigned to my handle elsewhere was handed over", () => {
    expect(mine({ assignees: [otherMe] })).toBeUndefined();
    expect(mine({ assignees: [personAt("ME")] })).toBeDefined();
  });

  it("WAI-02: both are waited on, where one person in two spellings is one", () => {
    const requested = [personAt("bob"), personAt("Bob"), personAt("bob", "gitlab.com")];
    expect(mine({ decision: "undecided", requested }).waitingOn?.map((who) => who.login)).toEqual(["bob", "bob"]);
  });
});
