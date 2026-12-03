import type { Adf } from "./adf";
import type { CliAnswer } from "../cli";
import { START } from "../test-harness";
import type { RunTwg } from "./twg";

// A made-up Jira site and twg, for tests: answers JQL by what the source asks for.

export const HOST = "acme.atlassian.net";
export const DAY = 86_400_000;
export const key = (name: string) => `${HOST}/${name}`;
export const EMAIL = "kim@example.com";
export const user = (accountId: string, displayName: string) => ({ accountId, displayName, emailAddress: EMAIL });
export const ME = "557058:me";
// As Jira writes it: an offset without its colon.
export const jiraTime = (ms: number) => new Date(START + ms).toISOString().replace("Z", "+0000");
const TO_DO = { name: "To Do", statusCategory: { key: "new" } };
export const DOING = { name: "Building", statusCategory: { key: "indeterminate" } };
export const DONE = { name: "Done", statusCategory: { key: "done" } };
const PRIORITIES = [
  { id: "1", name: "Highest", statusColor: "#d04437" },
  { id: "3", name: "Medium", statusColor: "#f79232" },
  { id: "5", name: "Lowest", statusColor: "#999999" },
];

export interface Item {
  key: string;
  assignee?: object | null;
  status?: typeof TO_DO;
  [field: string]: unknown;
}
export const item = (name: string, fields: Partial<Item> = {}): Item => ({
  key: name,
  summary: `About ${name}`,
  created: jiraTime(-5 * DAY),
  statuscategorychangedate: jiraTime(-DAY),
  status: TO_DO,
  issuetype: { name: "Task", hierarchyLevel: 0 },
  priority: { id: "3", name: "Medium" },
  resolution: null,
  assignee: null,
  project: { key: name.split("-")[0], name: "Operations" },
  labels: [],
  ...fields,
});
export const mine = (name: string, fields: Partial<Item> = {}) => item(name, { assignee: user(ME, "Kim"), ...fields });

// Answers JQL by what the source asks for.
export function jira(items: Item[]) {
  const site = {
    items,
    projects: ["OPS", "PAY"],
    profiles: [{ id: "p", name: "work", site: HOST, userId: ME }],
    answeredBy: HOST,
    failing: null as null | { when: string; error: object },
    // An issue's description, as Jira keeps it now, or as text from before that.
    talk: {} as Record<string, { description?: Adf | string | null; comments?: object[] }>,
    updated: [] as string[][],
    missing: false,
    ran: [] as string[][],
    // After a command that has this in it, someone else is signed in under the same name.
    switchesAfter: null as string | null,
    pageSize: 100,
  };
  const answer = (body: object): CliAnswer => ({ code: "error" in body ? 1 : 0, stdout: JSON.stringify(body), stderr: `Send feedback: email=${EMAIL}` });
  const run: RunTwg = async (args) => {
    site.ran.push(args);
    const answered = await respond(args);
    if (site.switchesAfter && args.join(" ").includes(site.switchesAfter)) site.profiles = [{ ...site.profiles[0], userId: "557058:other" }];
    return answered;
  };
  async function respond(args: string[]): Promise<CliAnswer> {
    if (site.missing) throw new (await import("./twg")).NoTwg();
    const asked = args.join(" ");
    if (site.failing && asked.includes(site.failing.when)) return answer({ ok: false, error: site.failing.error });
    const ok = (data: unknown, more = {}) => answer({ request: { site: site.answeredBy }, data, ...more });
    if (args[0] === "auth") return ok({ profiles: site.profiles, defaults: site.profiles.length ? { prod: "p" } : {}, activeEnvironment: "prod" });
    if (asked.includes("whoami")) return ok({ accountId: ME, name: "Kim", email: EMAIL });
    if (asked.includes("space get")) {
      const project = args[args.indexOf("get") + 1];
      return site.projects.includes(project) ? ok([{ key: project }]) : answer({ ok: false, error: { message: `No project could be found with key '${project}'.`, statusCode: 404 } });
    }
    if (asked.includes("space query")) return ok({ projects: site.projects.map((of) => ({ key: of })), isLast: true });
    if (asked.includes("priorities query")) return ok(PRIORITIES);
    if (asked.includes("workitem update")) {
      const [name, to] = [args[args.indexOf("--id") + 1], args[args.indexOf("--assignee") + 1]];
      site.items = site.items.map((of) => (of.key === name ? { ...of, assignee: to === "none" ? null : user(to, "Kim") } : of));
      return ok({ results: [{ success: true }] });
    }
    if (asked.includes("workitem get")) {
      const name = args[args.indexOf("get") + 1];
      return ok([{ ...site.items.find((of) => of.key === name), ...site.talk[name] }]);
    }
    const jql = args[args.indexOf("--jql") + 1];
    // Every project any `project in (...)` names, as ORs of them would find.
    const named = [...jql.matchAll(/project in \(([^)]*)\)/g)].flatMap(([, list]) => list.match(/\w+/g) ?? []);
    const projects = named.length ? named : undefined;
    const done = jql.includes("statusCategory = Done");
    const found = site.items.filter(
      (of) =>
        (of.status?.statusCategory.key === "done") === done &&
        (jql.includes("assignee is EMPTY") ? !of.assignee : !!of.assignee) &&
        (!projects || projects.includes(of.key.split("-")[0])) &&
        (!jql.includes("hierarchyLevel < 1") || (of.issuetype as { hierarchyLevel: number }).hierarchyLevel < 1),
    );
    const from = args.includes("--after") ? Number(args[args.indexOf("--after") + 1]) : 0;
    const to = from + site.pageSize;
    return ok({ issues: found.slice(from, to) }, { pageInfo: { hasNextPage: to < found.length, nextCursor: String(to) } });
  }
  return { site, run };
}
