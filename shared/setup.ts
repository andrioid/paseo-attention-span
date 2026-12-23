import { z } from "zod";
import type { AttentionView } from "./attention";
import type { AttentionConfig, FieldRole, NextUpMode } from "./config";
import type { OtherProvider, ProviderId } from "./identity";

// What getting started needs, for the setup checklist [SET-01] and the settings screen [SRC-02].

// What's chosen of a provider's hosts; on GitLab orgs are groups, repos projects and fields the scopes of labels.
export interface Chosen {
  orgs: string[];
  repos: string[];
  // Where Next up looks: following where my work shows, `orgs` and `repos`, then my Paseo projects; else only what's listed, or
  // nowhere [NXT-04, NXT-08, NXT-16].
  nextUp: { mine: boolean; orgs: string[]; repos: string[]; mode: NextUpMode };
  // The issue field chosen for each role, null when turned off; a role left out uses the field named after it [NXT-04].
  fields: Partial<Record<FieldRole, string | null>>;
}

// GitHub's, with each other provider's beside it by name and what's everyone's. An app that's still open from before an update
// reads it too, and saves over what it doesn't find.
export interface ConfigStatus extends Chosen, Partial<Record<OtherProvider, Chosen>> {
  // Why config.json can't be read, if it can't. The settings screen won't overwrite it then.
  error: string | null;
  // Replies on others' threads count without a tag [ATT-17].
  followThreads: boolean;
  // A tag waits only if it asks a question [WAI-01].
  onlyQuestionsWait: boolean;
  // The agent profile sessions use, by id or name as config.json has it [SES-01].
  profiles: AttentionConfig["profiles"];
  // Where each issue source's code lives [SES-07]. Missing from an older server.
  codeRepos?: AttentionConfig["codeRepos"];
}

// A host's CLI.
export interface CliStatus {
  found: boolean;
  // The account it's signed in as; null when it isn't, with its reason in `error`.
  login: string | null;
  // What that account is called, where the login is only an id.
  name?: string;
  error: string | null;
  // It didn't answer in time, which says nothing of the sign-in.
  unanswered?: boolean;
  // What's amiss though it's signed in.
  warning?: string;
}

// What a host's CLI is called and needs, as the checklist and settings say it.
export interface HostCli {
  name: string;
  title: string;
  site: string;
  signIn: string;
  install: string;
}

// A host Attention Span works with here, as the server reports it.
export interface HostStatus {
  host: string;
  provider: ProviderId;
  // Switched off in config.json [SRC-07].
  off: boolean;
  cli: HostCli;
  // Null while it's switched off, as its CLI isn't asked then, and until it has answered.
  status: CliStatus | null;
  // Whether what it covers is chosen in settings.
  covers: boolean;
}

// A provider whose hosts couldn't be told, and none is known from before.
export interface Unchecked {
  provider: ProviderId;
  error: string;
}

export interface SetupStatus {
  hosts: HostStatus[];
  unchecked?: Unchecked[];
  config: ConfigStatus;
}

// What switching a host on or off answers with: the list and the host as they are after it [FRESH-04].
export interface HostSwitched {
  view: AttentionView;
  host: HostStatus;
}

// An org or repo checked on GitHub before it's saved: its exact name, or why it can't be added.
export type CoverageCheck = { name: string; error: null } | { name: null; error: string };
// A project on an issue host, by its key and the name it shows under [SRC-02].
export interface FoundProject {
  key: string;
  name: string;
}
export const CoverageKind = z.enum(["org", "repo"]);
export type CoverageKind = z.infer<typeof CoverageKind>;

// A single-select issue field Next up can use, merged by name across the orgs that have it [NXT-04].
export interface IssueField {
  name: string;
  options: string[];
  orgs: string[];
}
