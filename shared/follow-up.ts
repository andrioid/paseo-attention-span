import { type AttentionView, type FollowUp, type Item, type WaitingOn, waitingKey } from "./attention";
import { ago, linkList } from "./format";

// Capture each PR before a common issue replaces it with one target [WAI-06].
export function requestsFor(item: Item, dismissed = false): FollowUp[] {
  if (item.prCards) return item.prCards.flatMap((card) => requestsFor(card, dismissed));
  if (!dismissed && (item.section === "reply" || item.section === "answered")) return [];
  if (!item.wait || item.wait.blocked) return [];
  const reason = item.wait.reason ?? "reply";
  const { title, url, repo, number } = reason.endsWith("review") ? item.target : item;
  return (item.waitingOn ?? []).filter((w) => !w.bot && !w.team).map((who) => ({ who, reason, since: who.since || item.wait!.since, title, url, repo, number }));
}

// Waiting can list a card under several people. Use provider identity and request
// URL, never display name, session count or the number of cards [WAI-06, WAI-07].
export function outstanding(view: AttentionView, who: WaitingOn) {
  const requests = new Map<string, FollowUp>();
  for (const request of view.dismissedRequests ?? []) if (waitingKey(request.who) === waitingKey(who)) requests.set(request.url, request);
  for (const group of [...view.doing, ...view.waiting])
    for (const item of group.items) {
      for (const request of requestsFor(item)) {
        if (waitingKey(request.who) === waitingKey(who)) requests.set(request.url, request);
      }
    }
  return [...requests.values()].sort((a, b) => a.since.localeCompare(b.since));
}

export function requestLabel(request: FollowUp) {
  return request.reason[0].toUpperCase() + request.reason.slice(1) + " · " + ago(request.since) + " · " + request.repo + " #" + request.number;
}

export function copyRequests(items: FollowUp[]) {
  return linkList(items.map((item) => ({ title: item.title, url: item.url, lead: requestLabel(item) })));
}
