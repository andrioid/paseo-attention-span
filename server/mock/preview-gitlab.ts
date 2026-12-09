import type { Change, Conversation, Issue, ItemRef } from "../model";
import { coverage, type Dressing, madeUp, NAME } from "./made-up";
import { sheetDetails } from "./preview-github";
import type { MockHas } from "./source";

// A made-up GitLab for previews, beside the made-up GitHub, with a project of the same path and one person of the same
// login as there [ATT-05, WAI-01].

const host = "gitlab.com";
const GROUPS = ["piedpiper", "piedpiper/platform", "infra"];
const PROJECTS = ["piedpiper/middle-out", "piedpiper/platform/storage", "infra/ci/runner"];

const ref = (path: string, number: number, title: string, sigil: "!" | "#" = "!"): ItemRef => ({
  key: `${host}/${path}${sigil}${number}`,
  repo: `${host}/${path}`,
  number,
  title,
  url: `https://${host}/${path}/-/${sigil === "!" ? "merge_requests" : "issues"}/${number}`,
});

function live(now: Date): MockHas["live"] {
  const { ago, person } = madeUp(host, now);
  const me = person("richard");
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
    // A team's repository, where a review is required [PRS-12].
    reviewRequired: true,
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
    comments: [{ id: `note-${number}`, author: person(by), body: text, createdAt: ago(0.1), tags: [me], mention: { text, at: text.indexOf("@richard") } }],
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
  const closer = { number: 12, url: ref("piedpiper/platform/storage", 12, "").url, author: person("dinesh") };
  const ready = { decision: "approved", behindBy: 0, merging: { squash: false } } as const;
  return {
    mine: [
      change("piedpiper/middle-out", 31, "Cache the codec tables", { decision: "changes_requested", reviews: [{ by: person("dinesh"), state: "changes_requested", at: ago(1) }], behindBy: true }),
      change("piedpiper/platform/storage", 33, "Split the storage worker", { draft: true }),
      // Ready, merged behind its target.
      change("piedpiper/platform/storage", 41, "Rebalance storage nodes nightly", { ...ready, behindBy: true, mergesBehind: true, merging: { squash: true, fixed: true } }),
      change("piedpiper/platform/storage", 35, "Replicate chunks in batches", { requested: [person("dinesh")], decision: "undecided" }),
      change("piedpiper/middle-out", 37, "Move the exporter off cron", { checks: "failing", requested: [person("jared")] }),
    ],
    reviews: [change("piedpiper/platform/storage", 12, "Shard chunks per region", { author: person("dinesh"), requested: [me] })],
    mentions: [talk("piedpiper/middle-out", 14, "Ratios round wrong for tiny files", "dinesh", "@richard is this the same rounding as the dashboard?")],
    assigned: [issue("piedpiper/middle-out", 40, "Usage report misses deleted files", ["bug", "priority::2"]), issue("infra/ci/runner", 3, "Runner leaves its cache behind", ["bug"])],
    unclaimed: [
      issue("piedpiper/platform/storage", 21, "Replication stops at month's end", ["priority::1", "effort::2 days", "scope::network"], { type: "incident" }),
      issue("piedpiper/platform/storage", 18, "Chunks without an owner", ["priority::2", "effort::1 day", "scope::storage", "bug"], { openChanges: [closer] }),
      issue("infra/ci/runner", 52, "Keep runner logs for a month", ["priority::3", "feature"]),
    ],
  };
}

function history(now: Date): MockHas["history"] {
  const { ago, person } = madeUp(host, now);
  return {
    merged: [{ ...ref("piedpiper/middle-out", 28, "Load the codec tables once"), mergedAt: ago(0.2), mergedBy: person("richard"), labels: [], linked: [], closing: [] }],
    reviewed: [{ ...ref("piedpiper/platform/storage", 11, "Store chunk totals"), author: person("dinesh"), mergedAt: ago(0.3), mergedBy: person("dinesh"), labels: [] }],
  };
}

export const gitLab: Dressing = {
  provider: "gitlab",
  host,
  login: "richard",
  live,
  history,
  fields: [
    { name: "effort", options: ["1 day", "2 days"], orgs: [] },
    { name: "priority", options: ["1", "2", "3"], orgs: [] },
    { name: "scope", options: ["network", "storage"], orgs: [] },
  ],
  status: (login) => (login ? { found: true, login, name: NAME, error: null } : { found: true, login: null, error: `it isn't signed in to ${host}` }),
  answers: {
    // All its failing jobs are in one pipeline.
    itemDetails: sheetDetails(true),
    // It has people to ask rather than teams.
    reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [], members: ["dinesh", "jared", "monica"].map((login) => ({ login, team: false })) }),
    myOrgs: async () => GROUPS,
    checkCoverage: coverage({ org: GROUPS, repo: PROJECTS }, (kind, name) => `${name} wasn't found as a ${kind === "org" ? "group" : "project"} on ${host}, or glab's account can't see it`),
  },
};
