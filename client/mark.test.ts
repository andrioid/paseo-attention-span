import { describe, expect, it } from "vitest";
import { change, item } from "../shared/test-builders";
import { stackMark, stateMark } from "./mark";

describe("PR state marks", () => {
  const closedAt = "2026-11-17T00:00:00Z";
  const cards = {
    OPEN: item("o/r#1", "ci"),
    DRAFT: item("o/r#1", "drafts", { draft: true }),
    CLOSED: item("o/r#1", "wrap", { closedAt, closedUnmerged: true }),
    MERGED: item("o/r#1", "done", { closedAt }),
  };

  it.each(Object.keys(cards) as (keyof typeof cards)[])("ATT-05, ATT-06: %s has the same mark on a card and in a stack", (state) => {
    expect(stackMark({ state, draft: true })).toEqual(stateMark(cards[state]));
  });

  it("ATT-05, ATT-06: each state's mark is its own", () => {
    expect(new Set(Object.values(cards).map((card) => JSON.stringify(stateMark(card)))).size).toBe(4);
  });

  it("ATT-06: legacy rows use their own merge and draft facts, independently of their parent", () => {
    expect(stackMark({ draft: false })).toEqual(stateMark(cards.OPEN));
    expect(stackMark({ draft: true })).toEqual(stateMark(cards.DRAFT));
    expect(stackMark({ draft: true, mergedAt: closedAt })).toEqual(stateMark(cards.MERGED));
  });

  it("ATT-22: a PR closed without merging stays closed, including when marked as a draft", () => {
    expect(stateMark(item("o/r#1", "wrap", { closedAt, closedUnmerged: true, draft: true }))).toEqual(stateMark(cards.CLOSED));
    expect(stateMark(cards.CLOSED)).not.toEqual(stateMark(cards.MERGED));
  });

  it("HIS-03, HIS-07: a closed issue has one mark wherever it shows: purple when completed, grey circle-slash when not planned", () => {
    const completed = { icon: "issueClosed", tone: "good", color: "PURPLE" };
    const notPlanned = { icon: "notPlanned", tone: "neutral" };
    expect(stateMark(item("o/r#3", "done", { kind: "issue", closedAt, chips: [{ text: "bug", tone: "neutral" }] }))).toEqual(completed);
    expect(stateMark(item("o/r#4", "done", { kind: "issue", closedAt, notPlanned: true }))).toEqual(notPlanned);
    const note = (reason: "completed" | "not_planned") => item("o/r#5", "done", { kind: "issue", change: change("issue_closed", "o/r#5", { subject: "issue", reason }) });
    expect(stateMark(note("completed"))).toEqual(completed);
    expect(stateMark(note("not_planned"))).toEqual(notPlanned);
  });
});
