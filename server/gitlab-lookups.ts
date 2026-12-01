import { parseKey, repoOf, repoPlace } from "../shared/identity";
import { named, sameName } from "../shared/names";
import {
  closedIssue,
  type ClosedWorkItem,
  type DoneIssue,
  type FinishedMergeRequest,
  hands,
  type Held,
  listed,
  mergedChange,
  type Nodes,
  person,
  type ProjectIssues,
  projectIssues,
  reviewedChange,
  stateOf,
  VERDICTS,
} from "./gitlab-adapter";
import { type Ask, contextOf, fatal, otherAccount } from "./gitlab-ask";
import { covering } from "./gitlab-unclaimed";
import { HANDS, ISSUES, STATE } from "./gitlab-queries";
import { log } from "./log";
import type { Hands, Person, ReferencedIssue, Reopening } from "./model";
import { historySince } from "./time-zone";
import { type IssueRef, refKey } from "./references";
import type { Partly, Source } from "./source";

// What GitLab is asked beside the live lists: who has what now, what reopened, History, and issues by number.

export const present = <T>(found: (T | null | undefined)[]): T[] => found.filter((one) => one !== null && one !== undefined);

// Who reopened one is asked of at most this many a refresh.
const REOPENERS = 10;

// A lookup that fails leaves all it was asked for to be asked again. Answered for another account, or with too many requests, it
// fails the refresh.
async function lookedUp<T, Node>(ask: Ask, ...[items, size, query, reserve]: Parameters<typeof ask.each<T, Node>>) {
  if (items.length === 0) return { found: new Map<T, Node | null>(), me: null, failed: [] };
  return ask.each<T, Node>(items, size, query, reserve).catch((error: Error) => {
    if (fatal(error)) throw error;
    log(`Looking things up on ${ask.host} failed`, [error.message]);
    return { found: new Map<T, Node | null>(), me: null, failed: items };
  });
}

// `missed` hears each that couldn't be read; what there were no requests left for waits its turn. Leaves one for whether the
// closed are open again, who reopened them and the issues Wrap up asks about.
export async function lookUpHands(ask: Ask, ids: string[], missed: (id: string) => void): Promise<Map<string, Hands | null>> {
  const { found, me, failed } = await lookedUp<string, Held>(ask, ids, HANDS.size, HANDS.query, 3);
  failed.forEach(missed);
  const all = [...found].map(([id, node]) => [id, node && me && hands(node, contextOf(ask.host, me)), node] as const);
  for (const [id, held, node] of all) if (node && !held) missed(id);
  // Null is gone, not what couldn't be read.
  return new Map(all.flatMap(([id, held, node]) => (held || !node ? [[id, held] as const] : [])));
}

// Whether each is open again, and for those who reopened it, which takes a request each.
export async function lookUpReopenings(ask: Ask, ids: string[], missed: (id: string) => void): Promise<Map<string, Reopening | null>> {
  const { found, me, failed } = await lookedUp<string, { id: string; iid: string; title: string; state: string; project: { id: string } | null }>(ask, ids, STATE.size, STATE.query, 2);
  failed.forEach(missed);
  const open = [...found.values()].filter((node) => node && stateOf(node.state) === "open").slice(0, Math.max(0, Math.min(REOPENERS, ask.spare() - 1)));
  const reopened = new Map<string, Reopening["reopened"]>();
  await Promise.all(
    open.map(async (node) => {
      const events =
        node?.project &&
        (await ask.rest<{ state: string; created_at: string; user: { username: string } | null }[]>(
          `projects/${node.project.id.split("/").at(-1)}/merge_requests/${node.iid}/resource_state_events?per_page=100`,
          () => missed(node.id),
        ));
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

// At most 100, as many as History asks about; a request has up to 3 projects' issues, 20 of each.
export async function lookUpIssues(ask: Ask, refs: IssueRef[], missed: (refs: string) => void, reserve = 0): Promise<Record<string, ReferencedIssue>> {
  const numbers = new Map<string, Set<number>>();
  for (const { repo, number } of refs.slice(0, 100)) {
    const { path } = repoPlace(repo);
    numbers.set(path, (numbers.get(path) ?? new Set()).add(number));
  }
  const parts = [...numbers].flatMap(([path, of]) => Array.from({ length: Math.ceil(of.size / 20) }, (_, part) => ({ path, numbers: [...of].slice(part * 20, (part + 1) * 20) })));
  const { found, me, failed } = await lookedUp<(typeof parts)[number], ProjectIssues>(ask, parts, ISSUES.size, ISSUES.query, reserve);
  if (failed.length) missed(named(failed.flatMap(({ path, numbers }) => numbers.map((number) => refKey({ repo: repoOf({ host: ask.host, path }), number })))));
  const issues = present([...found.values()]).flatMap((project) => projectIssues(project, contextOf(ask.host, me!)));
  return Object.fromEntries(issues.map((issue) => [issue.key, issue]));
}

const refOf = (key: string): IssueRef[] => {
  const parsed = parseKey(key);
  return parsed ? [{ repo: parsed.repo, number: parsed.number }] : [];
};
export const refsOf = (keys: string[]): IssueRef[] => [...new Set(keys)].flatMap(refOf);

export const stillOpen = (partly: Partly) => (names: string) => partly(`Couldn't tell whether it's still open: ${names}.`);

export const closers = (found: { workItems: Nodes<ClosedWorkItem> | null } | null | undefined) => listed(found?.workItems);

// `login` is who I was when last asked, as GitLab wants me by name where I approved or was assigned.
export function gitLabHistory(asks: Ask, login: () => string | null): Source["history"] {
  return async (config, now, timeZone, partly) => {
    const ask = asks.refresh();
    const since = historySince(now, config.historyWeeks, timeZone);
    const byName = (me: string) =>
      Promise.all([
        ask.list<Nodes<FinishedMergeRequest>>("approved", partly, { since, logins: [me] }),
        ask.list<Nodes<DoneIssue>, { closedIssues?: { workItems: Nodes<ClosedWorkItem> | null } | null }>("closed", partly, { since, logins: [me] }),
      ]);
    const known = login();
    const [mine, asked, first] = await Promise.all([
      ask.list<{ mrs: Nodes<FinishedMergeRequest> | null }>("merged", partly, { since }),
      ask.list<{ mrs: Nodes<FinishedMergeRequest> | null }>("reviewed", partly, { since }),
      known ? byName(known) : null,
    ]);
    const { me } = mine;
    const [approved, closed] = first && sameName(known, me.username) ? first : await byName(me.username);
    if ([asked, approved, closed].some((answer) => !sameName(answer.me.username, me.username))) throw otherAccount(ask.host);
    ask.account = me.username;
    if (!mine.list.mrs || !asked.list.mrs) throw new Error(`GitLab left out your merge requests.`);

    const at = contextOf(ask.host, me);
    const covered = covering(config);
    const merged = present(listed(mine.list.mrs).map((mr) => mergedChange(mr, at))).filter(covered);
    // An approval of my own isn't a review.
    const verdict = ({ reviewers }: FinishedMergeRequest) =>
      !reviewers || listed(reviewers).some(({ username, mergeRequestInteraction: is }) => sameName(username, me.username) && VERDICTS.includes(is?.reviewState ?? ""));
    const reviews = [...listed(asked.list.mrs).filter(verdict), ...listed(approved.list)].filter(({ author }) => !sameName(author?.username, me.username));
    const by = new Map<string, Person | null>(closers(closed.closedIssues).map((item) => [item.id.replace("/WorkItem/", "/Issue/"), person(item.closedBy, at)]));
    const done = present(listed(closed.list).map((issue) => closedIssue(issue, by, at))).filter(covered);
    const doneKeys = new Set(done.map(({ key }) => key));
    const refs = refsOf(merged.flatMap(({ linked, closing }) => [...linked, ...closing])).filter((ref) => !doneKeys.has(refKey(ref)));
    return {
      viewer: person(me, at)!,
      merged,
      reviewed: present([...new Map(reviews.map((mr) => [mr.id, mr])).values()].map((mr) => reviewedChange(mr, at))).filter(covered),
      closed: done,
      referenced: await lookUpIssues(ask, refs, stillOpen(partly)),
    };
  };
}
