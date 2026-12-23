import { type AttentionView, type Hosts, loginAt, type Viewer, type WaitingGroup, type WaitingOn } from "./attention";
import { repoLabel } from "./format";
import { GITHUB_HOST, isProject, repoPlace } from "./identity";
import { sameName, shownName } from "./names";

// How an item's place is told from others: by its source's name, never the tool it lives in, unless two sources share a
// name [ATT-05, ATT-20].
export interface Places {
  hosts: Hosts;
  // A Jira project's name, by its repository: "PiperNet" for NET.
  names: Record<string, string>;
  // Paths, lowercased, that are a repository on more than one host shown, so each says its host.
  twins: ReadonlySet<string>;
}

type Shown = Pick<AttentionView, "hosts"> & Partial<Pick<AttentionView, "projects" | "doing" | "waiting" | "assigned" | "unclaimed" | "history">>;

export function placesOf(view: Shown | undefined): Places {
  const hosts = view?.hosts ?? {};
  const names = Object.fromEntries((view?.projects ?? []).flatMap(({ id, title }) => (isProject(id) && title !== repoPlace(id).path ? [[id.toLowerCase(), title]] : [])));
  const repos = [
    ...[...(view?.doing ?? []), ...(view?.waiting ?? [])].flatMap(({ items }) => items.map(({ repo }) => repo)),
    ...[...(view?.assigned ?? []), ...(view?.unclaimed ?? []), ...(view?.history ?? [])].map(({ repo }) => repo),
  ];
  const hostsOf = new Map<string, Set<string>>();
  for (const repo of repos) {
    const { host, path } = repoPlace(repo);
    hostsOf.set(path.toLowerCase(), (hostsOf.get(path.toLowerCase()) ?? new Set()).add(host.toLowerCase()));
  }
  return { hosts, names, twins: new Set([...hostsOf].flatMap(([path, on]) => (on.size > 1 ? [path] : []))) };
}

// A source's name as a card says it: a Jira project's own name; null where its number names it already.
export const sourceName = (repo: string, { names }: Pick<Places, "names">): string | null => (isProject(repo) ? (names[repo.toLowerCase()] ?? null) : null);

// Where a card says an item is, after its number: a Jira issue's project by its name, which its number names already
// without one; else its repository, with the host where another host shown has one of the same path [ATT-20].
export function placeOf({ repo, kind }: { repo: string; kind: "issue" | "pr" }, places: Places): { name: string | null } | { repo: string; host: string | null } {
  if (kind === "issue" && isProject(repo)) return { name: sourceName(repo, places) };
  const { host, path } = repoPlace(repo);
  return { repo, host: places.twins.has(path.toLowerCase()) ? host : null };
}

// An item's repository as a card has it: "app" for my own, "acme/app" for anyone else's.
export function placeText(repo: string, viewer: Viewer | null): { owner: string; name: string } {
  const label = repoLabel(repo, viewer && loginAt(viewer, repo));
  const cut = label.lastIndexOf("/") + 1;
  return { owner: label.slice(0, cut), name: label.slice(cut) };
}

// Who a group of Waiting is, told from someone called the same on another host [WAI-01].
export function waitingName(who: WaitingOn, groups: WaitingGroup[]): string {
  const twin = groups.some((group) => group.who && group.who.team === who.team && sameName(shownName(group.who), shownName(who)) && (group.who.host ?? GITHUB_HOST) !== (who.host ?? GITHUB_HOST));
  return twin ? `${shownName(who)} · ${who.host ?? GITHUB_HOST}` : shownName(who);
}
