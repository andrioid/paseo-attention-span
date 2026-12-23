import type { Conversation, ItemRef, Message } from "../model";
import type { Partly } from "../source";
import type { Ask } from "./source";
import type { Ticket } from "./ticket";

export interface Body {
  text?: string;
  mentions?: { did?: string; handle?: string }[];
}
export interface Detail {
  uri: string;
  state: string;
  author: { did: string; handle: string };
  value: Ticket["value"];
  comments?: { uri: string; editor?: string; createdAt: string; body?: Body }[];
}

export function discussion(ref: ItemRef, kind: Conversation["kind"], ticket: Ticket, comments: Detail["comments"], user: string): Conversation {
  function message(id: string, did: string | undefined, at: string, body?: Body): Message {
    const text = body?.text ?? "";
    const tags = body?.mentions?.flatMap((m) => (m.did ? [{ host: "tangled.org", login: m.did, name: m.handle }] : []));
    const me = tags?.find((t) => t.login === user);
    return {
      id,
      author: did ? { host: "tangled.org", login: did } : null,
      createdAt: new Date(at).toISOString(),
      body: text,
      tags,
      asks: text.includes("?"),
      url: id === ticket.uri ? ref.url : `${ref.url}#comment-${id.split("/").at(-1)}`,
      mention: me ? { text, at: Math.max(0, text.indexOf("@" + me.name)) } : null,
    };
  }
  return {
    ...ref,
    kind,
    opening: message(ticket.uri, ticket.author, ticket.value.createdAt, ticket.value.body),
    comments: (comments ?? []).map((c) => message(c.uri, c.editor, c.createdAt, c.body)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    threads: [],
    reviews: [],
  };
}

// Search can also match plain text. Only a structured mention of the viewer counts.
export async function mentioned(ask: Ask, user: string, handle: string, since: string, partly: Partly, repo?: string) {
  const found = new Set<string>();
  for (const collection of ["org.tangled.feed.comment", "org.tangled.track.ticket"]) {
    const { hits, cursor } = await ask<{ cursor?: string; hits: { uri: string; value: { body?: Body; subject?: { uri: string } } }[] }>(
      [
        "util",
        "api",
        "org.tangled.search.query",
        "-f",
        `nsid=${collection}`,
        "-f",
        `q=@${handle}`,
        "-f",
        `since=${since}`,
        "-f",
        "sort=created-desc",
        "-f",
        "limit=100",
        ...(repo ? ["-f", `repo=${repo}`] : []),
      ],
      user,
    );
    if (cursor) partly("Tangled mentions were checked in only the newest 100 matches per search.");
    for (const hit of hits) {
      const uri = hit.value.subject?.uri ?? hit.uri;
      if (hit.value.body?.mentions?.some((m) => m.did === user) && uri.includes("/org.tangled.track.ticket/")) found.add(uri);
    }
  }
  return found;
}
