// What an issue or change (a pull request, a merge request) is called where it's saved: in state.json, in Paseo's session
// labels and between server and app. Only these functions build keys or take them apart. Compare keys and repositories with
// shared/names.ts, as they ignore case.
//
// A repository is "host/path", like "gitlab.com/group/sub/app", and just the path on github.com, "owner/name", as keys were
// saved before there were other hosts. A github.com path always has two parts and any other host's at least two after it,
// so three parts or more start with a host. A key is the repository and the number behind its sigil: "owner/name#12",
// "gitlab.com/group/app!12", as GitLab counts issues (#) and merge requests (!) apart.

export const GITHUB_HOST = "github.com";

export type Sigil = "#" | "!";

export interface RepoPlace {
  host: string;
  path: string;
}

// The repository as it's saved.
export function repoOf({ host, path }: RepoPlace): string {
  return host.toLowerCase() === GITHUB_HOST ? path : `${host.toLowerCase()}/${path}`;
}

export function repoPlace(repo: string): RepoPlace {
  const parts = repo.split("/");
  return parts.length > 2 ? { host: parts[0], path: parts.slice(1).join("/") } : { host: GITHUB_HOST, path: repo };
}

export const onGitHub = (repo: string): boolean => repoPlace(repo).host === GITHUB_HOST;

// The provider a repository's host runs, for what's said without its source: its words in prompts and Paseo's name for it.
// Only GitHub's are known so far.
export type ProviderId = "github";

export function providerOf(repo: string): ProviderId {
  if (onGitHub(repo)) return "github";
  throw new Error(`Attention Span doesn't work with ${repoPlace(repo).host} yet.`);
}

export function itemKey(repo: string, number: number, sigil: Sigil = "#"): string {
  return `${repo}${sigil}${number}`;
}

// A key's parts; null when it isn't one, like a label someone else wrote.
export function parseKey(key: string): { repo: string; sigil: Sigil; number: number } | null {
  const match = /^([^/\s#!]+(?:\/[^/\s#!]+)+)([#!])(\d+)$/.exec(key);
  return match ? { repo: match[1], sigil: match[2] as Sigil, number: Number(match[3]) } : null;
}

// The host an item is on; github.com for a key that isn't one.
export function hostOfKey(key: string): string {
  const parsed = parseKey(key);
  return parsed ? repoPlace(parsed.repo).host.toLowerCase() : GITHUB_HOST;
}

// The repository of a Paseo project with a remote, from its project key "remote:host/path", where the host may have a port.
export function repoOfProject(projectKey: string | null | undefined): string | null {
  const match = /^remote:([^/:]+)(?::\d+)?\/(.+)$/i.exec(projectKey ?? "");
  return match ? repoOf({ host: match[1], path: match[2] }) : null;
}

// The same for a project on github.com, the only host covered so far.
export function githubRepoOf(projectKey: string | null | undefined): string | null {
  const repo = repoOfProject(projectKey);
  return repo && onGitHub(repo) ? repo : null;
}

// The repository of a git remote, https or ssh, in either spelling; a port isn't part of the host's name.
export function repoOfRemote(url: string | null | undefined): string | null {
  const remote = (url ?? "").trim();
  const match = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(remote) ?? /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(remote);
  if (!match || !/^[^/\s]+(?:\/[^/\s]+)+$/.test(match[2])) return null;
  return repoOf({ host: match[1], path: match[2] });
}

// The key of the pull request at a GitHub URL.
export function changeKeyOfUrl(url: string): string | null {
  const match = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(url);
  return match ? itemKey(match[1], Number(match[2])) : null;
}
