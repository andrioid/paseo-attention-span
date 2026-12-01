import type { Change, Conversation, HistoryData, ItemRef, LiveData, Person } from "./model";
import type { Actions, Source } from "./source";

// Made-up GitLab data for previews, beside fixture.ts's GitHub: gitlab.com and a self-managed host with a project of the same
// path on both, and one person whose login is on GitHub too [ATT-20, WAI-01].

const CLOUD = "gitlab.com";
const SELF = "git.example.com";
const DAY = 86_400_000;

// One host's facts as of `now`: builders for what's on it.
function on(host: string, now: Date) {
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

function live(host: string, now: Date): LiveData {
  const { ago, who, ref, change, talk } = on(host, now);
  const none = { mentions: [], involved: [], assigned: [], unclaimed: [], ended: [], endedIssues: [], issues: {}, boardStatuses: {} };
  const issue = (path: string, number: number, title: string) => ({ ...ref(path, number, title, "#"), createdAt: ago(9), labels: ["bug"], fields: [], sources: [], openChanges: [] });
  if (host === SELF)
    return {
      ...none,
      viewer: who("me"),
      mine: [
        change("acme/shop", 7, "Move the exporter off cron", { checks: "failing", requested: [who("carol")] }),
        // A stack whose upper change fails, so the card shows its rows.
        change("ops/infra/runner", 9, "Pin the runner image", { requested: [who("carol")] }),
        change("ops/infra/runner", 10, "Read the image from the registry", { base: "branch-9", checks: "failing", requested: [who("carol")] }),
      ],
      reviews: [],
      assigned: [issue("ops/infra/runner", 3, "Runner leaves its cache behind")],
    };
  return {
    ...none,
    viewer: who("me"),
    mine: [
      change("acme/shop", 31, "Cache the tax tables", { decision: "changes_requested", reviews: [{ by: who("bob"), state: "changes_requested", at: ago(1) }], behindBy: true }),
      change("acme/platform/billing", 33, "Split the billing worker", { draft: true }),
      change("acme/platform/billing", 35, "Send invoices in batches", { requested: [who("bob")], decision: "undecided" }),
    ],
    reviews: [change("acme/platform/billing", 12, "Round invoices per currency", { author: who("bob"), requested: [who("me")] })],
    mentions: [talk("acme/shop", 14, "Prices round wrong in yen", "bob", "@me is this the same rounding as the invoices?")],
    assigned: [issue("acme/shop", 40, "Tax report misses refunds")],
  };
}

function history(host: string, now: Date): HistoryData {
  const { ago, who, ref } = on(host, now);
  const none = { reviewed: [], closed: [], referenced: {} };
  const merged = (path: string, number: number, title: string) => ({ ...ref(path, number, title), mergedAt: ago(0.2), mergedBy: who("me"), labels: [], linked: [], closing: [] });
  if (host === SELF) return { ...none, viewer: who("me"), merged: [merged("acme/shop", 5, "Retire the nightly export")] };
  return { ...none, viewer: who("me"), merged: [merged("acme/shop", 28, "Load the tax tables once")], reviewed: [{ ...ref("acme/platform/billing", 11, "Store invoice totals"), author: who("bob"), mergedAt: ago(0.3), mergedBy: who("bob"), labels: [] }] };
}

const source = (host: string, actions: Actions): Source => ({
  ...actions,
  host,
  provider: "gitlab",
  supports: [],
  cli: { name: "glab", title: "GitLab CLI", site: host === CLOUD ? "GitLab" : host, signIn: `glab auth login --hostname ${host}`, install: "https://gitlab.com/gitlab-org/cli" },
  settleMs: 5_000,
  live: async ({ now }) => ({ data: live(host, now) }),
  hands: async () => new Map(),
  reopenings: async () => new Map(),
  history: async (_config, now) => history(host, now),
  issues: async () => ({}),
});

export const fixtureGitLab = (actions: Actions): Source[] => [CLOUD, SELF].map((host) => source(host, actions));
