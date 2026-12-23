import { itemKey } from "../../shared/identity";
import type { Subject } from "../source";
import type { Body } from "./discussion";

export const host = "tangled.org";
export interface Ticket {
  cid: string;
  commentCount?: number;
  uri: string;
  author: string;
  state: string;
  value: { body?: Body; title: { text: string }; createdAt: string; assignees?: string[]; targetBranch?: string; tangledLabels?: { key: string }[] };
}
export const validPath = (path: string) => /^(?:[\w-]+\.)+[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(path);

export function reference(path: string, ticket: Ticket, kind: Subject["kind"]) {
  const repo = `${host}/${path}`;
  const number = Number(ticket.uri.split("/").at(-1));
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Tangled returned a ticket without a number.");
  return { repo, number, key: itemKey(repo, number), title: ticket.value.title.text, url: `https://${repo}/${kind === "pr" ? "pulls" : "issues"}/${number}` };
}
