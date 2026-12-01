import { type ClosedWorkItem, hands, type Held, listed, type Nodes, person, stateOf } from "./gitlab-adapter";
import { type Ask, contextOf } from "./gitlab-ask";
import { HANDS, STATE } from "./gitlab-queries";
import type { Hands, Reopening } from "./model";

// What GitLab is asked beside the live lists: who has what now, and what reopened.

export const present = <T>(found: (T | null | undefined)[]): T[] => found.filter((one) => one !== null && one !== undefined);

// Who reopened one is asked of at most this many a refresh.
const REOPENERS = 10;

// A lookup that fails leaves all it was asked for to be asked again.
async function lookedUp<T, Node>(ask: Ask, ...[items, size, query]: Parameters<typeof ask.each<T, Node>>) {
  const none = { found: new Map<T, Node | null>(), me: null };
  if (items.length === 0) return none;
  return ask.each<T, Node>(items, size, query).catch((error: Error) => (console.error(`Looking things up on ${ask.host} failed:`, error.message), none));
}

export async function lookUpHands(ask: Ask, ids: string[]): Promise<Map<string, Hands | null>> {
  const { found, me } = await lookedUp<string, Held>(ask, ids, HANDS.size, HANDS.query);
  const all = [...found].map(([id, node]) => [id, node && me && hands(node, contextOf(ask.host, me)), node] as const);
  // Null is gone, not what couldn't be read.
  return new Map(all.flatMap(([id, held, node]) => (held || !node ? [[id, held] as const] : [])));
}

// Whether each is open again, and for those who reopened it, which takes a request each.
export async function lookUpReopenings(ask: Ask, ids: string[]): Promise<Map<string, Reopening | null>> {
  const { found, me } = await lookedUp<string, { id: string; iid: string; title: string; state: string; project: { id: string } | null }>(ask, ids, STATE.size, STATE.query);
  const open = [...found.values()].filter((node) => node && stateOf(node.state) === "open").slice(0, REOPENERS);
  const reopened = new Map<string, Reopening["reopened"]>();
  await Promise.all(
    open.map(async (node) => {
      const events = node?.project && (await ask.rest<{ state: string; created_at: string; user: { username: string } | null }[]>(`projects/${node.project.id.split("/").at(-1)}/merge_requests/${node.iid}/resource_state_events?per_page=100`));
      if (!Array.isArray(events)) return;
      const event = events.findLast(({ state }) => state === "reopened");
      reopened.set(node!.id, event?.user ? { by: person({ username: event.user.username }, contextOf(ask.host, me!)), at: event.created_at } : null);
    }),
  );
  return new Map(
    [...found].flatMap(([id, node]): [string, Reopening | null][] => {
      if (!node) return [[id, null]];
      const state = stateOf(node.state);
      return state && (state !== "open" || reopened.has(id)) ? [[id, { id, title: node.title, state, reopened: reopened.get(id) ?? null }]] : [];
    }),
  );
}

export const closers = (found: { workItems: Nodes<ClosedWorkItem> | null } | null | undefined) => listed(found?.workItems);
