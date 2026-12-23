import type { AgentSummary } from "../shared/attention";
import { ago } from "../shared/format";
import { repoText } from "../shared/identity";
import { sessionBadge } from "../shared/item-view";
import type { SheetEntry } from "./sheet";

// A session as a sheet line, under the name of what started it: it opens the session, its state at the end [SES-03, ATT-07].
// Among an item's sessions in different repositories, it names its own [SES-15].
export function sessionEntry(agent: AgentSummary, label: string, onOpen: (agentId: string) => void, among: AgentSummary[] = []): SheetEntry {
  // Non-breaking, so "2h ago" doesn't split across lines beside a badge on phones.
  const when = agent.lastActivityAt ? `${ago(agent.lastActivityAt)} ago`.replace(/ /g, "\u00a0") : null;
  return {
    key: agent.id,
    icon: "agent",
    label,
    detail: [sessionRepo(agent, among), agent.title, when].filter(Boolean).join(" · ") || undefined,
    badge: sessionBadge(agent),
    onPress: () => onOpen(agent.id),
  };
}

const reposOf = (sessions: AgentSummary[]) => sessions.flatMap(({ workspace }) => (workspace?.repo ? [workspace.repo] : []));

// The repository a session works in, where the item's sessions work in more than one; with its host where two share a path.
export function sessionRepo(agent: AgentSummary, among: AgentSummary[]): string | null {
  return apart(among) && agent.workspace?.repo ? repoText(agent.workspace.repo, reposOf(among)) : null;
}

// Whether an item's sessions work in more than one repository.
export function apart(sessions: AgentSummary[]): boolean {
  return new Set(sessions.flatMap(({ workspace }) => (workspace?.repo ? [workspace.repo.toLowerCase()] : []))).size > 1;
}

// A session no action covers, or another one, only on purpose: quiet, near the end [SES-02, SES-03].
export function startAnotherEntry(any: boolean, onPress: () => void): SheetEntry {
  return {
    key: "start-another",
    icon: "plus",
    label: any ? "Start another session…" : "Start a session…",
    detail: "Pick the workspace, agent profile and prompt",
    quiet: true,
    onPress,
  };
}
