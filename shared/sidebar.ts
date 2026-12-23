import { type AttentionView, type AgentSummary, agentState, type AgentState, SECTIONS, type WrapItem } from "./attention";
import { type ChatFooter, sessionItems } from "./chat-footer";
import { PARENT_AGENT_LABEL, type PaseoAgentEntry } from "./linked-sessions";
import type { SessionEntries } from "./session-cache";

// Paseo tracks messages separately from decisions in chat [NAV-07].
export const ACTION_AT = "attention-span.lastActionAt";
export function actionTime(agent: PaseoAgentEntry) {
  const action = agent.metadata?.[ACTION_AT];
  return typeof action === "string" && action > (agent.lastUserMessageAt ?? "") ? action : (agent.lastUserMessageAt ?? null);
}
export function recentWorkspaces<T extends WorkspaceRow>(rows: T[]) {
  return rows.filter((r) => r.actionAt).sort((a, b) => b.actionAt!.localeCompare(a.actionAt!));
}
// Stable groups even as the selected workspace changes state [NAV-11, NAV-12].
export type Bucket = "active" | "waiting" | "merged";
export interface SessionRow {
  id: string;
  title: string;
  actionAt: string | null;
  state: AgentState;
  check?: "checks" | "manual";
  footer?: ChatFooter;
  bucket: Bucket;
}

export function mergedItem(footer?: ChatFooter): WrapItem | undefined {
  const item = footer?.item;
  if (!item?.wrap || item.wrap.ask || item.closedUnmerged || item.section !== "wrap") return;
  if (item.change ? item.change.kind !== "merged" : item.kind !== "pr" && !item.children.some((child) => child.mergedAt || child.state === "MERGED")) return;
  return item as WrapItem;
}

// A workspace owns navigation. The primary card keeps its own session ID for actions.
// Use Paseo's linked PR first, then prefer checks and actionable work over quiet items.
export interface WorkspaceRow extends SessionRow {
  tabs: SessionRow[];
  primary?: SessionRow;
  labels: readonly string[];
}
export function workspaceRow(
  space: { id: string; title?: string | null; branch?: string | null; name: string; labels?: readonly string[]; pr?: string; lastPromptAt?: string | null },
  tabs: SessionRow[],
): WorkspaceRow {
  const linked = tabs.filter((t) => t.footer);
  const primary =
    (space.pr ? linked.find((t) => t.footer?.refs.some((r) => r.url === space.pr)) : undefined) ??
    linked.find((t) => t.check === "checks") ??
    linked.find((t) => t.check) ??
    linked.find((t) => t.bucket === "active") ??
    linked.find((t) => t.bucket === "waiting") ??
    linked[0];
  const state = (["input", "failed", "running", "unread"] as const).find((s) => tabs.some((t) => t.state === s)) ?? "idle";
  const check = tabs.find((t) => t.check === "checks")?.check ?? tabs.find((t) => t.check)?.check;
  const actionAt = tabs.reduce<string | null>((at, t) => (t.actionAt && (!at || t.actionAt > at) ? t.actionAt : at), space.lastPromptAt ?? null);
  const bucket = state !== "idle" || check || !tabs.length || tabs.some((t) => t.bucket === "active") ? "active" : linked.some((t) => t.bucket === "waiting") ? "waiting" : "merged";
  return { id: space.id, title: space.title?.trim() || space.branch || space.name, labels: space.labels ?? [], tabs, primary, state, check, actionAt, bucket, footer: primary?.footer };
}

// Tab data enriches the workspace and the chat footer without adding navigation rows.
export function sidebarRows(view: AttentionView | undefined, sessions: AgentSummary[], entries?: SessionEntries): SessionRow[] {
  const inherited = new Set(sessions.filter((s) => s.inheritedItem).map((s) => s.id));
  const items = view ? sessionItems(view, sessions) : new Map<string, ChatFooter>();
  const agents = [...(entries?.agents.values() ?? [])].flatMap(({ entry }) => (entry && !entry.archivedAt && !entry.labels?.[PARENT_AGENT_LABEL] ? [entry] : []));
  return agents.map((agent) => {
    const footer = items.get(agent.id);
    const item = footer?.item;
    const state = agentState(agent);
    const check = footer?.check;
    const busy = state !== "idle" || check;
    const bucket = busy ? "active" : mergedItem(footer) && !inherited.has(agent.id) ? "merged" : item && !footer?.mine && SECTIONS[item.section].tab === "waiting" ? "waiting" : "active";
    const title = agent.title?.trim() || footer?.title || "Untitled session";
    const actionAt = actionTime(agent);
    return { id: agent.id, title, actionAt, state, check, footer, bucket };
  });
}

function matchesSession({ title, footer }: SessionRow, query: string) {
  const item = footer?.item;
  return [
    title,
    footer?.title,
    footer?.repo,
    item?.target.title,
    ...(item?.children ?? []).flatMap((child) => [child.title, child.key, "#" + child.number]),
    item?.repo,
    ...(footer?.refs ?? []).map((r) => "#" + r.label),
  ].some((text) => text?.toLowerCase().includes(query));
}

export type Filters = { text: string; attention: boolean; agents: string[]; checks: string[]; labels: string[]; projects: string[]; hosts: string[] };
export const emptyFilters: Filters = { text: "", attention: false, agents: [], checks: [], labels: [], projects: [], hosts: [] };
export function labelKey(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}
export function matchesFilters(row: WorkspaceRow, filters: Filters, project: string, name: string, host: string) {
  const { labels, tabs } = row;
  const query = filters.text.trim().toLowerCase();
  return (
    (!filters.attention || row.check || tabs.some((t) => t.state !== "idle" && t.state !== "running")) &&
    (!filters.agents.length || filters.agents.includes(row.state) || tabs.some((t) => filters.agents.includes(t.state))) &&
    (!filters.checks.length || tabs.some((t) => t.check && filters.checks.includes(t.check))) &&
    (!filters.projects.length || filters.projects.includes(project)) &&
    (!filters.hosts.length || filters.hosts.includes(host)) &&
    (!filters.labels.length || (labels.length ? labels.some((l) => filters.labels.includes(labelKey(l))) : filters.labels.includes(""))) &&
    (!query || name.toLowerCase().includes(query) || matchesSession(row, query) || tabs.some((t) => matchesSession(t, query)))
  );
}
function projectActivity(rows: (SessionRow & { project: string })[]) {
  const activity = new Map<string, number>();
  for (const row of rows) if (row.actionAt) activity.set(row.project, Math.max(activity.get(row.project) ?? 0, Date.parse(row.actionAt) || 0));
  return activity;
}

export function filtersActive(filters: Filters) {
  return !!filters.text.trim() || filters.attention || filters.projects.length > 0 || filters.hosts.length > 0 || filters.labels.length > 0 || filters.agents.length > 0 || filters.checks.length > 0;
}

// Rank from the whole project, even when filters hide its newest activity [NAV-06, NAV-08, NAV-14].
export function projectGroups<P extends { key: string; hostId: string }>(
  refs: P[],
  names: Map<string, string>,
  all: (SessionRow & { project: string })[],
  filtered: { project: string }[],
  filters: Filters,
  layout: { pins: string[]; hidden: Record<string, number> },
) {
  const activity = projectActivity(all);
  const narrowed = filtersActive(filters);
  const term = filters.text.trim().toLowerCase();
  const visible = refs.filter(
    (p) =>
      !narrowed ||
      filtered.some((r) => r.project === p.key) ||
      (!filters.agents.length &&
        !filters.labels.length &&
        !filters.checks.length &&
        !filters.attention &&
        (!filters.hosts.length || filters.hosts.includes(p.hostId)) &&
        (!filters.projects.length || filters.projects.includes(p.key)) &&
        names.get(p.key)?.toLowerCase().includes(term)),
  );
  const pinned = layout.pins.flatMap((key) => visible.find((p) => p.key === key) ?? []);
  const sorted = visible.filter((p) => !layout.pins.includes(p.key)).sort((a, b) => (activity.get(b.key) ?? 0) - (activity.get(a.key) ?? 0));
  const buried = sorted.filter((p) => layout.hidden[p.key] && !filters.projects.includes(p.key));
  const rest = sorted.filter((p) => !buried.includes(p));

  return { visible, pinned, buried, rest };
}
