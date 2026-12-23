import { z } from "zod";
import type { Hosts } from "./attention";
import { GITHUB_HOST, type ProviderId, shownId } from "./identity";
import { keySet, sameName } from "./names";
import { SYSTEMS } from "./systems";

// Session types, each with its own prompt template and profile lookup.
export const SessionKind = z.enum(["review", "fix", "address", "rebase", "refresh", "start", "fixPr"]);
export type SessionKind = z.infer<typeof SessionKind>;

export const MergeMethod = z.enum(["squash", "merge", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethod>;

// An org issue field and how its values rank; values match by name, so "Small" matches "🐇 Small (0.5-2d)".
const RankedField = z.object({
  field: z.string(),
  // Best first. Without it, the field's own option order applies.
  order: z.array(z.string()).optional(),
});

// Which fields rank and filter Next up [NXT-02, NXT-03]: an org's issue fields, or on GitLab the scope of scoped labels, as
// "priority" of "priority::1". Left out, the one named after the role is used if there is one; null turns it off.
const nextUpFields = {
  // Where its unclaimed issues come from [NXT-16]: where my work shows, only the sources listed, or nowhere. Left out, the
  // sources listed when there are any, else where my work shows, as before there was a choice.
  mode: z.enum(["coverage", "listed", "off"]).optional(),
  priority: RankedField.nullable().optional(),
  effort: RankedField.nullable().optional(),
  scope: z.object({ field: z.string() }).nullable().optional(),
};

// ~/.config/paseo-attention-span/config.json, edited by hand [SRC-01].
export const AttentionConfig = z.object({
  // GitHub orgs and "owner/name" repos to cover. Both empty means everything involving me.
  orgs: z.array(z.string()).default([]),
  repos: z.array(z.string()).default([]),
  // Hosts switched off, like "github.com"; every other one I'm signed in to is on.
  hostsOff: z.array(z.string()).optional(),
  // Agent profile per session type, by its Paseo id or name; Settings picks `review` and `default`. A session type without
  // one, or whose profile is gone, uses `default`'s, then Paseo's default [SES-01, SES-06].
  profiles: z.partialRecord(z.union([SessionKind, z.literal("default")]), z.string()).default({}),
  // Replaces a built-in prompt template [SES-04].
  prompts: z.partialRecord(SessionKind, z.string()).default({}),
  // Where an issue source's code lives, "owner/name" or a Jira project -> the repositories, in the order they were added; one
  // repository on its own, as files had it before a source could have several, is read as a list of one [SES-07].
  codeRepos: z
    .record(
      z.string(),
      z.union([z.string(), z.array(z.string())]).transform((repos) => (Array.isArray(repos) ? repos : [repos])),
    )
    .default({}),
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
  // Unclaimed issues to pick from [NXT-04]. With no sources chosen, Next up looks in `orgs` and `repos` [NXT-08].
  nextUp: z
    .object({
      // Sources: my own repos (not forks), whole orgs, and single "owner/name" repos.
      mine: z.boolean().default(false),
      orgs: z.array(z.string()).default([]),
      repos: z.array(z.string()).default([]),
      ...nextUpFields,
    })
    .default({ mine: false, orgs: [], repos: [] }),
  // The same for GitLab, whose groups have their subgroups in them: `orgs`, `repos` and `nextUp` above are github.com's.
  gitlab: z
    .object({
      groups: z.array(z.string()).default([]),
      projects: z.array(z.string()).default([]),
      nextUp: z
        .object({ mine: z.boolean().default(false), groups: z.array(z.string()).default([]), projects: z.array(z.string()).default([]), ...nextUpFields })
        .default({ mine: false, groups: [], projects: [] }),
    })
    .optional(),
  tangled: z.object({ repositories: z.array(z.string()).default([]), nextUp: z.object({ repositories: z.array(z.string()).default([]), mode: nextUpFields.mode }).optional() }).optional(),
  // Bitbucket's: the workspaces and "workspace/name" repositories covered; none is every one I'm in.
  bitbucket: z.object({ workspaces: z.array(z.string()).default([]), repositories: z.array(z.string()).default([]) }).optional(),
  // Jira's: the projects, by key, whose unclaimed issues Next up has. What's assigned to me is there from all of them.
  jira: z.object({ nextUp: z.object({ projects: z.array(z.string()).default([]) }).default({ projects: [] }) }).optional(),
});
export type AttentionConfig = z.infer<typeof AttentionConfig>;

// What a provider's hosts cover, in one shape: on GitLab an org is a group and a repo a project.
export type Coverage = Pick<AttentionConfig, "orgs" | "repos" | "nextUp">;
type Covering = Coverage & Pick<AttentionConfig, "gitlab" | "jira" | "bitbucket" | "tangled">;
const COVERAGE: Record<ProviderId, (config: Covering) => Coverage> = {
  github: ({ orgs, repos, nextUp }) => ({ orgs, repos, nextUp }),
  gitlab: ({ gitlab }) => {
    const { groups = [], projects = [], nextUp: { groups: from = [], projects: single = [], mine = false, ...fields } = {} } = gitlab ?? {};
    return { orgs: groups, repos: projects, nextUp: { mine, orgs: from, repos: single, ...fields } };
  },
  tangled: ({ tangled }) => ({ orgs: [], repos: tangled?.repositories ?? [], nextUp: { mine: false, orgs: [], repos: tangled?.nextUp?.repositories ?? [], mode: tangled?.nextUp?.mode } }),
  bitbucket: ({ bitbucket }) => ({ orgs: bitbucket?.workspaces ?? [], repos: bitbucket?.repositories ?? [], nextUp: { mine: false, orgs: [], repos: [] } }),
  jira: ({ jira }) => ({ orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: jira?.nextUp.projects ?? [] } }),
};
export const coverageOf = (config: Covering, provider: ProviderId): Coverage => COVERAGE[provider](config);

// Where that's in the file, GitHub's at its top, and what it's called there; Jira has only projects to look in.
export const COVERAGE_KEYS: Record<ProviderId, { under?: string; orgs?: string; repos: string }> = {
  github: { orgs: "orgs", repos: "repos" },
  gitlab: { under: "gitlab", orgs: "groups", repos: "projects" },
  jira: { under: "jira", repos: "projects" },
  tangled: { under: "tangled", repos: "repositories" },
  bitbucket: { under: "bitbucket", orgs: "workspaces", repos: "repositories" },
};

// Whether a provider's choices are at the file's top, as GitHub's are, not under its name.
export const atTop = (provider: ProviderId): boolean => !COVERAGE_KEYS[provider].under;

// The hosts switched off, for looking up [SRC-07].
export const offHosts = ({ hostsOff }: Pick<AttentionConfig, "hostsOff">): Set<string> => keySet((hostsOff ?? []).map((host) => host.trim()));

// Where Next up looks, one search each; `id` is what the chips I pick remember [NXT-09].
export interface NextUpSource {
  id: string;
  label: string;
}

// Every host's, each told from another's once several have some, but a one-host system's, whose names need no host. GitHub's
// come first, read from the file's top level even when the view lists no hosts, as an older server's doesn't. Only a host suggesting from those listed
// has them: its lists are kept for later, but none of its issues comes from them now [NXT-16].
export function nextUpSources(config: Covering, hosts: Hosts = {}): NextUpSource[] {
  const others = Object.entries(hosts).filter(([host]) => host !== GITHUB_HOST);
  // GitHub's unless the view lists hosts without it, as when it's switched off [SRC-07].
  const github = Object.keys(hosts).length === 0 || Object.hasOwn(hosts, GITHUB_HOST) ? [[GITHUB_HOST, "github"] as const] : [];
  const each = [...github, ...others.map(([host, { provider }]) => [host, provider] as const)].map(([host, provider]) => {
    const { nextUp } = coverageOf(config, provider);
    if (nextUpMode({ nextUp }) !== "listed") return [];
    return [
      ...(nextUp.mine ? [{ id: "mine", label: SYSTEMS[provider].covers.mine }] : []),
      ...nextUp.orgs.map((org) => ({ id: `org:${org}`, label: org })),
      ...nextUp.repos.map((repo) => ({ id: `repo:${repo}`, label: repo })),
    ].map(({ id, label }) => ({ id: shownId(host, id), label, host, site: SYSTEMS[provider].site }));
  });
  const several = each.filter((of) => of.length).length > 1;
  return each.flat().map(({ id, label, host, site }) => ({ id, label: several && !site ? `${label} · ${host}` : label }));
}

// The repository of a filter's source, where that's a single one.
export function sourceRepo(id: string): string | undefined {
  const [, host = "", repo] = /^([^/:]+\/)?repo:(.+)$/.exec(id) ?? [];
  return repo && `${host}${repo}`;
}

// What Next up uses org issue fields for, chosen in settings [NXT-04].
export const FIELD_ROLES = ["priority", "effort", "scope"] as const;
export type FieldRole = (typeof FIELD_ROLES)[number];
// The field each role uses until I choose: one with the role's name, like "Priority".
export const DEFAULT_FIELD: Record<FieldRole, string> = { priority: "Priority", effort: "Effort", scope: "Scope" };

// The field a role uses: the chosen one, none if turned off, else the one named after it [NXT-04].
export function nextUpField({ nextUp }: Pick<Coverage, "nextUp">, role: FieldRole): { field: string; order?: string[] } | undefined {
  const chosen = nextUp[role];
  return chosen === undefined ? { field: DEFAULT_FIELD[role] } : (chosen ?? undefined);
}

// The repositories a session on an issue from `repo` may work in, saved for it [SES-07]; none when its code is where it is.
export function savedCodeRepos(config: Pick<AttentionConfig, "codeRepos">, repo: string): string[] {
  return Object.entries(config.codeRepos).find(([issues]) => sameName(issues, repo))?.[1] ?? [];
}

// Where a host's unclaimed issues come from [NXT-16].
export type NextUpMode = NonNullable<AttentionConfig["nextUp"]["mode"]>;
export const nextUpMode = ({ nextUp }: Pick<Coverage, "nextUp">): NextUpMode => nextUp.mode ?? (nextUp.mine || nextUp.orgs.length || nextUp.repos.length ? "listed" : "coverage");
