import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ArchiveResult } from "../shared/archive";
import { repoOfProject } from "../shared/identity";
import type { SessionWorkspaceEntry } from "../shared/item-sessions";
import type { PaseoAgentEntry } from "../shared/linked-sessions";
import { everyPage } from "../shared/paging";
import { archiveSessions } from "./archive";
import type { ChangeLedger } from "./changes";
import { gitLabHost } from "./gitlab/source";
import { gitHubOnGh } from "./github/source";
import { bitbucketCloud } from "./bitbucket/source";
import { runBkt } from "./bitbucket/bkt";
import { runGlab } from "./gitlab/glab";
import { jiraSite } from "./jira/source";
import type { Adapter, Source } from "./source";
import type { Store } from "./store";
import { runTwg } from "./jira/twg";

type Paseo = PluginHandlerContext["paseo"];

// Everything the service reaches outside itself: its sources, Paseo, its files and the clock. Real here; made up for previews
// in fixture.ts, and for tests.
export interface Port {
  // The hosts always listed, one source each: GitHub's, signed in or not, so setup can say what's missing.
  sources: Source[];
  // Every other kind of source.
  adapters?: Adapter[];
  paseo: {
    // My Paseo projects' repositories, on any host [NXT-08].
    projectRepos(paseo: Paseo): Promise<string[]>;
    // Archives sessions, and `worktrees` kept before, tried again on their own [ATT-22].
    archive(paseo: Paseo, agentIds: string[], confirm: boolean, terminals: string[], worktrees: string[]): Promise<ArchiveResult>;
    // Every page of Paseo's agents and workspaces, as the client lists them, to tell whose turn just ended [FRESH-04].
    sessions(paseo: Paseo): Promise<{ agents: PaseoAgentEntry[]; workspaces: SessionWorkspaceEntry[] }>;
  };
  store: Store;
  // Fetches beyond the schedule and ⟳: once GitHub caught up with my action [FRESH-02], and the extra live refreshes after
  // my sessions' turns, while my CI runs and when the screen opens [FRESH-01]. Previews turn them off: their made-up GitHub
  // starts over on every live fetch, bringing back what a scenario dismissed, and its checks never finish.
  backgroundRefreshes: boolean;
  // A refresh's ledger, for previews to put their notes in [HIS-07].
  ledger?(ledger: ChangeLedger, now: Date, host: string): ChangeLedger;
  now(): number;
  // Runs `run` once after `ms`; calling the answer cancels it.
  setTimer(run: () => void, ms: number): () => void;
}

export function setTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

export function realPort(store: Store): Port {
  return {
    sources: [gitHubOnGh(Date.now)],
    adapters: [gitLabHost(runGlab), jiraSite(runTwg), bitbucketCloud(runBkt)],
    paseo: {
      projectRepos: async (paseo) => {
        const { projects } = await paseo.projects.list();
        return [...new Set(projects.map((project) => repoOfProject(project.projectKey)).filter((repo): repo is string => !!repo))].sort();
      },
      archive: archiveSessions,
      sessions: async (paseo) => {
        const [agents, workspaces] = await Promise.all([everyPage((page) => paseo.agents.list({ page })), everyPage((page) => paseo.workspaces.list({ page }))]);
        return { agents: agents.map((entry) => entry.agent), workspaces };
      },
    },
    store,
    backgroundRefreshes: true,
    now: Date.now,
    setTimer,
  };
}
