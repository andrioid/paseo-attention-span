import { cantTellBehind, sameName } from "../../shared/names";
import type { Change, Conversation, HistoryData, Issue, ItemRef, LiveData, Person } from "../model";
import { type Asks, type Changes, type Source, Waiting } from "../source";

// Made-up GitLab data for previews, beside fixture.ts's GitHub, with a project of the same path and one person of the same
// login as there [ATT-05, WAI-01].

const HOST = "gitlab.com";
const DAY = 86_400_000;

// Its facts as of `now`: builders for what's there.
function on(now: Date) {
  const host = HOST;
  const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
  const who = (login: string): Person => ({ host, login, kind: "person" });
  const ref = (path: string, number: number, title: string, sigil: "!" | "#" = "!"): ItemRef => ({
    key: `${host}/${path}${sigil}${number}`,
    repo: `${host}/${path}`,
    number,
    title,
    url: `https://${host}/${path}/-/${sigil === "!" ? "merge_requests" : "issues"}/${number}`,
  });
  const change = (path: string, number: number, title: string, fields: Partial<Change> = {}): Change => ({
    ...ref(path, number, title),
    id: `gid://gitlab/MergeRequest/${number}`,
    draft: false,
    createdAt: ago(4),
    updatedAt: ago(1),
    author: who("me"),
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
    opening: { author: who("me"), createdAt: ago(5) },
    comments: [{ id: `note-${number}`, author: who(by), body: text, createdAt: ago(0.1), tags: [who("me")], mention: { text, at: text.indexOf("@me") } }],
    complete: true,
    threads: [],
    reviews: [],
  });
  return { ago, who, ref, change, talk };
}

function live(now: Date): LiveData {
  const { ago, who, ref, change, talk } = on(now);
  const none = { mentions: [], involved: [], assigned: [], unclaimed: [], ended: [], endedIssues: [], issues: {}, boardStatuses: {} };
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
  const closer = { number: 12, url: ref("acme/platform/billing", 12, "").url, author: who("bob") };
  const ready = { decision: "approved", behindBy: 0, merging: { squash: false } } as const;
  return {
    ...none,
    viewer: who("me"),
    mine: [
      change("acme/shop", 31, "Cache the tax tables", { decision: "changes_requested", reviews: [{ by: who("bob"), state: "changes_requested", at: ago(1) }], behindBy: true }),
      change("acme/platform/billing", 33, "Split the billing worker", { draft: true }),
      change("acme/platform/billing", 34, "Try the ledger in memory", { draft: true, updatedAt: ago(40) }),
      // Ready: merged behind its target, updated first, being rebased, failed to, and with CI running.
      change("acme/platform/billing", 41, "Post payouts nightly", { ...ready, behindBy: true, mergesBehind: true, merging: { squash: true, fixed: true } }),
      change("acme/platform/billing", 43, "Show tax per line", { ...ready, behindBy: true }),
      change("acme/platform/billing", 45, "Drop the old exporter", { ...ready, behindBy: true, checking: true, rebasing: true, mergeBlocked: undefined }),
      change("ops/infra/runner", 12, "Cache the toolchain", { ...ready, behindBy: true, mergeError: "Rebase failed: Rebase locally, resolve all conflicts, then push the branch." }),
      change("ops/infra/runner", 14, "Start runners on demand", { ...ready, checks: "pending", autoMergeAllowed: true }),
      change("acme/platform/billing", 47, "Name the invoice fields", { behindBy: 0 }),
      change("acme/platform/billing", 35, "Send invoices in batches", { requested: [who("bob")], decision: "undecided" }),
      change("acme/shop", 37, "Move the exporter off cron", { checks: "failing", requested: [who("carol")] }),
      change("acme/platform/billing", 39, "Charge in the ledger's currency", {
        checks: "none",
        decision: "approved",
        mergeBlocked: true,
        manualJob: { url: `https://${HOST}/acme/platform/billing/-/pipelines/8` },
      }),
      change("acme/platform/billing", 49, "Round payouts down", {
        checks: "none",
        nothingRan: true,
        mergeBlocked: true,
        requested: [who("bob")],
        decision: "approved",
        pipelineMissing: { url: `https://${HOST}/acme/platform/billing/-/merge_requests/49/pipelines` },
      }),
      // A stack whose upper change fails, so the card shows its rows.
      change("ops/infra/runner", 9, "Pin the runner image", { requested: [who("carol")] }),
      change("ops/infra/runner", 10, "Read the image from the registry", { base: "branch-9", checks: "failing", requested: [who("carol")] }),
    ],
    reviews: [change("acme/platform/billing", 12, "Round invoices per currency", { author: who("bob"), requested: [who("me")] })],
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

function history(now: Date): HistoryData {
  const { ago, who, ref } = on(now);
  const none = { reviewed: [], closed: [], referenced: {} };
  const merged = (path: string, number: number, title: string) => ({ ...ref(path, number, title), mergedAt: ago(0.2), mergedBy: who("me"), labels: [], linked: [], closing: [] });
  return {
    ...none,
    viewer: who("me"),
    merged: [merged("acme/shop", 28, "Load the tax tables once")],
    reviewed: [{ ...ref("acme/platform/billing", 11, "Store invoice totals"), author: who("bob"), mergedAt: ago(0.3), mergedBy: who("bob"), labels: [] }],
  };
}

const GROUPS = ["acme", "acme/platform", "ops"];
const PROJECTS = ["acme/shop", "acme/platform/billing", "ops/infra/runner"];

export const fixtureGitLab = (does: Asks & Partial<Changes>, cliStatus: Asks["cliStatus"], went?: () => string): Source => ({
  ...does,
  cliStatus,
  covers: true,
  myOrgs: async () => GROUPS,
  checkCoverage: async (kind, name) => {
    const known = (kind === "org" ? GROUPS : PROJECTS).find((one) => sameName(one, name.trim()));
    return known ? { name: known, error: null } : { name: null, error: `${name.trim()} wasn't found as a ${kind === "org" ? "group" : "project"} on ${HOST}, or glab's account can't see it` };
  },
  issueFields: async () => [
    { name: "effort", options: ["1 day", "2 days"], orgs: [] },
    { name: "priority", options: ["1", "2", "3"], orgs: [] },
    { name: "scope", options: ["invoices", "ledger"], orgs: [] },
  ],
  // All its failing jobs are in one pipeline, and it has people to ask rather than teams.
  itemDetails: async (subject, target, checks) => {
    const details = await does.itemDetails(subject, target, checks);
    return { ...details, failing: details.failing.map((of) => ({ ...of, checks: of.checks.filter(({ rerunnable }) => rerunnable) })) };
  },
  reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [], members: ["bob", "carol", "dave"].map((login) => ({ login, team: false })) }),
  followsUpdates: true,
  host: HOST,
  provider: "gitlab",
  cli: { name: "glab", title: "GitLab CLI", site: "GitLab", signIn: `glab auth login --hostname ${HOST}`, install: "https://gitlab.com/gitlab-org/cli" },
  settleMs: 5_000,
  live: async ({ now, partly }) => {
    const gone = went?.();
    if (gone === "waiting") throw new Waiting("GitLab", now.getTime() + 26_000, true, now.getTime());
    if (gone === "partly") {
      partly(cantTellBehind([`${HOST}/acme/platform/billing!41`, `${HOST}/acme/platform/billing!43`]));
      partly("GitLab took too long to list the unclaimed issues of ops.", true);
    }
    return { data: live(now), unclaimedFrom: "config" };
  },
  hands: async () => new Map(),
  reopenings: async () => new Map(),
  history: async (_config, now) => history(now),
  issues: async () => ({}),
});
