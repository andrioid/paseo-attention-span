import type { GithubColor } from "../../shared/attention";
import { itemKey, repoOf } from "../../shared/identity";
import type { ClosedIssue, Issue, ItemRef, LiveData } from "../model";

// Jira's work items as twg answers them, made into Attention Span's models. Pure.

// Jira sends an email address along, which is never kept.
export interface JiraUser {
  accountId: string;
  displayName?: string;
}

export interface WorkItem {
  key: string;
  summary?: string | null;
  created?: string;
  statuscategorychangedate?: string | null;
  status?: { name: string; statusCategory?: { key?: string } } | null;
  issuetype?: { name: string; hierarchyLevel?: number } | null;
  priority?: { id: string; name: string } | null;
  resolution?: { name: string } | null;
  assignee?: JiraUser | null;
  project?: { key: string; name?: string } | null;
  labels?: string[];
}
export const FIELDS = ["summary", "created", "statuscategorychangedate", "status", "issuetype", "priority", "resolution", "assignee", "project", "labels"];

// As the site orders them, highest first.
export interface Priority {
  id: string;
  name: string;
  statusColor?: string;
}

export const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/i;

const splitName = (name: string): { project: string; number: number } | null => {
  const match = /^([A-Z][A-Z0-9_]*)-(\d+)$/i.exec(name);
  return match && { project: match[1], number: Number(match[2]) };
};

// "2026-12-01T17:41:52.614+0100", whose offset lacks its colon.
export function iso(time: string | null | undefined): string | undefined {
  const at = Date.parse((time ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

function ref(item: WorkItem, host: string): ItemRef | null {
  const name = splitName(item.key);
  if (!name) return null;
  const repo = repoOf({ host, path: name.project });
  return { key: itemKey(repo, name.number, "-"), repo, number: name.number, title: item.summary ?? item.key, url: `https://${host}/browse/${item.key}` };
}

// The colors cards know, as they look; a priority's is whichever is closest to the one its site gave it.
const PALETTE: [GithubColor, number, number, number][] = [
  ["GRAY", 125, 125, 125],
  ["BLUE", 47, 129, 247],
  ["GREEN", 63, 185, 80],
  ["YELLOW", 222, 184, 35],
  ["ORANGE", 240, 136, 62],
  ["RED", 222, 72, 77],
  ["PINK", 226, 117, 173],
  ["PURPLE", 163, 113, 247],
];

// None where that's gray, or isn't a color.
function closestColor(hex = ""): GithubColor | undefined {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return undefined;
  const value = Number.parseInt(hex.slice(1), 16);
  const far = ([, r, g, b]: (typeof PALETTE)[number]) => Math.hypot((value >> 16) - r, ((value >> 8) & 255) - g, (value & 255) - b);
  const [[color]] = [...PALETTE].sort((a, b) => far(a) - far(b));
  return color === "GRAY" ? undefined : color;
}

// A status's category, which is all Jira says of where it is on a board, in order.
const CATEGORIES = ["new", "indeterminate", "done"];
const CATEGORY_COLORS: Record<string, GithubColor> = { new: "GRAY", indeterminate: "BLUE", done: "GREEN" };

// Its project is its board. Its priority ranks as the site orders them, and not at all where they couldn't be read [NXT-02].
export function issue(item: WorkItem, host: string, priorities: Priority[]): Issue | null {
  const of = ref(item, host);
  const name = splitName(item.key);
  if (!of || !name) return null;
  const colors = Object.fromEntries(
    priorities.flatMap(({ name, statusColor }) => {
      const color = closestColor(statusColor);
      return color ? [[name, color]] : [];
    }),
  );
  const ranked = priorities.some(({ name }) => name === item.priority?.name);
  return {
    ...of,
    createdAt: iso(item.created) ?? "",
    ...(item.issuetype ? { type: item.issuetype.name } : {}),
    labels: item.labels ?? [],
    fields: item.priority ? [{ name: "Priority", value: item.priority.name, ...(ranked ? { options: priorities.map((one) => one.name), colors } : {}) }] : [],
    sources: [`repo:${name.project}`],
    openChanges: [],
    boards: [
      {
        id: name.project,
        title: item.project?.name ?? name.project,
        ...(item.status ? { status: item.status.name, color: CATEGORY_COLORS[item.status.statusCategory?.key ?? ""] ?? "GRAY" } : {}),
      },
    ],
  };
}

// The statuses some issue is in, by project, in their categories' order, as a project may have a workflow per type [NXT-03].
export function statuses(items: WorkItem[]): LiveData["boardStatuses"] {
  const found: Record<string, { name: string; category: number }[]> = {};
  for (const { key, status } of items) {
    const project = splitName(key)?.project;
    if (!project || !status) continue;
    const list = (found[project] ??= []);
    if (!list.some(({ name }) => name === status.name)) list.push({ name: status.name, category: CATEGORIES.indexOf(status.statusCategory?.key ?? "") });
  }
  const ordered = (list: { name: string; category: number }[]) => list.sort((a, b) => a.category - b.category || a.name.localeCompare(b.name));
  return Object.fromEntries(Object.entries(found).map(([project, list]) => [project, ordered(list).map(({ name, category }) => ({ name, color: CATEGORY_COLORS[CATEGORIES[category]] ?? "GRAY" }))]));
}

// Jira has no such mark on a resolution, so it goes by what they're called; a site may call them something else.
const NOT_PLANNED = /\b(?:won['’]?t|wont|will not)\b|duplicate|declined|cancell?ed|reject|obsolete|invalid|cannot reproduce|can['’]?t reproduce|not (?:a bug|planned|doing)|abandon/i;

export function closedIssue(item: WorkItem, host: string): ClosedIssue | null {
  const of = ref(item, host);
  const closedAt = iso(item.statuscategorychangedate);
  if (!of || !closedAt) return null;
  return { ...of, closedAt, notPlanned: NOT_PLANNED.test(item.resolution?.name ?? ""), closedBy: null, ...(item.issuetype ? { type: item.issuetype.name } : {}), labels: item.labels ?? [] };
}
