import type { Change, Conversation, Issue, ItemRef } from "../model";
import { coverage, type Dressing, madeUp } from "./made-up";
import { sheetDetails } from "./preview-github";
import type { MockHas } from "./source";

// A made-up GitLab for previews, beside the made-up GitHub, with a project of the same path and one person of the same
// login as there [ATT-05, WAI-01].

const host = "gitlab.com";
const GROUPS = ["acme", "acme/platform", "ops"];
const PROJECTS = ["acme/shop", "acme/platform/billing", "ops/infra/runner"];

const ref = (path: string, number: number, title: string, sigil: "!" | "#" = "!"): ItemRef => ({
  key: `${host}/${path}${sigil}${number}`,
  repo: `${host}/${path}`,
  number,
  title,
  url: `https://${host}/${path}/-/${sigil === "!" ? "merge_requests" : "issues"}/${number}`,
});

function live(now: Date): MockHas["live"] {
  const { ago, person } = madeUp(host, now);
  const me = person("me");
  const change = (path: string, number: number, title: string, fields: Partial<Change> = {}): Change => ({
    ...ref(path, number, title),
    id: `gid://gitlab/MergeRequest/${number}`,
    draft: false,
    createdAt: ago(4),
    updatedAt: ago(1),
    author: me,
    assignees: [],
    head: `branch-${number}`,
    headCommit: `sha-${number}`,
    base: "main",
    fromFork: false,
    defaultBranch: "main",
    mergeMethods: [],
    autoMergeAllowed: false,
    autoMerge: false,
    lastCommitAt: ago(2),
    checks: "passing",
    conflicts: false,
    mergeBlocked: false,
    checking: false,
    decision: "undecided",
    requested: [],
    reviews: [],
    threads: [],
    comments: [],
    linkedIssues: [],
    closing: [],
    ...fields,
  });
  const talk = (path: string, number: number, title: string, by: string, text: string): Conversation => ({
    ...ref(path, number, title, "#"),
    kind: "issue",
    opening: { author: me, createdAt: ago(5) },
    comments: [{ id: `note-${number}`, author: person(by), body: text, createdAt: ago(0.1), tags: [me], mention: { text, at: text.indexOf("@me") } }],
    complete: true,
    threads: [],
    reviews: [],
  });
  // "priority::1" and the like, as they rank.
  const issue = (path: string, number: number, title: string, labels: string[] = [], more: Partial<Issue> = {}): Issue => ({
    ...ref(path, number, title, "#"),
    createdAt: ago(number),
    labels,
    sources: [`org:${path.split("/")[0]}`],
    openChanges: [],
    fields: labels.flatMap((label) => (label.includes("::") ? [{ name: label.split("::")[0], value: label.split("::")[1], rank: Number(/\d+/.exec(label)?.[0] ?? 1) - 1 }] : [])),
    ...more,
  });
  const closer = { number: 12, url: ref("acme/platform/billing", 12, "").url, author: person("bob") };
  const ready = { decision: "approved", behindBy: 0, merging: { squash: false } } as const;
  return {
    mine: [
      change("acme/shop", 31, "Cache the tax tables", { decision: "changes_requested", reviews: [{ by: person("bob"), state: "changes_requested", at: ago(1) }], behindBy: true }),
      change("acme/platform/billing", 33, "Split the billing worker", { draft: true }),
      change("acme/platform/billing", 34, "Try the ledger in memory", { draft: true, updatedAt: ago(40) }),
      // Ready: merged behind its target, updated first, being rebased, failed to, and with CI running.
      change("acme/platform/billing", 41, "Post payouts nightly", { ...ready, behindBy: true, mergesBehind: true, merging: { squash: true, fixed: true } }),
      change("acme/platform/billing", 43, "Show tax per line", { ...ready, behindBy: true }),
      change("acme/platform/billing", 45, "Drop the old exporter", { ...ready, behindBy: true, checking: true, rebasing: true, mergeBlocked: undefined }),
      change("ops/infra/runner", 12, "Cache the toolchain", { ...ready, behindBy: true, mergeError: "Rebase failed: Rebase locally, resolve all conflicts, then push the branch." }),
      change("ops/infra/runner", 14, "Start runners on demand", { ...ready, checks: "pending", autoMergeAllowed: true }),
      change("acme/platform/billing", 47, "Name the invoice fields", { behindBy: 0 }),
      change("acme/platform/billing", 35, "Send invoices in batches", { requested: [person("bob")], decision: "undecided" }),
      change("acme/shop", 37, "Move the exporter off cron", { checks: "failing", requested: [person("carol")] }),
      change("acme/platform/billing", 39, "Charge in the ledger's currency", {
        checks: "none",
        decision: "approved",
        mergeBlocked: true,
        manualJob: { url: `https://${host}/acme/platform/billing/-/pipelines/8` },
      }),
      change("acme/platform/billing", 49, "Round payouts down", {
        checks: "none",
        nothingRan: true,
        mergeBlocked: true,
        requested: [person("bob")],
        decision: "approved",
        pipelineMissing: { url: `https://${host}/acme/platform/billing/-/merge_requests/49/pipelines` },
      }),
      // A stack whose upper change fails, so the card shows its rows.
      change("ops/infra/runner", 9, "Pin the runner image", { requested: [person("carol")] }),
      change("ops/infra/runner", 10, "Read the image from the registry", { base: "branch-9", checks: "failing", requested: [person("carol")] }),
    ],
    reviews: [change("acme/platform/billing", 12, "Round invoices per currency", { author: person("bob"), requested: [me] })],
    mentions: [talk("acme/shop", 14, "Prices round wrong in yen", "bob", "@me is this the same rounding as the invoices?")],
    assigned: [issue("acme/shop", 40, "Tax report misses refunds", ["bug", "priority::2"]), issue("ops/infra/runner", 3, "Runner leaves its cache behind", ["bug"])],
    unclaimed: [
      issue("acme/platform/billing", 21, "Payouts stop at month's end", ["priority::1", "effort::2 days", "scope::ledger"], { type: "incident" }),
      issue("acme/platform/billing", 18, "Invoices without a due date", ["priority::2", "effort::1 day", "scope::invoices", "bug"], { openChanges: [closer] }),
      issue("ops/infra/runner", 52, "Keep runner logs for a month", ["priority::3", "feature"]),
      issue("acme/shop", 60, "Name the tax tables", [], { type: "task" }),
    ],
  };
}

function history(now: Date): MockHas["history"] {
  const { ago, person } = madeUp(host, now);
  return {
    merged: [{ ...ref("acme/shop", 28, "Load the tax tables once"), mergedAt: ago(0.2), mergedBy: person("me"), labels: [], linked: [], closing: [] }],
    reviewed: [{ ...ref("acme/platform/billing", 11, "Store invoice totals"), author: person("bob"), mergedAt: ago(0.3), mergedBy: person("bob"), labels: [] }],
  };
}

export const gitLab: Dressing = {
  provider: "gitlab",
  host,
  login: "me",
  live,
  history,
  fields: [
    { name: "effort", options: ["1 day", "2 days"], orgs: [] },
    { name: "priority", options: ["1", "2", "3"], orgs: [] },
    { name: "scope", options: ["invoices", "ledger"], orgs: [] },
  ],
  status: (login) => (login ? { found: true, login, error: null } : { found: true, login: null, error: `it isn't signed in to ${host}` }),
  answers: {
    // All its failing jobs are in one pipeline.
    itemDetails: sheetDetails(true),
    // It has people to ask rather than teams.
    reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [], members: ["bob", "carol", "dave"].map((login) => ({ login, team: false })) }),
    myOrgs: async () => GROUPS,
    checkCoverage: coverage({ org: GROUPS, repo: PROJECTS }, (kind, name) => `${name} wasn't found as a ${kind === "org" ? "group" : "project"} on ${host}, or glab's account can't see it`),
  },
};
