// What an issue or change (a pull request, a merge request) is called where it's saved: in state.json, in Paseo's session
// labels and between server and app. Only these functions build keys or take them apart. Compare keys and repositories with
// shared/names.ts, as they ignore case.
//
// A repository is "host/path", like "gitlab.com/group/sub/app", and just the path on github.com, "owner/name", as keys were
// saved before there were other hosts. A github.com path always has two parts and any other host's at least two after it,
// so three parts or more start with a host. A key is the repository and the number behind its sigil: "owner/name#12",
// "gitlab.com/group/app!12", as GitLab counts issues (#) and merge requests (!) apart.
//
// A source of issues only, like Jira, has projects for repositories and calls an issue by its project and number, "OPS-87".
// Its key is that after its host: "jira.example.com/OPS-87", in the repository "jira.example.com/OPS" with the sigil "-".
// Its two parts start with a host, as no owner on github.com has a dot.

export const GITHUB_HOST = "github.com";

export type Sigil = "#" | "!" | "-";

// A source's own ids, as the view has them: a note's, a Next up source's, a board's. GitHub's are bare, as they were saved
// and the app has sent them back since before there were others; another's start with its host, so they can't be GitHub's.
const prefix = (host: string) => (host === GITHUB_HOST ? "" : `${host}/`);
export const shownId = (host: string, id: string): string => `${prefix(host)}${id}`;
// The other way: those of `ids` that are this source's, as it knows them. GitHub's ledger doesn't know another's id.
export const ownIds = (host: string, ids: string[]): string[] => ids.filter((id) => id.startsWith(prefix(host))).map((id) => id.slice(prefix(host).length));

// Whether a path is in a group or any of its subgroups.
export const within = (path: string, group: string): boolean => path.toLowerCase().startsWith(`${group.toLowerCase()}/`);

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
  return parts.length > 2 || parts[0].includes(".") ? { host: parts[0], path: parts.slice(1).join("/") } : { host: GITHUB_HOST, path: repo };
}

// A repository by its path, "acme/api", and with its host, "acme/api · gitlab.com", where one of `among` on another host has
// the same path, so the two can be told apart [ATT-20].
export function repoText(repo: string, among: string[]): string {
  const { host, path } = repoPlace(repo);
  const twin = among.some((other) => {
    const place = repoPlace(other);
    return place.path.toLowerCase() === path.toLowerCase() && place.host.toLowerCase() !== host.toLowerCase();
  });
  return twin ? `${path} · ${host}` : path;
}

// The provider a repository's host runs, for what's said without its source: its words in prompts and Paseo's name for it.
// A host's name doesn't say, as GitLab runs on anyone's, so it's what the view says of the hosts listed; github.com needs none.
export const PROVIDERS = ["github", "gitlab", "jira", "bitbucket", "tangled"] as const;
export type ProviderId = (typeof PROVIDERS)[number];
export type OtherProvider = Exclude<ProviderId, "github">;

export function providerOf(repo: string, hosts: Record<string, { provider: ProviderId }> = {}): ProviderId {
  const host = repoPlace(repo).host.toLowerCase();
  if (host === GITHUB_HOST) return "github";
  if (Object.hasOwn(hosts, host)) return hosts[host].provider;
  throw new Error(`Attention Span doesn't work with ${host} yet.`);
}

const ISSUE_PATHS: Record<ProviderId, (path: string, number: number) => string> = {
  github: (path, number) => `${path}/issues/${number}`,
  gitlab: (path, number) => `${path}/-/issues/${number}`,
  jira: (path, number) => `browse/${path}-${number}`,
  tangled: (path, number) => `${path}/issues/${number}`,
  // Bitbucket has no issues of its own any more.
  bitbucket: (path, number) => `${path}/issues/${number}`,
};

// An issue's page, for one known only by its key; none where the provider isn't known.
export function issueUrl({ repo, number }: { repo: string; number: number }, provider: ProviderId | null): string | null {
  const { host, path } = repoPlace(repo);
  return provider && `https://${host}/${ISSUE_PATHS[provider](path, number)}`;
}

export function itemKey(repo: string, number: number, sigil: Sigil = "#"): string {
  return `${repo}${sigil}${number}`;
}

// A key's parts; null when it isn't one, like a label someone else wrote.
export function parseKey(key: string): { repo: string; sigil: Sigil; number: number } | null {
  const match = /^([^/\s#!]+(?:\/[^/\s#!]+)+)([#!])(\d+)$/.exec(key) ?? /^([^/\s#!]*\.[^/\s#!]*\/[a-z][a-z0-9_]*)(-)(\d+)$/i.exec(key);
  return match ? { repo: match[1], sigil: match[2] as Sigil, number: Number(match[3]) } : null;
}

// What its source calls an issue wherever it's named, "OPS-87"; null for one that's named by its number.
export function issueName(key: string): string | null {
  const parsed = parseKey(key);
  return parsed?.sigil === "-" ? `${repoPlace(parsed.repo).path}-${parsed.number}` : null;
}

// Whether it's a project of issues only, which no code is in.
export const isProject = (repo: string): boolean => issueName(itemKey(repo, 1, "-")) !== null;

// The issues a text names like that, in order: an uppercase letter, then letters, digits or underscores, a hyphen and a number.
// Not part of a longer name, like "CVE-2024-1234" or "_A-1".
export function issueNames(text: string): string[] {
  return [...new Set(text.match(/(?<![A-Za-z0-9]|[A-Z][A-Z0-9_]*[-_]|(?<![A-Za-z0-9])_)[A-Z][A-Z0-9_]*-\d+(?![A-Za-z0-9]|-\d)/g))];
}

// The host an item is on; github.com for a key that isn't one.
export function hostOfKey(key: string): string {
  const parsed = parseKey(key);
  return parsed ? repoPlace(parsed.repo).host.toLowerCase() : GITHUB_HOST;
}

// Where ssh over port 443 is answered, as a remote may name it, and the host that's of.
const SSH_HOSTS = new Map([
  ["ssh.github.com", GITHUB_HOST],
  ["altssh.gitlab.com", "gitlab.com"],
  ["altssh.bitbucket.org", "bitbucket.org"],
  ["ssh.bitbucket.org", "bitbucket.org"],
]);
const hostOfRemote = (host: string): string => SSH_HOSTS.get(host.toLowerCase()) ?? host;

// The repository of a Paseo project with a remote, from its project key "remote:host/path", where the host may have a port.
export function repoOfProject(projectKey: string | null | undefined): string | null {
  const match = /^remote:([^/:]+)(?::\d+)?\/(.+)$/i.exec(projectKey ?? "");
  return match ? repoOf({ host: hostOfRemote(match[1]), path: match[2] }) : null;
}

// The repository of a git remote, https or ssh, in either spelling; a port isn't part of the host's name.
export function repoOfRemote(url: string | null | undefined): string | null {
  const remote = (url ?? "").trim();
  const match = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(remote) ?? /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(remote);
  if (!match || !/^[^/\s]+(?:\/[^/\s]+)+$/.test(match[2])) return null;
  return repoOf({ host: hostOfRemote(match[1]), path: match[2] });
}

// The key of the change at a URL: a pull request's on GitHub, or a merge request's on any other host, whose path tells it
// from anything else.
export function changeKeyOfUrl(url: string): string | null {
  const match = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(url);
  if (match) return itemKey(match[1], Number(match[2]));
  const tangled = /^https?:\/\/tangled\.org\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)(?![^/?#])/i.exec(url);
  if (tangled) return itemKey(repoOf({ host: "tangled.org", path: tangled[1] }), Number(tangled[2]));
  const bitbucket = /^https?:\/\/bitbucket\.org\/([\w.-]+\/[\w.-]+)\/pull-requests\/(\d+)(?![^/?#])/i.exec(url);
  if (bitbucket) return itemKey(repoOf({ host: "bitbucket.org", path: bitbucket[1] }), Number(bitbucket[2]));
  const merge = /^https?:\/\/([^/:@\s]+)(?::\d+)?\/([\w.-]+(?:\/(?!-\/)[\w.-]+)+)\/-\/merge_requests\/(\d+)(?![^/?#])/i.exec(url);
  return merge && merge[1].toLowerCase() !== GITHUB_HOST ? itemKey(repoOf({ host: merge[1], path: merge[2] }), Number(merge[3]), "!") : null;
}
