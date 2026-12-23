// The preview's sessions, as Paseo would list them: the preview daemon has no agent provider, so the client's preview
// session source serves these instead of Paseo's own lists (client/session-source.ts).
import { SESSIONS } from "./fixture-data";
import { ITEM_LABEL, KIND_LABEL, LABEL, type SessionWorkspaceEntry } from "./item-sessions";
import { PARENT_AGENT_LABEL, type PaseoAgentEntry } from "./linked-sessions";

export interface FixtureEntries {
  agents: PaseoAgentEntry[];
  workspaces: SessionWorkspaceEntry[];
}

// The made-up sessions as Paseo's entries, their times counted back from `now`.
export function fixtureEntries(now: number): FixtureEntries {
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const agents: PaseoAgentEntry[] = [];
  const workspaces: SessionWorkspaceEntry[] = [];
  for (const session of SESSIONS) {
    const workspaceId = session.workspace ? `WS_${session.id}` : null;
    agents.push({
      id: session.id,
      labels: { [LABEL]: "1", [ITEM_LABEL]: session.itemKey, ...(session.kind ? { [KIND_LABEL]: session.kind } : {}) },
      status: session.status,
      requiresAttention: !!session.requiresAttention,
      attentionReason: session.attentionReason,
      title: session.title ?? `Fixture session ${session.id}`,
      workspaceId,
      updatedAt: at(session.minutesAgo),
    });
    for (let n = 1; n <= (session.subAgents ?? 0); n++) {
      agents.push({ id: `${session.id}-sub-${n}`, labels: { [PARENT_AGENT_LABEL]: session.id }, status: "idle", title: "Review", workspaceId, updatedAt: at(session.minutesAgo) });
    }
    if (session.workspace && workspaceId) {
      const { branch, dirty, ahead, preview } = session.workspace;
      workspaces.push({
        id: workspaceId,
        workspaceKind: "worktree",
        name: `Workspace for ${branch}`,
        workspaceDirectory: `/tmp/attention-span/${branch}`,
        gitRuntime: { currentBranch: branch, isDirty: dirty ?? null, aheadOfOrigin: ahead ?? null },
        ...(preview ? { preview } : {}),
      });
    }
  }
  return { agents, workspaces };
}

// While the view says so, the sessions started on issues are as good as archived, so Doing can clear [SES-11].
export const startedOnIssue = (agent: PaseoAgentEntry): boolean => agent.labels?.[KIND_LABEL] === "start";

// Sessions, sub-agents included, shown only in the full Wrap up.
const FULL_WRAP_UP = SESSIONS.filter(({ fullWrapUp }) => fullWrapUp).map(({ id }) => id);
export const inFullWrapUpOnly = (agent: PaseoAgentEntry): boolean => FULL_WRAP_UP.some((id) => agent.id === id || agent.id.startsWith(`${id}-sub-`));
