import { type AttentionView, type Hosts, type Item, loginAt, type Viewer, waitingKey, type WaitingGroup, type WaitingOn } from "./attention";
import { repoLabel } from "./format";
import { GITHUB_HOST, parseKey, repoPlace } from "./identity";
import { sameName } from "./names";
import { providerAt } from "./words";

// How an item's place is told from others, once there are several providers or hosts to take it for [ATT-05, ATT-20].
export interface Places {
  hosts: Hosts;
  // Several providers are on, so each item says which is its own.
  several: boolean;
  // Repositories whose path is another's of the same provider too, in lower case: their host is named.
  twins: ReadonlySet<string>;
}

type Shown = Pick<AttentionView, "hosts" | "doing" | "waiting" | "history" | "assigned" | "unclaimed"> & Partial<Pick<AttentionView, "kept" | "closeAsks" | "ownClosed">>;

export function placesOf(view: Shown | undefined): Places {
  const hosts = view?.hosts ?? {};
  const several = new Set(Object.values(hosts).map(({ provider }) => provider)).size > 1;
  if (!view || Object.keys(hosts).length < 2) return { hosts, several, twins: new Set() };
  const items: Item[] = [...view.doing, ...view.waiting].flatMap((list) => list.items).concat(view.history, view.ownClosed ?? []);
  const rows = items.flatMap((item) => [...item.children, ...(item.related ?? [])]);
  const repos = [...items, ...view.assigned, ...view.unclaimed, ...(view.kept ?? []), ...(view.closeAsks ?? [])].map(({ repo }) => repo);
  const all = new Set([...repos, ...rows.flatMap(({ key }) => parseKey(key)?.repo ?? [])].map((repo) => repo.toLowerCase()));
  const alike = new Map<string, string[]>();
  for (const repo of all) {
    const key = `${providerAt(repo, hosts)}:${repoPlace(repo).path}`;
    alike.set(key, [...(alike.get(key) ?? []), repo]);
  }
  return { hosts, several, twins: new Set([...alike.values()].filter((same) => same.length > 1).flat()) };
}

// The host to name beside a repository; none where nothing else there could be meant.
export const hostNamed = ({ twins }: Pick<Places, "twins">, repo: string): string | null => (twins.has(repo.toLowerCase()) ? repoPlace(repo).host : null);

// An item's repository as a card has it: "app" for my own, "acme/app" for anyone else's, with its host where that's named.
export function placeText(places: Places, repo: string, viewer: Viewer | null): { owner: string; name: string; host: string | null } {
  const label = repoLabel(repo, viewer && loginAt(viewer, repo));
  const cut = label.lastIndexOf("/") + 1;
  return { owner: label.slice(0, cut), name: label.slice(cut), host: hostNamed(places, repo) };
}

// Who a group of Waiting is, told from someone with the same login on another host [WAI-01].
export function waitingName(who: WaitingOn, groups: WaitingGroup[]): string {
  const twin = groups.some((group) => group.who && group.who.team === who.team && sameName(group.who.login, who.login) && waitingKey(group.who) !== waitingKey(who));
  return twin ? `${who.login} · ${who.host ?? GITHUB_HOST}` : who.login;
}
