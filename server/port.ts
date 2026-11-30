import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ArchiveResult } from "../shared/archive";
import { type AttentionConfig, githubRepoOf, jiraProjects } from "../shared/config";
import type { SessionWorkspaceEntry } from "../shared/item-sessions";
import type { PaseoAgentEntry } from "../shared/linked-sessions";
import { everyPage } from "../shared/paging";
import { archiveSessions } from "./archive";
import { type GitHub, gitHub } from "./fetch";
import { BitbucketReader } from "./bitbucket";
import type { BitbucketData, BitbucketHistory } from "./bitbucket-types";
import type { BitbucketStatus, JiraStatus } from "../shared/setup";
import { bktApi, bktStatus } from "./bkt";
import { checkJiraProject, type JiraData, JiraReader } from "./jira";
import { twgAnswer } from "./twg";
import { graphql, graphqlResult } from "./gh";
import type { Store } from "./store";

type Paseo = PluginHandlerContext["paseo"];

// Everything the service reaches outside itself: GitHub, Paseo, its files and the clock. Real here; made up for previews
// in fixture.ts, and for tests.
export interface Port {
  github: GitHub;
  // Bitbucket Cloud, read through bkt [SRC-03].
  bitbucket: {
    // `projectKeys` are my Paseo projects' keys, whose Bitbucket repos are asked for review requests.
    live(config: AttentionConfig, now: Date, projectKeys: string[]): Promise<BitbucketData>;
    // What I merged and reviewed since `since`, for History and Wrap up [BB-02].
    history(config: AttentionConfig, since: string, now: Date, projectKeys: string[]): Promise<BitbucketHistory>;
    status(config: AttentionConfig): Promise<BitbucketStatus>;
    // Whether a workspace or a "workspace/slug" repo exists, for Settings; its exact name, or why not.
    checkRepo(config: AttentionConfig, repo: string): Promise<{ name: string; error: null } | { name: null; error: string }>;
  };
  // Jira Cloud, read through twg, for Next up [SRC-04].
  jira: {
    live(config: AttentionConfig, now: Date): Promise<JiraData>;
    status(): Promise<JiraStatus>;
    // Whether a project exists, by its key, for Settings; its key as Jira spells it, or why not.
    checkProject(name: string): Promise<{ name: string; error: null } | { name: null; error: string }>;
  };
  paseo: {
    // My Paseo projects' GitHub repos [NXT-08].
    projectRepos(paseo: Paseo): Promise<string[]>;
    // My Paseo projects' keys, for Bitbucket's repos [SRC-03].
    projectKeys(paseo: Paseo): Promise<string[]>;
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
  now(): number;
  // Runs `run` once after `ms`; calling the answer cancels it.
  setTimer(run: () => void, ms: number): () => void;
}

export function setTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

export function realPort(store: Store): Port {
  const reader = new BitbucketReader();
  const jira = new JiraReader();
  return {
    github: gitHub({ graphql, graphqlResult }),
    bitbucket: {
      live: (config, now, projectKeys) => reader.read(config.bitbucket, now, config.mentionDays, projectKeys),
      history: (config, since, now, projectKeys) => reader.history(config.bitbucket, since, now, config.mentionDays, projectKeys),
      status: (config) => bktStatus(config.bitbucket.context),
      // A workspace, "acme", or a repo, "acme/shop", checked on Bitbucket before it's saved [SRC-03].
      checkRepo: async (config, name) => {
        const workspace = /^[\w.-]+$/.test(name);
        if (!workspace && !/^[\w.-]+\/[\w.-]+$/.test(name)) return { name: null, error: "Use workspace or workspace/repo, like acme or acme/shop" };
        try {
          const found = await bktApi(config.bitbucket.context)<{ slug?: string; full_name?: string }>(workspace ? `/workspaces/${name}` : `/repositories/${name}`, { fields: workspace ? "slug" : "full_name" });
          return { name: (workspace ? found.slug : found.full_name) ?? name, error: null };
        } catch (error) {
          return { name: null, error: /404|not found/i.test((error as Error).message) ? `${name} wasn't found on Bitbucket, or bkt's account can't see it` : (error as Error).message };
        }
      },
    },
    jira: {
      live: (config, now) => jira.read(jiraProjects(config), now.getTime()),
      status: () => jiraStatus(),
      checkProject: checkJiraProject,
    },
    paseo: {
      projectRepos: async (paseo) => {
        const { projects } = await paseo.projects.list();
        return [...new Set(projects.map((project) => githubRepoOf(project.projectKey)).filter((repo): repo is string => !!repo))].sort();
      },
      projectKeys: async (paseo) => (await paseo.projects.list()).projects.map((project) => project.projectKey).filter((key): key is string => !!key),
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

// Whether twg can read Jira: one search for an issue of mine, which also says which site it asks [SRC-04].
export async function jiraStatus(): Promise<JiraStatus> {
  try {
    const answer = await twgAnswer(["jira", "workitem", "query", "--jql", "assignee = currentUser()", "--limit", "1"]);
    return { found: true, site: answer.request?.site ?? "your Atlassian site", error: null };
  } catch (error) {
    const message = (error as Error).message;
    return { found: !/isn't on the daemon's PATH/.test(message), site: null, error: message };
  }
}
