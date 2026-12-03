import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitHub, type Issue, type PullRequest } from "../server/github/fake";
import type { HistoryFilter } from "../shared/attention";
import { historyWeeks } from "../shared/history-report";
import { type App, app } from "./test-app";

// History's weeks as the screen shows them, and what each week's copy button copies: finished work led by its kind, and what
// I reviewed when that's shown [HIS-01, HIS-02, HIS-03, HIS-04, HIS-06, HIS-07].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawn: (command: string, args: string[]) => {
    if (command !== "gh") throw new Error(`${command} ran`);
    return site.spawn(args);
  },
}));

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
// Seconds ago, so everything finished in one test shares this week, in the order given.
const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const weeks = (a: App, filter: HistoryFilter[] = []) => historyWeeks(a.view().history, filter);
const copied = (a: App, filter: HistoryFilter[] = []) => weeks(a, filter).weeks[0]?.copy.text;
const shownIn = (a: App, filter: HistoryFilter[], part: "done" | "reviewed" | "changed") => weeks(a, filter).weeks.flatMap((week) => week[part].map((item) => item.number));

// The app once these were finished: my PRs merged and my issues closed by me, unless said, a second apart.
async function finished(...done: (PullRequest | Issue | [PullRequest | Issue, { by?: string; reason?: string; ago?: number }])[]) {
  const a = await app();
  done.forEach((one, at) => {
    const [record, { by = "me", reason, ago } = {}] = Array.isArray(one) ? one : [one];
    site.closed(record, by, { merged: record.kind === "PullRequest", ...(reason ? { reason } : {}), when: ago ? new Date(Date.now() - ago).toISOString() : secondsAgo(done.length - at) });
  });
  await a.refresh();
  return a;
}
const mine = (number: number, fields: Partial<Issue> = {}) => site.issue(number, { assignees: ["me"], ...fields });

describe("History's weeks and their copy", () => {
  // An issue of mine phil took over, a note until I clear it.
  const takenOver = async (a: App, number: number) => {
    const handed = site.issues.find((one) => one.number === number)!;
    site.assigned(handed, "phil", "me", false);
    site.assigned(handed, "phil", "phil");
    await a.refresh();
  };
  // A bug fix of mine, an issue closed as not planned, a PR of alice's I reviewed, and issue #4 phil took over from me.
  async function aWeek() {
    mine(4, { title: "Handed" });
    const a = await finished(
      site.pr(1, { title: "Fix rounding", labels: ["bug"] }),
      [mine(2), { reason: "NOT_PLANNED" }],
      [site.pr(3, { author: "alice", title: "Reviewed", reviews: [site.review("me", "APPROVED")] }), { by: "alice" }],
    );
    await takenOver(a, 4);
    return a;
  }

  it("HIS-01, HIS-03, HIS-07: Finished only by default, and unread notes never; the copy leaves out issues closed as not planned", async () => {
    const a = await aWeek();
    expect([weeks(a).weeks.length, shownIn(a, [], "done"), shownIn(a, [], "reviewed"), shownIn(a, [], "changed")]).toEqual([1, [2, 1], [], []]);
    expect(weeks(a).weeks[0].copy).toEqual({ text: "- 🐞 [Fix rounding](https://github.com/acme/shop/pull/1)", links: 1 });
    expect(shownIn(a, ["changed"], "changed")).toEqual([]);
  });

  it("HIS-02, HIS-03: with Reviewed shown, the copy has both lists under their headings", async () => {
    const a = await aWeek();
    expect(shownIn(a, ["reviewed"], "reviewed")).toEqual([3]);
    expect(weeks(a, ["reviewed"]).weeks[0].copy).toEqual({
      text: "## Finished\n\n- 🐞 [Fix rounding](https://github.com/acme/shop/pull/1)\n\n## Reviewed\n\n- 🔀 [Reviewed](https://github.com/acme/shop/pull/3)",
      links: 2,
    });
  });

  it("HIS-06, HIS-07: work someone took over shows once its note is cleared, when asked, never in the copy", async () => {
    const a = await aWeek();
    const note = a.view().history.find((item) => item.section === "changed")!;
    await a.tap(() => a.actions.itemActions(a.view(), a.sessions()).act(note, "got_it"));
    expect([shownIn(a, ["changed"], "changed"), weeks(a, ["changed"]).weeks[0].copy.links]).toEqual([[4], 1]);
  });

  it("HIS-07: a week of only what the filter hides isn't shown, but keeps the Filter button; unread notes alone keep nothing", async () => {
    const reviewed = await finished([site.pr(3, { author: "alice", reviews: [site.review("me", "APPROVED")] }), { by: "alice" }]);
    expect([weeks(reviewed), weeks(reviewed, ["reviewed"]).weeks.length]).toEqual([{ weeks: [], anything: true }, 1]);
    site = gitHub({ now: Date.now });
    mine(4);
    const note = await app();
    await takenOver(note, 4);
    expect([note.view().history.map((item) => item.section), weeks(note)]).toEqual([["changed"], { weeks: [], anything: false }]);
  });

  it("HIS-01: newest week first, each from its Monday", async () => {
    const a = await finished([site.pr(1), { ago: 20 * DAY }], site.pr(2));
    const shown = weeks(a).weeks;
    expect(shown.map((week) => week.done[0].number)).toEqual([2, 1]);
    expect(shown.map((week) => week.monday.getDay())).toEqual([1, 1]);
  });

  it("HIS-02, HIS-03, HIS-04: each copied list goes by kind, epics and features first, issues of a type it doesn't know, then of none, PRs of no kind last; newest first within each", async () => {
    const a = await finished(
      site.pr(1, { title: "Plain PR" }),
      site.pr(2, { title: "fix: rounding" }),
      mine(3, { title: "Spike", type: "Spike" }),
      site.pr(4, { title: "chore: bump deps" }),
      site.pr(5, { title: "Older feature", labels: ["enhancement"] }),
      mine(6, { title: "Plain issue" }),
      mine(7, { title: "Debt", type: "Debt" }),
      mine(8, { title: "Epic", type: "Epic" }),
      site.pr(9, { title: "Newer feature", labels: ["enhancement"] }),
      [site.pr(10, { author: "alice", title: "Reviewed bug", labels: ["bug"], reviews: [site.review("me", "APPROVED")] }), { by: "alice" }],
      [site.pr(11, { author: "alice", title: "Reviewed plain", reviews: [site.review("me", "APPROVED")] }), { by: "alice" }],
    );
    expect(copied(a, ["reviewed"])?.split("\n")).toEqual([
      "## Finished",
      "",
      "- 🏔️ [Epic](https://github.com/acme/shop/issues/8)",
      "- 🚀 [Newer feature](https://github.com/acme/shop/pull/9)",
      "- 🚀 [Older feature](https://github.com/acme/shop/pull/5)",
      "- 🐞 [fix: rounding](https://github.com/acme/shop/pull/2)",
      "- 🧾 [Debt](https://github.com/acme/shop/issues/7)",
      "- 🔧 [chore: bump deps](https://github.com/acme/shop/pull/4)",
      "- [Spike](https://github.com/acme/shop/issues/3)",
      "- [Plain issue](https://github.com/acme/shop/issues/6)",
      "- 🔀 [Plain PR](https://github.com/acme/shop/pull/1)",
      "",
      "## Reviewed",
      "",
      "- 🐞 [Reviewed bug](https://github.com/acme/shop/pull/10)",
      "- 🔀 [Reviewed plain](https://github.com/acme/shop/pull/11)",
    ]);
  });

  it("HIS-03: escapes brackets in titles so the link stays intact", async () => {
    expect(copied(await finished(site.pr(1, { title: "[WIP] Fix a\\b" })))).toBe("- 🔀 [\\[WIP\\] Fix a\\\\b](https://github.com/acme/shop/pull/1)");
  });
});

describe("the kind of work", () => {
  // What leads the copied line of a PR of mine with these labels and title, or of an issue of mine with this type besides.
  async function marks(cases: { labels?: string[]; title?: string; type?: string | null }[]) {
    const records = cases.map(({ type, ...fields }, n) => (type === undefined ? site.pr(n + 1, { title: `t${n}`, ...fields }) : mine(n + 1, { title: `t${n}`, type, ...fields })));
    const a = await finished(...records);
    const lines = copied(a).split("\n");
    return records.map((record) =>
      lines
        .find((line) => line.endsWith(`/${record.number})`))!
        .replace(/ ?\[.*$/, "")
        .replace(/^- ?/, ""),
    );
  }

  it("HIS-04: reads the issue type first, then labels, then a Conventional Commit title", async () => {
    expect(
      await marks([
        { type: "Bug", labels: ["enhancement"], title: "feat: x" },
        { labels: ["enhancement"], title: "fix: x" },
        { labels: ["help wanted"], title: "fix(api)!: drop v1" },
        { title: "chore: bump deps" },
        { title: "docs: explain the config" },
        { title: "refactor(pdf)!: one pipeline" },
      ]),
    ).toEqual(["🐞", "🚀", "🐞", "🔧", "🔧", "🧾"]);
  });

  it("HIS-04: an issue type it doesn't know decides by its own name, over labels and title; a blank one doesn't", async () => {
    expect(await marks([{ type: "Spike", labels: ["bug"], title: "fix: x" }, { type: " Research / Spike " }, { type: "constructor" }, { type: "  ", labels: ["bug"] }])).toEqual(["", "", "", "🐞"]);
  });

  it("HIS-04: tells epics and debt by type, label and title", async () => {
    const labels = ["epic", "debt", "tech debt", "Technical Debt", "refactor", "kind/tech-debt"].map((label) => ({ labels: [label] }));
    expect(await marks([{ type: "Epic" }, { type: "Debt" }, { type: "Refactor" }, ...labels])).toEqual(["🏔️", "🧾", "🧾", "🏔️", "🧾", "🧾", "🧾", "🧾", "🧾"]);
  });

  it("HIS-04: bug beats epic beats feature beats debt beats task among labels", async () => {
    expect(
      await marks([{ labels: ["chore", "enhancement", "bug", "epic"] }, { labels: ["enhancement", "epic"] }, { labels: ["tech debt", "enhancement"] }, { labels: ["chore", "refactor"] }]),
    ).toEqual(["🐞", "🏔️", "🚀", "🧾"]);
  });

  it("HIS-04: matches whole names under common wrappers and emoji, in any case", async () => {
    const bugs = ["Bug", "type: bug", "kind/bug", "Type: Bug 🐞", "🐛 bug", "bug report", "T-Bug"];
    const features = ["feature request", "Enhancement", "kind/feature"];
    expect(await marks([...bugs, ...features].map((label) => ({ labels: [label] })))).toEqual([...bugs.map(() => "🐞"), ...features.map(() => "🚀")]);
  });

  it("HIS-04: doesn't guess from names that only mention a kind, or a prefix anywhere but the title's start", async () => {
    const labels = ["not a bug", "bug bash", "debug", "needs regression test", "feature-flag", "docs", "ci", "area/test", "good first issue", "debt collection", "constructor"];
    const titles = ["Fix VAT on credit notes", "Make the fix: part two", "wip: try things", "constructor: x"];
    const all = [...labels.map((label) => ({ labels: [label] })), ...titles.map((title) => ({ title }))];
    expect(await marks(all)).toEqual(all.map(() => "🔀"));
  });
});
