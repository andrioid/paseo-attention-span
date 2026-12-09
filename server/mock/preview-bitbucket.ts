import type { Change, Conversation, ItemRef, Message, Person, Review, Thread } from "../model";
import { coverage, type Dressing, madeUp, NAME } from "./made-up";
import type { MockHas } from "./source";

// A made-up Bitbucket Cloud for previews, beside the made-up GitHub: one repository's pull requests, mine and others', on the
// team that came with Aviato.

const host = "bitbucket.org";
const REPO = "aviato/pipercoin";
const HOUR = 1 / 24;
// Accounts are ids there, with names beside them.
const user = (login: string, name: string): Person => ({ host, login: `557058:${login}`, kind: "person", name });
const [richard, erlich, jian] = [user("richard", NAME), user("erlich", "Erlich Bachman"), user("jianyang", "Jian-Yang")];

const ref = (number: number, title: string): ItemRef => ({
  key: `${host}/${REPO}#${number}`,
  repo: `${host}/${REPO}`,
  number,
  title,
  url: `https://${host}/${REPO}/pull-requests/${number}`,
});

function on(now: Date) {
  const { ago: daysAgo, said } = madeUp(host, now);
  const ago = (hours: number) => daysAgo(hours * HOUR);
  // Mine unless `fields` says otherwise, pushed `hours` ago.
  const pr = (number: number, title: string, hours: number, fields: Partial<Change> = {}): Change => ({
    ...ref(number, title),
    id: `{pipercoin}#${number}`,
    draft: false,
    createdAt: ago(60),
    updatedAt: ago(5),
    author: richard,
    assignees: [],
    head: `feature/${number}`,
    headCommit: `head${number}`,
    base: "main",
    fromFork: false,
    mergeMethods: [],
    autoMergeAllowed: false,
    autoMerge: false,
    pushedAt: ago(hours),
    checks: "passing",
    nothingRan: false,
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
    describes: [],
    ...fields,
  });
  // Asking for my review, which nothing says I've seen; no build reported.
  const theirs = (number: number, title: string, author: Person, hours: number, fields: Partial<Change> = {}): Change => {
    const { checks: _, nothingRan: __, ...change } = pr(number, title, hours, { author, requested: [richard], unread: true, ...fields });
    return change;
  };
  const review = (by: Person, state: Review["state"], hours: number): Review => ({ by, state, at: ago(hours) });
  const thread = (message: Message): Thread => ({ resolved: false, openedBy: message.author, messages: [message] });
  const mine = [
    pr(21, "Retry PiperCoin settlements", 8, { head: "NET-312-retry-settlements", checks: "failing" }),
    pr(22, "Split refunds by wallet", 9, {
      decision: "changes_requested",
      reviews: [review(jian, "changes_requested", 3)],
      // An inline comment, and a task.
      threads: [thread({ id: "1", ...said(jian, "Use the wallet's rounding here", 3 * HOUR) }), thread(said(jian, "Add a test for empty wallets", 3 * HOUR))],
    }),
    pr(23, "Show payout fees", 6, { conflicts: false, mergeBlocked: false, behindBy: 0, mergesBehind: true, decision: "approved", reviews: [review(erlich, "approved", 2)] }),
    pr(24, "Log declined transfers", 50, { requested: [erlich, jian] }),
  ];
  const reviews = [
    theirs(31, "Cache PiperCoin rates per day", erlich, 4),
    theirs(32, "Move payouts to the new queue", jian, 2, {
      decision: "changes_requested",
      requested: [],
      askedAgain: { since: ago(2) },
      reviews: [review(richard, "changes_requested", 20)],
      comments: [{ id: "2", ...said(jian, "@Richard pushed the fix, another look?", HOUR, { asks: true, tags: [richard], mention: { text: "@Richard pushed the fix, another look?", at: 0 } }) }],
    }),
  ];
  // Each one's conversation: its description, its comments, and its reviews.
  const talks = [...mine, ...reviews].map(({ key, repo, number, title, url, author, createdAt, comments, threads, reviews: reviewed }): Conversation => ({
    key,
    repo,
    number,
    title,
    url,
    kind: "pr",
    opening: { author, body: `${title}.`, createdAt, url, asks: false, tags: [], mention: null },
    comments,
    complete: true,
    threads,
    reviews: reviewed,
  }));
  return { ago, mine, reviews, talks };
}

function live(now: Date): MockHas["live"] {
  const { ago, mine, reviews, talks } = on(now);
  return {
    mine,
    reviews,
    mentions: talks,
    involved: talks.slice(0, mine.length),
    ended: [{ ...ref(19, "Pay out on weekends"), id: "{pipercoin}#19", head: "feature/19", merged: true, mergedAt: ago(3), closedAt: ago(3), by: erlich, assignees: [] }],
  };
}

function history(now: Date): MockHas["history"] {
  const { ago } = on(now);
  return { merged: [{ ...ref(19, "Pay out on weekends"), head: "feature/19", mergedAt: ago(3), mergedBy: erlich, labels: [], linked: [], closing: [] }] };
}

export const bitbucket: Dressing = {
  provider: "bitbucket",
  host,
  login: richard.login,
  live,
  history,
  status: (login) => (login ? { found: true, login, name: NAME, error: null } : { found: true, login: null, error: `bkt isn't signed in to ${host}` }),
  answers: {
    itemDetails: async () => ({ linked: [], failing: [], size: { additions: 42, deletions: 7, files: 3 } }),
    reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [], members: [erlich, jian].map(({ login, name }) => ({ login, name, team: false })) }),
    myOrgs: async () => ["aviato"],
    checkCoverage: coverage(
      { org: ["aviato"], repo: [REPO] },
      (_kind, name) => `${name} wasn't found on Bitbucket, or bkt's account can't see it`,
      (input) => input.trim().toLowerCase(),
    ),
  },
};
