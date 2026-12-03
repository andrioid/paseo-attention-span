import type { usePaseo } from "@getpaseo/plugin/client";
import type { AttentionView } from "../shared/attention";
import type { AttentionConfig } from "../shared/config";
import { type FeedbackContext, type FeedbackKind, feedbackItemKey, feedbackPrompt } from "../shared/feedback";
import { lastMessages, newIssueItemKey, newIssuePrompt, newIssueTag, newIssueTitle, type SourceSession } from "../shared/new-issue";
import type * as rpc from "../shared/rpc";
import { providerAt } from "../shared/systems";
import type { Calls } from "./calls";
import type { StartElsewhere } from "./item-actions";
import { ITEM_LABEL, KIND_LABEL, LABEL, type RemoteProject, resolveAgentConfig } from "./sessions";

// The sessions started from a sheet of their own, with no card for them: a new issue, and feedback [ISS-01, FB-01]. Each is
// what the sheet's Start hands the screen's startElsewhere, which writes and opens what it made [FRESH-04].

type Paseo = ReturnType<typeof usePaseo>;
type Make = Parameters<StartElsewhere>[0];
type Rpcs = Calls<typeof rpc>;
const providersOf = (calls: Pick<Rpcs, "readyProviders">) => () => calls.readyProviders({}).then((result) => result.providers);

// Feedback, in its scratch folder's workspace, with the first words in the prompt [FB-01].
export interface FeedbackStart {
  kind: FeedbackKind;
  title: string;
  screen: Omit<FeedbackContext, "message" | "dir" | "version">;
  message: string;
  config: AttentionConfig;
}

export function feedbackStart(paseo: Paseo, calls: Pick<Rpcs, "feedbackInfo" | "readyProviders">, { kind, title, screen, message, config }: FeedbackStart): Make {
  return async (source) => {
    const info = await calls.feedbackInfo({});
    const prompt = feedbackPrompt(kind, { ...screen, message, dir: info.source, version: info.version });
    const { agent: agentConfig } = await resolveAgentConfig(paseo, source, providersOf(calls), "start", config);
    const workspace = await source.openWorkspace(info.cwd);
    const agent = await source.createAgent(workspace.id, {
      config: agentConfig,
      title,
      prompt,
      labels: { [LABEL]: "1", [ITEM_LABEL]: feedbackItemKey(kind), [KIND_LABEL]: `feedback-${kind}` },
    });
    return { agent, workspace };
  };
}

// The workspace a new issue was asked for from.
export interface SourceWorkspace {
  projectId: string;
  name: string;
  directory: string;
  branch: string | null;
}

export async function sourceWorkspace(paseo: Paseo, workspaceId: string): Promise<SourceWorkspace | null> {
  const { entries } = await paseo.workspaces.list();
  const workspace = entries.find((entry) => entry.id === workspaceId);
  if (!workspace) return null;
  return {
    projectId: workspace.projectId,
    name: workspace.title ?? workspace.name,
    directory: workspace.workspaceDirectory ?? workspace.projectRootPath,
    branch: workspace.gitRuntime?.currentBranch ?? null,
  };
}

// The session I came from: its title and last few messages. Reading them may fail; the rest still helps.
async function sourceSession(paseo: Paseo, agentId: string, workspace: SourceWorkspace | null): Promise<SourceSession> {
  const agent = paseo.agents.ref(agentId);
  const base = { workspace: workspace?.name ?? null, branch: workspace?.branch ?? null };
  const page = await agent.timeline.refetch({ direction: "tail", limit: 40, projection: "projected" }).catch(() => null);
  if (!agent.current()) await agent.refresh().catch(() => null);
  return { ...base, title: agent.current()?.title ?? null, messages: page ? lastMessages(page.entries) : [] };
}

// A new issue in `repo`, whose code is `codeRepo`, checked out at `checkout` [ISS-01].
export interface NewIssueStart {
  view: AttentionView;
  repo: string;
  codeRepo: string;
  checkout: RemoteProject;
  message: string;
  // The agent profile picked; null for the default.
  profile: string | null;
  // Where the sheet was asked for from, and whether that session's last messages go along.
  request: { workspaceId?: string; agentId?: string };
  from: SourceWorkspace | null;
  withContext: boolean;
}

// In the workspace I came from when it's a checkout of the code, else in the project's own checkout. Next time's starting
// point is remembered before the sheet closes, so it opens with it at once [FRESH-04].
export function newIssueStart(paseo: Paseo, calls: Pick<Rpcs, "readyProviders" | "setNewIssueChoice">, start: NewIssueStart): Make {
  const { view, repo, codeRepo, checkout, message, profile, request, from, withContext } = start;
  return async (sessions, write) => {
    const here = request.workspaceId && from?.projectId === checkout.projectId ? from : null;
    const dir = here?.directory ?? checkout.rootPath;
    const source = request.agentId && withContext ? await sourceSession(paseo, request.agentId, from) : null;
    const title = newIssueTitle(repo, newIssueTag());
    const prompt = newIssuePrompt({ message, repo, provider: providerAt(repo, view.hosts) ?? undefined, codeRepo, dir, source, title });
    const { agent: agentConfig } = await resolveAgentConfig(paseo, sessions, providersOf(calls), "start", view.config, profile ?? undefined);
    const workspace = here && request.workspaceId ? undefined : await sessions.openWorkspace(checkout.rootPath);
    const agent = await sessions.createAgent(workspace?.id ?? request.workspaceId!, {
      config: agentConfig,
      title,
      prompt,
      labels: { [LABEL]: "1", [ITEM_LABEL]: newIssueItemKey(repo) },
    });
    // Only next time's starting point: failing to save it doesn't fail the start.
    const saved = await calls.setNewIssueChoice({ repo, profileId: profile }).catch(() => null);
    if (saved) write({ view: saved });
    return { agent, workspace };
  };
}
