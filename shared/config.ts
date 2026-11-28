import { z } from "zod";
import { sameName } from "./names";

// Session types, each with its own prompt template and profile lookup.
export const SessionKind = z.enum(["review", "fix", "address", "rebase", "refresh", "start", "land"]);
export type SessionKind = z.infer<typeof SessionKind>;

export const MergeMethod = z.enum(["squash", "merge", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethod>;

// An org issue field and how its values rank; values match by name, so "Small" matches "🐇 Small (0.5-2d)".
const RankedField = z.object({
  field: z.string(),
  // Best first. Without it, the field's own option order applies.
  order: z.array(z.string()).optional(),
});

// Where a session starts: a workspace already on the PR's branch, falling back to a new worktree, or always a new worktree.
export const SessionWorkspace = z.enum(["branch", "new"]);
export type SessionWorkspace = z.infer<typeof SessionWorkspace>;

// How one session type starts, set directly rather than through a Paseo profile [SES-01, SES-02, SES-04]. Each field left out
// falls back to the "default" template, then to the profile and the built-in prompt.
export const SessionTemplate = z.object({
  // The agent: a Paseo provider ("claude", "codex"), a model of it, its mode and thinking option, as Paseo names them.
  provider: z.string().optional(),
  model: z.string().optional(),
  mode: z.string().optional(),
  thinking: z.string().optional(),
  // Skills the agent is told to use, by name.
  skills: z.array(z.string()).optional(),
  workspace: SessionWorkspace.optional(),
  // The action opens the options sheet instead of starting at once.
  ask: z.boolean().optional(),
  // Replaces the built-in prompt; per forge, `github`, `bitbucket` or, for a Jira issue's start, `jira` replaces it again.
  prompt: z.string().optional(),
  github: z.object({ prompt: z.string().optional() }).optional(),
  bitbucket: z.object({ prompt: z.string().optional() }).optional(),
  jira: z.object({ prompt: z.string().optional() }).optional(),
});
export type SessionTemplate = z.infer<typeof SessionTemplate>;

// ~/.config/paseo-attention-span/config.json, edited by hand [SRC-01].
export const AttentionConfig = z.object({
  // GitHub orgs and "owner/name" repos to cover. Both empty means everything involving me.
  orgs: z.array(z.string()).default([]),
  repos: z.array(z.string()).default([]),
  // Agent profile name per session type. A missing profile falls back to "default",
  // then to Paseo's defaults [SES-06].
  profiles: z
    .object({ default: z.string().default("default") })
    .catchall(z.string())
    .default({ default: "default", review: "review" }),
  // Replaces a built-in prompt template [SES-04].
  prompts: z.partialRecord(SessionKind, z.string()).default({}),
  // A template per session type, and "default" for every type; ahead of `profiles` and `prompts` [SES-01, SES-04].
  sessions: z.partialRecord(z.enum([...SessionKind.options, "default"]), SessionTemplate).default({}),
  // Where an issue repo's code lives, "owner/name" -> "owner/name", for issues kept apart from the code [SES-07]. A Jira
  // project's key maps the same way, to a GitHub repo or a Bitbucket one as "bitbucket.org/workspace/slug" [SRC-04].
  codeRepos: z.record(z.string(), z.string()).default({}),
  // Merge method per "owner/name" [PRS-04].
  mergeMethods: z.record(z.string(), MergeMethod).default({}),
  waitingTooLongDays: z.number().positive().default(3),
  // A digest, not a live view: GitHub is asked at most this often unless I press ⟳ [GH-01].
  refreshMinutes: z.number().min(5).default(15),
  staleDraftDays: z.number().positive().default(30),
  mentionDays: z.number().positive().default(30),
  // Follow threads I've commented on: a recent reply after mine on someone else's thread shows without a tag.
  // Off: only my own threads and mentions [ATT-17].
  followThreads: z.boolean().default(false),
  // Only questions wait: my words that tag someone wait on them only if they ask something. Off: a tag alone waits [WAI-01].
  onlyQuestionsWait: z.boolean().default(false),
  // How many weeks History shows [HIS-01].
  historyWeeks: z.number().int().positive().default(4),
  // Bitbucket Cloud, read through the host's `bkt` login; read-only [SRC-03, SEC-02, SAFE-02].
  bitbucket: z
    .object({
      enabled: z.boolean().default(false),
      // A bkt context; bkt's active one when left out.
      context: z.string().optional(),
      // Workspaces whose PRs of mine are listed; none means the context's own workspace.
      workspaces: z.array(z.string()).default([]),
      // "workspace/slug" repos always asked for review requests, besides my Paseo projects' and the recently active ones.
      repos: z.array(z.string()).default([]),
      // Checks per "workspace/slug" that only say a PR isn't ready to merge yet, like a commit-message check that a
      // merge session fixes. Failing alone, they leave the PR ready, for Merge with agent [SES-14].
      mergeChecks: z.record(z.string(), z.array(z.string())).default({}),
    })
    .default({ enabled: false, workspaces: [], repos: [], mergeChecks: {} }),
  // Jira Cloud, read through the host's `twg` login, for Next up: issues assigned to me or nobody in these projects, by
  // key, like "PROJ" [SRC-04]. The only writes are Claim and Unclaim, each from a tap.
  jira: z
    .object({
      enabled: z.boolean().default(false),
      projects: z.array(z.string()).default([]),
    })
    .default({ enabled: false, projects: [] }),
  // Unclaimed issues to pick from [NXT-04]. With no sources chosen, Next up looks in `orgs` and `repos` [NXT-08].
  nextUp: z
    .object({
      // Sources: my own repos (not forks), whole orgs, and single "owner/name" repos.
      mine: z.boolean().default(false),
      orgs: z.array(z.string()).default([]),
      repos: z.array(z.string()).default([]),
      // Which org issue fields rank and filter the list [NXT-02, NXT-03]. Left out, the field named after the role is used if
      // the org has one; null turns it off.
      priority: RankedField.nullable().optional(),
      effort: RankedField.nullable().optional(),
      scope: z.object({ field: z.string() }).nullable().optional(),
    })
    .default({ mine: false, orgs: [], repos: [] }),
});
export type AttentionConfig = z.infer<typeof AttentionConfig>;

// Where Next up looks, one search each; `id` is what the chips I pick remember [NXT-09].
export interface NextUpSource {
  id: string;
  label: string;
}

export function nextUpSources({ nextUp, jira }: Pick<AttentionConfig, "nextUp"> & Partial<Pick<AttentionConfig, "jira">>): NextUpSource[] {
  return [
    ...(nextUp.mine ? [{ id: "mine", label: "My repos" }] : []),
    ...nextUp.orgs.map((org) => ({ id: `org:${org}`, label: org })),
    ...nextUp.repos.map((repo) => ({ id: `repo:${repo}`, label: repo })),
    ...jiraProjects({ jira }).map((project) => ({ id: jiraSource(project), label: `Jira ${project}` })),
  ];
}

// The Jira projects Next up reads, once Jira is on [SRC-04].
export function jiraProjects({ jira }: Partial<Pick<AttentionConfig, "jira">>): string[] {
  return jira?.enabled ? jira.projects : [];
}
// The source id of a Jira project, for Next up's source filter [NXT-09, SRC-04].
export const jiraSource = (project: string) => `jira:${project.toUpperCase()}`;

// What Next up uses org issue fields for, chosen in settings [NXT-04].
export const FIELD_ROLES = ["priority", "effort", "scope"] as const;
export type FieldRole = (typeof FIELD_ROLES)[number];
// The field each role uses until I choose: one with the role's name, like "Priority".
export const DEFAULT_FIELD: Record<FieldRole, string> = { priority: "Priority", effort: "Effort", scope: "Scope" };

// The field a role uses: the chosen one, none if turned off, else the one named after it [NXT-04].
export function nextUpField({ nextUp }: Pick<AttentionConfig, "nextUp">, role: FieldRole): { field: string; order?: string[] } | undefined {
  const chosen = nextUp[role];
  return chosen === undefined ? { field: DEFAULT_FIELD[role] } : (chosen ?? undefined);
}

// "owner/name" of a Paseo project with a GitHub remote, from its project key; an SSH-over-443 remote is keyed by
// its host, ssh.github.com.
export function githubRepoOf(projectKey: string | null | undefined): string | null {
  return /^remote:(?:ssh\.)?github\.com\/(.+)$/i.exec(projectKey ?? "")?.[1] ?? null;
}

// "workspace/slug" of a Paseo project with a Bitbucket Cloud remote, from its project key [SES-05]. An SSH remote can
// be keyed by its host, ssh.bitbucket.org or altssh.bitbucket.org, rather than bitbucket.org.
export function bitbucketRepoOf(projectKey: string | null | undefined): string | null {
  return /^remote:(?:(?:alt)?ssh\.)?bitbucket\.org\/(.+)$/i.exec(projectKey ?? "")?.[1]?.replace(/\.git$/, "") ?? null;
}

// The repository whose checkout a session on an issue from `repo` works in [SES-07].
export function codeRepoFor(config: Pick<AttentionConfig, "codeRepos">, repo: string): string {
  const mapped = Object.entries(config.codeRepos).find(([issues]) => sameName(issues, repo));
  return mapped?.[1] ?? repo;
}

// A codeRepos value as a repo and its forge: "bitbucket.org/acme/shop" is Bitbucket's acme/shop, anything else GitHub's
// [SES-07, SRC-04].
export function codeRepoPlace(value: string): { repo: string; forge: "github" | "bitbucket" } {
  const bitbucket = /^bitbucket\.org\/(.+)$/i.exec(value)?.[1];
  return bitbucket ? { repo: bitbucket, forge: "bitbucket" } : { repo: value, forge: "github" };
}
