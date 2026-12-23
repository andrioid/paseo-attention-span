import { type NextUpMode, nextUpMode, savedCodeRepos } from "./config";
import { chosenAt } from "./hosts";
import { isProject, repoOf, repoPlace } from "./identity";
import { sameName } from "./names";
import type { Chosen, ConfigStatus, HostStatus } from "./setup";
import { SYSTEMS } from "./systems";

// Settings' Sources: each place my work comes from once, with what it shows, whether Next up suggests from it and where its
// code lives, whichever lists of config.json say so [SET-02]. Decided here, drawn by client/source-settings.tsx.

export interface Source {
  host: string;
  // As config.json lists it, its path on the host: an org, group or workspace, a repository or project, or a Jira project.
  name: string;
  // With its host, as its items and codeRepos name it.
  repo: string;
  kind: "org" | "repo";
  // Listed in what shows; or shown through the org it's in.
  shows: boolean;
  via: string | null;
  // Listed where Next up suggests from; or suggested through the org it's in.
  nextUp: boolean;
  nextUpVia: string | null;
  // The repositories its issues' code lives in, saved [SES-07].
  code: string[];
}

// What a host's Sources are made of, as config.json and the server's answers have them.
export type SourcesConfig = Pick<ConfigStatus, "orgs" | "repos" | "gitlab" | "bitbucket" | "tangled" | "jira" | "codeRepos">;

// The org a source is in, of those listed.
const inside = (name: string, orgs: string[]) => orgs.find((org) => name.toLowerCase().startsWith(`${org.toLowerCase()}/`)) ?? null;

// A host's sources: its orgs, then its repositories, each once, with what's listed of it anywhere.
export function sourcesAt(of: Pick<HostStatus, "host" | "provider" | "covers">, config: SourcesConfig): Source[] {
  const chosen = chosenAt(of, config) as Chosen;
  const { orgs, repos, nextUp } = chosen;
  const coded = Object.keys(config.codeRepos ?? {}).flatMap((repo) => (sameName(repoPlace(repo).host, of.host) ? [repoPlace(repo).path] : []));
  const named = (kind: Source["kind"], names: string[]) => names.map((name) => ({ kind, name }));
  const all = [...named("org", [...orgs, ...nextUp.orgs]), ...named("repo", [...repos, ...nextUp.repos, ...coded])];
  const seen = new Set<string>();
  return all
    .filter(({ kind, name }) => !seen.has(`${kind}:${name.toLowerCase()}`) && seen.add(`${kind}:${name.toLowerCase()}`))
    .map(({ kind, name }) => {
      const repo = repoOf({ host: of.host, path: name });
      return {
        host: of.host,
        name,
        repo,
        kind,
        shows: (kind === "org" ? orgs : repos).some((one) => sameName(one, name)),
        via: kind === "repo" ? inside(name, orgs) : null,
        nextUp: (kind === "org" ? nextUp.orgs : nextUp.repos).some((one) => sameName(one, name)),
        nextUpVia: kind === "repo" ? inside(name, nextUp.orgs) : null,
        code: kind === "repo" ? savedCodeRepos({ codeRepos: config.codeRepos ?? {} }, repo) : [],
      };
    });
}

// Where Next up suggests unclaimed issues from on a host [NXT-16].
export const modeAt = (of: Pick<HostStatus, "provider" | "covers">, config: SourcesConfig): NextUpMode => nextUpMode({ nextUp: (chosenAt(of, config) as Chosen).nextUp });

// Whether Next up suggests from a source, as its host is set: where my work shows, the sources listed, or nowhere.
export function suggests(source: Source, mode: NextUpMode, assignedOnly: boolean): boolean {
  if (mode === "off") return false;
  if (mode === "coverage" && !assignedOnly) return source.shows || !!source.via;
  return source.nextUp || !!source.nextUpVia;
}

// A source's line under its name, in a few words: what shows, Next up, where its code is [SET-02].
export function sourceSummary(source: Source, of: Pick<HostStatus, "provider">, mode: NextUpMode): string {
  const system = SYSTEMS[of.provider];
  const assignedOnly = system.shows === "assigned";
  const parts = [
    assignedOnly ? null : source.shows ? "Involving me" : source.via ? `Via ${source.via}` : null,
    system.issues && suggests(source, mode, assignedOnly) ? "Next up" : null,
    codeLine(source),
  ];
  return parts.filter(Boolean).join(" · ") || "Nothing shows from it";
}

function codeLine({ kind, repo, code }: Source): string | null {
  if (kind === "org") return null;
  if (code.length === 1) return `Code in ${repoPlace(code[0]).path}`;
  if (code.length > 1) return `${code.length} code repos`;
  return isProject(repo) ? "Choose code at first session" : null;
}
