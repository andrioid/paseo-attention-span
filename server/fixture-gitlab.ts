import type { Change, Conversation, HistoryData, ItemRef, LiveData, Person } from "./model";
import type { Actions, Source } from "./source";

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
  const issue = (path: string, number: number, title: string) => ({ ...ref(path, number, title, "#"), createdAt: ago(9), labels: ["bug"], fields: [], sources: [], openChanges: [] });
  return {
    ...none,
    viewer: who("me"),
    mine: [
      change("acme/shop", 31, "Cache the tax tables", { decision: "changes_requested", reviews: [{ by: who("bob"), state: "changes_requested", at: ago(1) }], behindBy: true }),
      change("acme/platform/billing", 33, "Split the billing worker", { draft: true }),
      change("acme/platform/billing", 35, "Send invoices in batches", { requested: [who("bob")], decision: "undecided" }),
      change("acme/shop", 37, "Move the exporter off cron", { checks: "failing", requested: [who("carol")] }),
      change("acme/platform/billing", 39, "Charge in the ledger's currency", { checks: "none", decision: "approved", mergeBlocked: true, manualJob: { url: `https://${HOST}/acme/platform/billing/-/pipelines/8` } }),
      // A stack whose upper change fails, so the card shows its rows.
      change("ops/infra/runner", 9, "Pin the runner image", { requested: [who("carol")] }),
      change("ops/infra/runner", 10, "Read the image from the registry", { base: "branch-9", checks: "failing", requested: [who("carol")] }),
    ],
    reviews: [change("acme/platform/billing", 12, "Round invoices per currency", { author: who("bob"), requested: [who("me")] })],
    mentions: [talk("acme/shop", 14, "Prices round wrong in yen", "bob", "@me is this the same rounding as the invoices?")],
    assigned: [issue("acme/shop", 40, "Tax report misses refunds"), issue("ops/infra/runner", 3, "Runner leaves its cache behind")],
  };
}

function history(now: Date): HistoryData {
  const { ago, who, ref } = on(now);
  const none = { reviewed: [], closed: [], referenced: {} };
  const merged = (path: string, number: number, title: string) => ({ ...ref(path, number, title), mergedAt: ago(0.2), mergedBy: who("me"), labels: [], linked: [], closing: [] });
  return { ...none, viewer: who("me"), merged: [merged("acme/shop", 28, "Load the tax tables once")], reviewed: [{ ...ref("acme/platform/billing", 11, "Store invoice totals"), author: who("bob"), mergedAt: ago(0.3), mergedBy: who("bob"), labels: [] }] };
}

export const fixtureGitLab = (actions: Actions): Source => ({
  ...actions,
  host: HOST,
  provider: "gitlab",
  supports: [],
  cli: { name: "glab", title: "GitLab CLI", site: "GitLab", signIn: `glab auth login --hostname ${HOST}`, install: "https://gitlab.com/gitlab-org/cli" },
  settleMs: 5_000,
  live: async ({ now }) => ({ data: live(now) }),
  hands: async () => new Map(),
  reopenings: async () => new Map(),
  history: async (_config, now) => history(now),
  issues: async () => ({}),
});
