import { type AttentionView, type AgentSummary, isWorking, type WrapItem } from "./attention";
import { type ChatFooter, sessionItems } from "./chat-footer";
import { PARENT_AGENT_LABEL } from "./linked-sessions";
import type { SessionEntries } from "./session-cache";

// Paseo tracks messages separately from decisions in chat [NAV-07].
export const ACTION_AT = "attention-span.lastActionAt";
export function recentSessions<T extends SessionRow>(rows: T[]) {
  return rows.filter((r) => r.actionAt).sort((a, b) => b.actionAt!.localeCompare(a.actionAt!));
}
// Stable groups even as the selected conversation changes state [NAV-11, NAV-12].
export type Bucket = "active" | "waiting" | "merged";
export interface SessionRow {
  id: string;
  title: string;
  actionAt: string | null;
  input: boolean;
  unread: boolean;
  running: boolean;
  ci: boolean;
  footer?: ChatFooter;
  bucket: Bucket;
}

export function mergedItem(footer?: ChatFooter): WrapItem | undefined {
  const item = footer?.item;
  if (!item?.wrap || item.wrap.ask || item.closedUnmerged || item.section !== "wrap") return;
  if (item.change ? item.change.kind !== "merged" : item.kind !== "pr" && !item.children.some((child) => child.mergedAt || child.state === "MERGED")) return;
  return item as WrapItem;
}

// The project and recent lists include sessions that have never had an Attention item [NAV-03].
export function sidebarRows(view: AttentionView | undefined, sessions: AgentSummary[], entries?: SessionEntries): SessionRow[] {
  const items = view ? sessionItems(view, sessions) : new Map<string, ChatFooter>();
  const agents = [...(entries?.agents.values() ?? [])].flatMap(({ entry }) => (entry && !entry.archivedAt && !entry.labels?.[PARENT_AGENT_LABEL] ? [entry] : []));
  return agents.map((agent) => {
    const footer = items.get(agent.id);
    const item = footer?.item;
    const input = !!agent.requiresAttention && agent.attentionReason !== "finished";
    const unread = !!agent.requiresAttention && !input;
    const running = isWorking(agent);
    const ci = item?.section === "ci" || !!item?.ciFailing;
    const busy = running || input || unread || ci || agent.status === "error";
    const bucket = busy ? "active" : mergedItem(footer) ? "merged" : footer && !footer.mine ? "waiting" : "active";
    const title = agent.title?.trim() || footer?.title || "Untitled session";
    const action = agent.metadata?.[ACTION_AT];
    const actionAt = typeof action === "string" && action > (agent.lastUserMessageAt ?? "") ? action : (agent.lastUserMessageAt ?? null);
    return { id: agent.id, title, actionAt, input, unread, running, ci, footer, bucket };
  });
}

export function matchesSession({ title, footer }: SessionRow, query: string) {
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
