import { change, conversation, type Details, ended, HOST, type Me, merged, type Participant, type PullRequest, type User } from "./bitbucket-adapter";
import type { Source } from "./source";

// Made-up Bitbucket Cloud for previews, beside fixture.ts's GitHub: its answers, through the same models.

const HOUR = 3_600_000;
const user = (name: string): User => ({ uuid: `{${name}}`, account_id: `557058:${name}`, display_name: name[0].toUpperCase() + name.slice(1) });
const [me, bob, dana] = [user("kim"), user("bob"), user("dana")];
const who: Me = { uuid: me.uuid!, account_id: me.account_id! };
const REPO = "acme/payments";
const did = async () => {};

function on(now: Date) {
  const ago = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();
  const reviewer = (person: User, state: Participant["state"] = null, hours?: number): Participant => ({
    user: person,
    role: "REVIEWER",
    state,
    participated_on: hours === undefined ? null : ago(hours),
  });
  const pr = (id: number, title: string, author: User, fields: Partial<PullRequest> = {}): PullRequest => ({
    id,
    title,
    description: `${title}.`,
    state: "OPEN",
    created_on: ago(60),
    updated_on: ago(5),
    author,
    source: { branch: { name: `feature/${id}` }, commit: { hash: `head${id}` }, repository: { full_name: REPO } },
    destination: { branch: { name: "main" }, commit: { hash: "main" }, repository: { full_name: REPO, uuid: "{payments}" } },
    links: { html: { href: `https://${HOST}/${REPO}/pull-requests/${id}` } },
    participants: [],
    reviewers: [],
    ...fields,
  });
  const pushed = (hours: number, head: string): Details["pushes"] => [{ at: ago(hours), head }];
  const mine: [PullRequest, Details][] = [
    [
      pr(21, "Retry settlement webhooks", me, { source: { branch: { name: "PAY-312-retry-webhooks" }, commit: { hash: "head21" }, repository: { full_name: REPO } } }),
      { comments: [], statuses: [{ key: "build", name: "Pipeline", state: "FAILED", url: "https://example.com" }], pushes: pushed(8, "head21") },
    ],
    [
      pr(22, "Split refunds by currency", me, { reviewers: [dana], participants: [reviewer(dana, "changes_requested", 3)] }),
      {
        comments: [{ id: 1, created_on: ago(3), content: { raw: "Use the ledger's rounding here" }, user: dana, inline: { path: "refunds.ts", to: 40 } }],
        tasks: [{ id: 1, created_on: ago(3), state: "UNRESOLVED", content: { raw: "Add a test for yen" }, creator: dana }],
        statuses: [{ key: "build", state: "SUCCESSFUL" }],
        pushes: pushed(9, "head22"),
      },
    ],
    [
      pr(23, "Show payout fees", me, { reviewers: [bob], participants: [reviewer(bob, "approved", 2)] }),
      {
        comments: [],
        statuses: [{ key: "build", state: "SUCCESSFUL" }],
        pushes: pushed(6, "head23"),
        checks: [{ type: "git_mergeability_check", status: "PASSED", reason: "clean", blocking: false }],
      },
    ],
    [
      pr(24, "Log declined cards", me, { reviewers: [bob, dana], participants: [reviewer(bob), reviewer(dana)] }),
      { comments: [], statuses: [{ key: "build", state: "SUCCESSFUL" }], pushes: pushed(50, "head24") },
    ],
  ];
  const theirs: [PullRequest, Details][] = [
    [pr(31, "Cache exchange rates per day", bob, { reviewers: [me], participants: [reviewer(me)] }), { comments: [], pushes: pushed(4, "head31") }],
    [
      pr(32, "Move payouts to the new queue", dana, { reviewers: [me], participants: [reviewer(me, "changes_requested", 20)] }),
      {
        comments: [{ id: 2, created_on: ago(1), content: { raw: `@{${me.account_id}} pushed the fix, another look?` }, user: dana }],
        pushes: [
          { at: ago(30), head: "a" },
          { at: ago(2), head: "head32" },
        ],
      },
    ],
  ];
  const ending = [pr(19, "Pay out on weekends", me, { state: "MERGED", updated_on: ago(3), closed_by: bob })];
  return { mine, theirs, ending };
}

export const fixtureBitbucket: Source = {
  host: HOST,
  provider: "bitbucket",
  cli: { name: "bkt", title: "Bitbucket CLI", site: "Bitbucket", signIn: "bkt auth login https://bitbucket.org --kind cloud --web", install: "https://github.com/avivsinai/bitbucket-cli" },
  settleMs: 3_000,
  covers: true,
  // What can be done there, made up: each succeeds and changes nothing.
  merge: did,
  close: did,
  setReady: did,
  requestReviewers: did,
  reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [], members: [bob, dana].map((user) => ({ login: user.account_id!, name: user.display_name, team: false })) }),
  live: async ({ now }) => {
    const { mine, theirs, ending } = on(now);
    const talks = [...mine, ...theirs].map(([pr, details]) => conversation(pr, details, who));
    return {
      data: {
        viewer: { host: HOST, login: me.account_id!, kind: "person", name: "Kim" },
        mine: mine.map(([pr, details]) => change(pr, details, who)),
        reviews: theirs.map(([pr, details]) => change(pr, details, who)),
        mentions: talks,
        involved: talks.slice(0, mine.length),
        assigned: [],
        unclaimed: [],
        ended: ending.map(ended),
        endedIssues: [],
        issues: {},
        boardStatuses: {},
      },
    };
  },
  hands: async () => new Map(),
  reopenings: async () => new Map(),
  issues: async () => ({}),
  history: async (_config, now) => ({ viewer: { host: HOST, login: me.account_id!, kind: "person" }, merged: on(now).ending.map(merged), reviewed: [], closed: [], referenced: {} }),
  itemDetails: async () => ({ linked: [], failing: [], size: { additions: 42, deletions: 7, files: 3 } }),
  defaultBranch: async () => "main",
  sessionContext: async (_kind, { url }) => ({ provider: "bitbucket", url, first: ["It's on Bitbucket."] }),
  myOrgs: async () => ["acme"],
  checkCoverage: async (kind, input) => {
    const name = input.trim().toLowerCase();
    const known = kind === "org" ? ["acme"] : [REPO];
    return known.includes(name) ? { name, error: null } : { name: null, error: `${name} wasn't found on Bitbucket, or bkt's account can't see it` };
  },
  cliStatus: async () => ({ found: true, login: me.account_id!, name: "Kim", error: null }),
};
