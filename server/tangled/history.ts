import type { HistoryData, Person } from "../model";
import { Waiting, type Partly } from "../source";
import type { Ask } from "./source";
import { reference, type Ticket } from "./ticket";

interface Event {
  state?: string;
  actor: string;
  createdAt: string;
}
export function completions(ask: Ask) {
  const cache = new Map<string, Event>();
  return async function collect(user: Person, tickets: Iterable<Ticket>, kind: "pr" | "issue", pathOf: (ticket: Ticket) => Promise<string>, since: string, data: HistoryData, partly: Partly) {
    let limited = false;
    for (const ticket of tickets) {
      const key = [user.login, ticket.uri, ticket.cid].join(" ");
      try {
        let change = ticket.cid ? cache.get(key) : undefined;
        if (!change) {
          const { events, cursor } = await ask<{ events: Event[]; cursor?: string }>(
            ["util", "api", "org.tangled.temp.track.listTicketEvents", "-f", `ticket=${ticket.uri}`, "-f", "limit=1000"],
            user.login,
          );
          change = events.filter((e) => e.state).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
          if (cursor || !change || change.state !== ticket.state) {
            limited = true;
            continue;
          }
          if (cache.size >= 1000) cache.clear();
          if (ticket.cid) cache.set(key, change);
        }
        const at = new Date(change.createdAt).toISOString();
        if (at < since) continue;
        const by = change.actor === user.login ? user : change.actor ? { host: user.host, login: change.actor } : null;
        const ref = reference(await pathOf(ticket), ticket, kind);
        const labels = ticket.value.tangledLabels?.map((l) => l.key) ?? [];
        if (kind === "pr") data.merged.push({ ...ref, mergedAt: at, mergedBy: by, labels, linked: [], closing: [] });
        else data.closed.push({ ...ref, closedAt: at, closedBy: by, notPlanned: false, labels });
      } catch (error) {
        if (error instanceof Waiting) throw error;
        limited = true;
      }
    }
    if (limited) partly("Some Tangled completion dates couldn't be verified. Those items are missing from History.");
  };
}
