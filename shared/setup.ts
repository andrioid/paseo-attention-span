import { z } from "zod";
import type { FieldRole } from "./config";

// What getting started needs, for the setup checklist [SET-01] and the settings screen [SRC-02].

export interface ConfigStatus {
  // Why config.json can't be read, if it can't. The settings screen won't overwrite it then.
  error: string | null;
  orgs: string[];
  repos: string[];
  // Where Next up looks; none chosen falls back to `orgs` and `repos`, then my Paseo projects [NXT-04, NXT-08].
  nextUp: { mine: boolean; orgs: string[]; repos: string[] };
  // The issue field chosen for each role, null when turned off; a role left out uses the field named after it [NXT-04].
  fields: Partial<Record<FieldRole, string | null>>;
  // Replies on others' threads count without a tag [ATT-17].
  followThreads: boolean;
  // A tag waits only if it asks a question [WAI-01].
  onlyQuestionsWait: boolean;
  // Bitbucket Cloud through bkt [SRC-03].
  bitbucket: { enabled: boolean; workspaces: string[]; repos: string[] };
  // Jira Cloud through twg, for Next up [SRC-04].
  jira: { enabled: boolean; projects: string[] };
}

export interface SetupStatus {
  gh: {
    found: boolean;
    // The account gh is signed in as; null when it isn't, with gh's reason in `error`.
    login: string | null;
    error: string | null;
  };
  config: ConfigStatus;
}

// Nothing loads until these are fixed, so the checklist takes the tabs' place.
export function blocks(status: SetupStatus): boolean {
  return !status.gh.found || !status.gh.login || !!status.config.error;
}

// An org or repo checked on GitHub before it's saved: its exact name, or why it can't be added.
export type CoverageCheck = { name: string; error: null } | { name: null; error: string };
export const CoverageKind = z.enum(["org", "repo"]);
export type CoverageKind = z.infer<typeof CoverageKind>;

// A single-select issue field Next up can use, merged by name across the orgs that have it [NXT-04].
export interface IssueField {
  name: string;
  options: string[];
  orgs: string[];
}

// Whether twg can read Jira, and which site it reads, for Settings [SRC-04].
export interface JiraStatus {
  found: boolean;
  // The Atlassian site twg asks, like "acme.atlassian.net"; null when it can't read Jira, with its reason in `error`.
  site: string | null;
  error: string | null;
}

// Who bkt is signed in as and which workspace its context uses, for Settings and the setup checklist [SET-01].
export interface BitbucketStatus {
  found: boolean;
  // Bitbucket's display name; null when bkt isn't signed in, with its reason in `error`.
  user: string | null;
  workspace: string | null;
  error: string | null;
}
