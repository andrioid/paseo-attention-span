import { type AttentionView, type Hosts, loginAt, type Viewer, waitingKey, type WaitingGroup, type WaitingOn } from "./attention";
import { repoLabel } from "./format";
import { GITHUB_HOST } from "./identity";
import { sameName } from "./names";

// How an item's place is told from others, once there are several providers to take it for [ATT-05].
export interface Places {
  hosts: Hosts;
  // Several providers are on, so each item says which is its own.
  several: boolean;
}

export function placesOf(view: Pick<AttentionView, "hosts"> | undefined): Places {
  const hosts = view?.hosts ?? {};
  return { hosts, several: new Set(Object.values(hosts).map(({ provider }) => provider)).size > 1 };
}

// An item's repository as a card has it: "app" for my own, "acme/app" for anyone else's.
export function placeText(repo: string, viewer: Viewer | null): { owner: string; name: string } {
  const label = repoLabel(repo, viewer && loginAt(viewer, repo));
  const cut = label.lastIndexOf("/") + 1;
  return { owner: label.slice(0, cut), name: label.slice(cut) };
}

// Who a group of Waiting is, told from someone with the same login on another host [WAI-01].
export function waitingName(who: WaitingOn, groups: WaitingGroup[]): string {
  const twin = groups.some((group) => group.who && group.who.team === who.team && sameName(group.who.login, who.login) && waitingKey(group.who) !== waitingKey(who));
  return twin ? `${who.login} · ${who.host ?? GITHUB_HOST}` : who.login;
}
