import type { WorkItem } from "./jira-adapter";
import { closedIssue, issue, statuses } from "./jira-adapter";
import type { Source } from "./source";

// Made-up Jira for previews, beside fixture.ts's GitHub: its answers, through the same models.

const HOST = "acme.atlassian.net";
const PROJECTS = ["OPS", "PAY"];
const DAY = 86_400_000;
const PRIORITIES = [
  { id: "1", name: "Highest", statusColor: "#d04437" },
  { id: "2", name: "High", statusColor: "#f15C75" },
  { id: "3", name: "Medium", statusColor: "#f79232" },
  { id: "4", name: "Low", statusColor: "#707070" },
];
const STATUS = {
  todo: { name: "To Do", statusCategory: { key: "new" } },
  review: { name: "In Review", statusCategory: { key: "indeterminate" } },
  done: { name: "Done", statusCategory: { key: "done" } },
};

const on = (now: Date) => {
  const item = (key: string, summary: string, type: string, priority: number, status: keyof typeof STATUS, days: number): WorkItem => ({
    key,
    summary,
    created: new Date(now.getTime() - days * DAY).toISOString(),
    statuscategorychangedate: new Date(now.getTime() - 0.2 * DAY).toISOString(),
    status: STATUS[status],
    issuetype: { name: type },
    priority: PRIORITIES[priority],
    resolution: status === "done" ? { name: "Done" } : null,
    project: { key: key.split("-")[0], name: key.startsWith("OPS") ? "Operations" : "Payments" },
  });
  return {
    assigned: [
      item("PAY-311", "Refunds skip the ledger", "Bug", 1, "review", 6),
      item("OPS-90", "Move the cron jobs to the new cluster", "Epic", 2, "todo", 30),
      // Led by what's made for them elsewhere: a branch on Bitbucket, a description on GitHub [ATT-03].
      item("PAY-312", "Settlement webhooks get lost on timeouts", "Bug", 1, "review", 4),
      item("OPS-93", "Find what slows the order pages", "Task", 2, "review", 8),
    ],
    unclaimed: [item("OPS-87", "Alerts page the wrong team", "Bug", 0, "todo", 3), item("OPS-88", "Rotate the backup keys", "Sub-task", 3, "todo", 12)],
    done: [item("PAY-300", "Settle in euros", "Story", 2, "done", 20)],
  };
};
const viewer = { host: HOST, login: "557058:me", kind: "person" as const, name: "Kim Lee" };
const did = async () => {};

export const fixtureJira: Source = {
  host: HOST,
  provider: "jira",
  cli: { name: "twg", title: "Atlassian CLI", site: `Jira at ${HOST}`, signIn: "twg login", install: "https://developer.atlassian.com/cloud/twg-cli/getting-started/installation/" },
  settleMs: 5_000,
  covers: true,
  claim: did,
  unclaim: did,
  live: async ({ now, config }) => {
    const { assigned, unclaimed } = on(now);
    const keys = config.nextUp.repos;
    const picked = unclaimed.filter(({ key }) => keys.includes(key.split("-")[0]));
    const issues = (items: WorkItem[]) => items.flatMap((item) => issue(item, HOST, PRIORITIES) ?? []);
    const none = { mine: [], reviews: [], mentions: [], involved: [], ended: [], endedIssues: [], issues: {} };
    return { data: { ...none, viewer, assigned: issues(assigned), unclaimed: issues(picked), boardStatuses: statuses([...assigned, ...picked]) }, unclaimedFrom: keys.length ? "config" : "none" };
  },
  hands: async () => new Map(),
  reopenings: async () => new Map(),
  issues: async () => ({}),
  history: async (_config, now) => ({ viewer, merged: [], reviewed: [], referenced: {}, closed: on(now).done.flatMap((item) => closedIssue(item, HOST) ?? []) }),
  itemDetails: async () => ({
    linked: [],
    failing: [],
    description: "Nights and weekends go to **payments**, who can't act on them.\n\n- Page whoever owns the service\n- Keep the old rota as a fallback",
  }),
  defaultBranch: async () => null,
  sessionContext: async (_kind, { url }) => ({ provider: "jira", url, first: ["It's on Jira."] }),
  checkCoverage: async (_kind, input) => {
    const key = input.trim().toUpperCase();
    return PROJECTS.includes(key) ? { name: key, error: null } : { name: null, error: `${key} wasn't found on ${HOST}, or twg's account can't see it` };
  },
  cliStatus: async () => ({ found: true, login: viewer.login, name: viewer.name, error: null }),
};
