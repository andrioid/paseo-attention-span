import { describe, expect, it } from "vitest";
import { AttentionConfig } from "../shared/config";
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

  it.each(["checks", "conflicts", "mergeBlocked", "behindBy"] as const)("PRS-04, PRS-14: an approved change with unknown %s is neither offered Merge nor said to have passed", (fact) => {
    const item = mine({ [fact]: undefined });
    expect(item).toMatchObject({ section: "ready", actions: [] });
    expect(item.chips.map((chip) => chip.text)).toEqual(["approved"]);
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
