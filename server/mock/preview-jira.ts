import type { GithubColor } from "../../shared/attention";
import type { Issue } from "../model";
import { coverage, type Dressing, madeUp, NAME } from "./made-up";
import type { MockHas } from "./source";

// A made-up Jira for previews, beside the made-up GitHub: issues only, in two projects.

const host = "piedpiper.atlassian.net";
const PROJECTS = { OPS: "Operations", NET: "PiperNet" };
const PRIORITIES = ["Highest", "High", "Medium", "Low"];
// Low is left gray, which shows untinted.
const PRIORITY_COLORS: Record<string, GithubColor> = { Highest: "RED", High: "RED", Medium: "ORANGE" };
const STATUS = { todo: { name: "To Do", color: "GRAY" }, review: { name: "In Review", color: "BLUE" } } as const;
const richard = { login: "557058:richard", name: NAME };

const ref = (key: string, title: string) => ({ key: `${host}/${key}`, repo: `${host}/${key.split("-")[0]}`, number: Number(key.split("-")[1]), title, url: `https://${host}/browse/${key}` });

function live(now: Date, config: Parameters<Dressing["live"]>[1]): MockHas["live"] {
  const { ago } = madeUp(host, now);
  const issue = (key: string, title: string, type: string, priority: number, status: keyof typeof STATUS, days: number): Issue => {
    const project = key.split("-")[0] as keyof typeof PROJECTS;
    return {
      ...ref(key, title),
      createdAt: ago(days),
      type,
      labels: [],
      fields: [{ name: "Priority", value: PRIORITIES[priority], options: PRIORITIES, colors: PRIORITY_COLORS }],
      sources: [`repo:${project}`],
      openChanges: [],
      boards: [{ id: project, title: PROJECTS[project], status: STATUS[status].name, color: STATUS[status].color }],
    };
  };
  const unclaimed = [issue("OPS-87", "Alerts page the wrong team", "Bug", 0, "todo", 3), issue("OPS-88", "Rotate the backup keys", "Sub-task", 3, "todo", 12)];
  return {
    assigned: [
      issue("NET-311", "Nodes drop off after an update", "Bug", 1, "review", 6),
      issue("OPS-90", "Move the cron jobs to the new cluster", "Epic", 2, "todo", 30),
      // Led by what's made for them elsewhere: a branch on Bitbucket, a description on GitHub [ATT-03].
      issue("NET-312", "Settlements get lost on timeouts", "Bug", 1, "review", 4),
      issue("OPS-93", "Find what slows the file pages", "Task", 2, "review", 8),
    ],
    // Only from the projects Next up looks in.
    unclaimed: unclaimed.filter(({ repo }) => config.nextUp.repos.includes(repo.split("/")[1])),
    boardStatuses: { NET: [STATUS.review], OPS: [STATUS.todo, STATUS.review] },
  };
}

function history(now: Date): MockHas["history"] {
  const { ago } = madeUp(host, now);
  return { closed: [{ ...ref("NET-300", "Settle in PiperCoin"), closedAt: ago(0.2), notPlanned: false, closedBy: null, type: "Story", labels: [] }] };
}

export const jira: Dressing = {
  provider: "jira",
  host,
  login: richard.login,
  live,
  history,
  status: (login) => (login ? { found: true, login, name: richard.name, error: null } : { found: true, login: null, error: `twg isn't signed in to ${host}` }),
  answers: {
    itemDetails: async () => ({
      linked: [],
      failing: [],
      description: "Night alerts go to **Gilfoyle**, who fixes them and then tells everyone how avoidable they were.\n\n- Page whoever owns the service\n- Keep the old rota as a fallback",
    }),
    findProjects: async (query) => {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      return Object.entries(PROJECTS)
        .map(([key, name]) => ({ key, name }))
        .filter(({ key, name }) => words.every((word) => `${key} ${name}`.toLowerCase().includes(word)));
    },
    checkCoverage: coverage(
      { org: Object.keys(PROJECTS), repo: Object.keys(PROJECTS) },
      (_kind, key) => `${key} wasn't found on ${host}, or twg's account can't see it`,
      (input) => input.trim().toUpperCase(),
    ),
  },
};
