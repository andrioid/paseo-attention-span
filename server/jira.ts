import type { GithubColor, NextUpIssue, ProjectInfo } from "../shared/attention";
import { jiraSource } from "../shared/config";
import { workOf } from "../shared/work";
import { twgData } from "./twg";

// Jira Cloud's issues for Next up, read through twg [SRC-04]: those assigned to me [NXT-06] and those assigned to nobody
// [NXT-01] in the chosen projects, not done. Each read is one `twg jira workitem query`; the priorities' order comes from
// `twg jira workitem priorities query`, once an hour.

// A work item as twg's query gives it.
export interface JiraIssueRaw {
  key: string;
  url?: string;
  summary?: string;
  created?: string;
  status?: { name?: string; statusCategory?: { key?: string } } | null;
  issueType?: { name?: string } | null;
  priority?: { id?: string; name?: string } | null;
  project?: { key?: string; name?: string } | null;
}

// Jira's priorities, highest first, as the site orders them.
export interface JiraPriority {
  id: string;
  name: string;
  statusColor?: string;
}

export interface JiraData {
  assigned: JiraIssueRaw[];
  unclaimed: JiraIssueRaw[];
  priorities: JiraPriority[];
}

export interface JiraIssues {
  assigned: NextUpIssue[];
  unclaimed: NextUpIssue[];
  projects: ProjectInfo[];
}

// As many as GitHub's search gives Next up per source.
const LIMIT = 100;
const PRIORITIES_MS = 60 * 60_000;

// JQL for issues in these projects that aren't done, `who` saying whose. Project keys are letters, digits and _ only, so
// nothing else reaches the query.
export function jiraQuery(projects: string[], who: "me" | "nobody"): string {
  const keys = projects.map((key) => key.toUpperCase()).filter((key) => /^[A-Z][A-Z0-9_]*$/.test(key));
  const assignee = who === "me" ? "assignee = currentUser()" : "assignee is EMPTY";
  return `project in (${keys.join(", ")}) AND ${assignee} AND statusCategory != Done ORDER BY priority DESC, created ASC`;
}

export class JiraReader {
  private priorities: { list: JiraPriority[]; at: number } | null = null;

  async read(projects: string[], now: number): Promise<JiraData> {
    if (projects.length === 0) return { assigned: [], unclaimed: [], priorities: [] };
    const search = (who: "me" | "nobody") =>
      twgData<{ issues?: JiraIssueRaw[] }>(["jira", "workitem", "query", "--jql", jiraQuery(projects, who), "--limit", String(LIMIT)]).then((data) => data.issues ?? []);
    const [assigned, unclaimed, priorities] = await Promise.all([search("me"), search("nobody"), this.priorityList(now)]);
    return { assigned, unclaimed, priorities };
  }

  // A failed lookup only costs the order, never the issues: they're then ranked by age alone.
  private async priorityList(now: number): Promise<JiraPriority[]> {
    if (this.priorities && now - this.priorities.at < PRIORITIES_MS) return this.priorities.list;
    try {
      const list = await twgData<JiraPriority[]>(["jira", "workitem", "priorities", "query"]);
      this.priorities = { list: Array.isArray(list) ? list : [], at: now };
    } catch (error) {
      console.error("Couldn't read Jira's priorities:", (error as Error).message);
      this.priorities = { list: this.priorities?.list ?? [], at: now };
    }
    return this.priorities.list;
  }
}

// "PROJ-12" -> "PROJ", 12.
export function splitKey(key: string): { project: string; number: number } | null {
  const match = /^([A-Z][A-Z0-9_]*)-(\d+)$/i.exec(key);
  return match ? { project: match[1].toUpperCase(), number: Number(match[2]) } : null;
}

// Jira's status categories in a board's order, each in the color Jira gives it.
const CATEGORY_ORDER = ["new", "indeterminate", "done"];
const CATEGORY_COLOR: Record<string, GithubColor> = { new: "GRAY", indeterminate: "BLUE", done: "GREEN" };

// A priority's own color, as the nearest of the colors cards know [NXT-10]; gray when it's grayish or unreadable.
export function priorityColor(hex: string | undefined): GithubColor | undefined {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!match) return undefined;
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(match[1].slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 0.15) return "GRAY";
  const hue = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4;
  const degrees = hue * 60;
  if (degrees < 15 || degrees >= 345) return "RED";
  if (degrees < 40) return "ORANGE";
  if (degrees < 70) return "YELLOW";
  if (degrees < 170) return "GREEN";
  if (degrees < 260) return "BLUE";
  if (degrees < 300) return "PURPLE";
  return "PINK";
}

// Jira's issues as Next up's, highest priority first, then oldest [NXT-02]: the project is the issue's board, with its
// status there [NXT-10, NXT-12], and its type says what kind of work it is [NXT-15].
export function jiraIssues(raw: JiraIssueRaw[], priorities: JiraPriority[], site?: string): NextUpIssue[] {
  const rankOf = (id: string | undefined) => {
    const index = priorities.findIndex((priority) => priority.id === id);
    return index < 0 ? undefined : index;
  };
  return raw
    .flatMap((item): NextUpIssue[] => {
      const parts = splitKey(item.key);
      if (!parts) return [];
      const created = Date.parse(item.created ?? "");
      const work = workOf({ type: item.issueType?.name, title: item.summary ?? "" });
      const category = item.status?.statusCategory?.key ?? "";
      const priorityRank = rankOf(item.priority?.id);
      const color = priorityColor(priorities.find((priority) => priority.id === item.priority?.id)?.statusColor);
      const project = item.project?.key ?? parts.project;
      return [
        {
          forge: "jira",
          key: item.key.toUpperCase(),
          repo: parts.project,
          number: parts.number,
          title: item.summary ?? item.key,
          url: item.url ?? (site ? `https://${site}/browse/${item.key}` : ""),
          createdAt: Number.isFinite(created) ? new Date(created).toISOString() : "",
          ...(work ? { work } : {}),
          ...(item.priority?.name ? { priority: item.priority.name } : {}),
          sources: [jiraSource(parts.project)],
          ...(priorityRank === undefined ? {} : { priorityRank }),
          ...(color && color !== "GRAY" ? { priorityColor: color } : {}),
          projects: [
            {
              id: jiraSource(project),
              title: item.project?.name ?? project,
              ...(item.status?.name ? { status: item.status.name, color: CATEGORY_COLOR[category] ?? "GRAY" } : {}),
            },
          ],
          openPrs: [],
        },
      ];
    })
    .sort((a, b) => (a.priorityRank ?? Infinity) - (b.priorityRank ?? Infinity) || a.createdAt.localeCompare(b.createdAt));
}

// Each Jira project the issues are on, with the statuses they're in, in Jira's category order, for the filter [NXT-03].
// Jira's workflows can differ per issue type, so only statuses some issue is in are offered.
export function jiraProjectInfos(issues: NextUpIssue[]): ProjectInfo[] {
  const byId = new Map<string, { title: string; statuses: Map<string, GithubColor> }>();
  for (const issue of issues) {
    for (const project of issue.projects ?? []) {
      const entry = byId.get(project.id) ?? { title: project.title, statuses: new Map() };
      if (project.status) entry.statuses.set(project.status, project.color ?? "GRAY");
      byId.set(project.id, entry);
    }
  }
  const rank = (color: GithubColor) => CATEGORY_ORDER.findIndex((category) => CATEGORY_COLOR[category] === color);
  return [...byId].map(([id, { title, statuses }]) => ({
    id,
    title,
    statuses: [...statuses].sort(([a, ac], [b, bc]) => rank(ac) - rank(bc) || a.localeCompare(b)).map(([name, color]) => ({ name, color })),
  }));
}

// What Next up gets from a read: mine first, then nobody's [NXT-06], each ranked [NXT-02].
export function classifyJira(data: JiraData): JiraIssues {
  const assigned = jiraIssues(data.assigned, data.priorities);
  const mine = new Set(assigned.map((issue) => issue.key));
  const unclaimed = jiraIssues(data.unclaimed, data.priorities).filter((issue) => !mine.has(issue.key));
  return { assigned, unclaimed, projects: jiraProjectInfos([...assigned, ...unclaimed]) };
}

// ---- Writes, each from a tap with Undo [NXT-05, NXT-07] ----

export async function claimJiraIssue(key: string, on: boolean): Promise<void> {
  if (!splitKey(key)) throw new Error(`${key} isn't a Jira issue key`);
  await twgData(["jira", "workitem", "update", "--id", key, "--assignee", on ? "me" : "none"]);
}

// ---- A session's context [SES-04] ----

// Atlassian's document format as plain text: blocks on their own lines, list items marked, links kept.
type AdfNode = { type?: string; text?: string; content?: AdfNode[]; attrs?: Record<string, unknown>; marks?: { type?: string; attrs?: { href?: string } }[] };
export function adfText(node: AdfNode | string | null | undefined): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const inner = (join = "") => (node.content ?? []).map(adfText).join(join);
  switch (node.type) {
    case "text": {
      const href = node.marks?.find((mark) => mark.type === "link")?.attrs?.href;
      return href && href !== node.text ? `${node.text} (${href})` : (node.text ?? "");
    }
    case "hardBreak":
      return "\n";
    case "mention":
      return String(node.attrs?.text ?? "@someone");
    case "inlineCard":
    case "blockCard":
      return String(node.attrs?.url ?? "");
    case "emoji":
      return String(node.attrs?.text ?? node.attrs?.shortName ?? "");
    case "heading": {
      const text = inner().trim();
      return text ? `${"#".repeat(Number(node.attrs?.level ?? 1))} ${text}\n\n` : "";
    }
    case "paragraph": {
      const text = inner();
      return text.trim() ? `${text}\n\n` : "";
    }
    case "bulletList":
    case "orderedList":
      return `${(node.content ?? []).map((item, index) => `${node.type === "orderedList" ? `${index + 1}.` : "-"} ${adfText(item).trim().replace(/\n/g, "\n  ")}`).join("\n")}\n\n`;
    case "codeBlock":
      return `\`\`\`\n${inner()}\n\`\`\`\n\n`;
    case "rule":
      return "---\n\n";
    default:
      return inner();
  }
}

const RECENT_COMMENTS = 10;

// The description and the latest comments of a Jira issue, for a start session's prompt [SES-04, SRC-04].
export async function jiraContext(key: string): Promise<string> {
  type Comment = { author?: { displayName?: string }; body?: AdfNode | string };
  type Item = { description?: AdfNode | string | null; comment?: { comments?: Comment[] }; comments?: Comment[]; status?: { name?: string }; issuetype?: { name?: string }; parent?: { key?: string; fields?: { summary?: string } } };
  const [item] = await twgData<Item[]>(["jira", "workitem", "get", key, "--comments"]);
  if (!item) return "";
  const comments = item.comment?.comments ?? item.comments ?? [];
  const recent = comments.slice(-RECENT_COMMENTS).map((c) => `${c.author?.displayName ?? "someone"}: ${adfText(c.body).trim()}`);
  const facts = [
    item.issuetype?.name ? `Type: ${item.issuetype.name}` : "",
    item.status?.name ? `Status: ${item.status.name}` : "",
    item.parent?.key ? `Parent: ${item.parent.key}${item.parent.fields?.summary ? ` "${item.parent.fields.summary}"` : ""}` : "",
  ].filter(Boolean);
  return [
    facts.join("\n"),
    `Description:\n${adfText(item.description).trim() || "(empty)"}`,
    recent.length ? `Recent comments${comments.length > RECENT_COMMENTS ? ` (the last ${RECENT_COMMENTS} of ${comments.length})` : ""}:\n${recent.join("\n\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// Whether a project exists for twg's account: its key as Jira spells it, or why not, for Settings [SRC-04].
export async function checkJiraProject(name: string): Promise<{ name: string; error: null } | { name: null; error: string }> {
  const key = name.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(key)) return { name: null, error: "Use the project's key, like PROJ" };
  try {
    const [project] = await twgData<{ key?: string }[]>(["jira", "space", "get", key]);
    return { name: project?.key ?? key, error: null };
  } catch (error) {
    const message = (error as Error).message;
    return { name: null, error: /no project could be found|404/i.test(message) ? `${key} wasn't found on Jira, or twg's account can't see it` : message };
  }
}
