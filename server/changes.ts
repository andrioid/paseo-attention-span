import { isFinishedChange, isHandover, type OthersChange } from "../shared/changes";
import { baseItem, type Item, type SectionId } from "../shared/attention";
import { type EndedChange, type EndedIssue, type Hands, type ItemRef, type LiveData, type Person, type Reopening, samePerson } from "./model";
import { keySet } from "../shared/names";

// Changed by others: what someone else did to my work, kept between refreshes so a note stays until Got it or an archive
// acknowledges it, and so History can list work that left my hands [HIS-06, HIS-07, ATT-22]. Pure, so every rule is
// testable; source-feeds.ts has what it needs looked up.

// A PR of mine closed and waiting to be seen reopened [HIS-07].
export interface TrackedPr {
  key: string;
  number: number;
  title: string;
  url: string;
  repo: string;
  closedAt: string;
}

export interface ChangeLedger {
  events: OthersChange[];
  // Events I've tapped Got it on, or an archive acknowledged.
  gotIt: string[];
  // Issue id -> key, from the last assigned search that worked. Null until the first, so nothing counts as gone then:
  // only issues seen assigned to me can be noticed leaving.
  assigned: Record<string, string> | null;
  // PR id -> its assignees when last looked up, so each change of hands costs one lookup [GH-01].
  handed: Record<string, string>;
  // PR id -> what Attention Span saw closed, so a reopen by someone else is noticed [HIS-07].
  tracked: Record<string, TrackedPr>;
}

export const EMPTY_LEDGER: ChangeLedger = { events: [], gotIt: [], assigned: null, handed: {}, tracked: {} };

type Data = Pick<LiveData, "viewer" | "mine" | "assigned" | "ended" | "endedIssues">;
// What lookups by the provider's id answered: null when it's gone or hidden, missing when the lookup failed.
export type Lookups = Map<string, Hands | null>;
export type ReopenLookups = Map<string, Reopening | null>;

// Assigned to someone, and not to me: out of my hands [PRS-08]. A PR of mine with nobody assigned is still mine.
const handedOver = ({ assignees }: { assignees: Person[] }, me: Person) => assignees.length > 0 && !assignees.some((who) => samePerson(who, me));
const signature = ({ assignees }: { assignees: Person[] }) =>
  assignees
    .map(({ login }) => login.toLowerCase())
    .sort()
    .join(",");

// My PRs, open or closed lately, that someone else has: each looked up once per change of hands.
function handedPrs(data: Data): { id: string; signature: string }[] {
  const prs = [...data.mine, ...data.ended].filter((pr) => handedOver(pr, data.viewer));
  return [...new Map(prs.map((pr) => [pr.id, { id: pr.id, signature: signature(pr) }])).values()];
}

const assignedNow = (data: Data): Record<string, string> => Object.fromEntries(data.assigned.flatMap((issue) => (issue.id ? [[issue.id, issue.key]] : [])));

// What to look up: PRs whose hands changed since last looked, and issues no longer in my assigned search. An issue can leave
// the search for many reasons (search lag, a coverage change, its 50 results), so each is checked before anything is said.
export function changeCandidates(ledger: ChangeLedger, data: Data): string[] {
  const prs = handedPrs(data)
    .filter((pr) => ledger.handed[pr.id] !== pr.signature)
    .map((pr) => pr.id);
  const now = assignedNow(data);
  const gone = ledger.assigned ? Object.keys(ledger.assigned).filter((id) => !(id in now)) : [];
  return [...new Set([...prs, ...gone])];
}

// Tracked PRs worth asking about: ones Attention Span saw closed that the closed search no longer shows, as a reopen takes
// them out of it [HIS-07, GH-01]. One still listed is still closed, so it costs nothing; past the search's 50 results it's
// asked about too.
export function reopenCandidates(ledger: ChangeLedger, data?: Pick<LiveData, "ended">): string[] {
  const listed = new Set(data?.ended.map((pr) => pr.id));
  return Object.keys(ledger.tracked).filter((id) => !listed.has(id));
}

// Who took it out of my hands, from its assign and unassign events [HIS-07]. Null when it's still mine, it was my own
// doing, or the events don't show it. An issue closed by now stays silent: its close has its own note and this one would
// say the same thing twice.
// The new owner is the latest of the current assignees to be assigned. It left my hands with whichever came last of my
// removal and the new owner's assignment, and whoever did that is named: "phil took over" when that's the new owner, else
// "dave handed it to carol". So a PR I unassigned myself from is still mine until someone else takes it.
function handover(subject: Hands, me: Person): OthersChange | null {
  const { assignees, kind: what } = subject;
  if (assignees.some((who) => samePerson(who, me))) return null;
  if (what === "issue" && subject.state !== "open") return null;
  const events = subject.events.toSorted((a, b) => a.at.localeCompare(b.at));
  const removal = events.findLast((event) => event.kind === "unassigned" && samePerson(event.who, me));
  const given = events.findLast((event) => event.kind === "assigned" && assignees.some((who) => samePerson(who, event.who)));
  const to = given?.who ?? assignees[0];
  // A PR of mine with nobody on it is mine; an issue needs proof I was taken off it.
  if (what === "pr" ? !to : !removal) return null;
  const last = removal && given && to ? (given.at > removal.at ? given : removal) : (removal ?? given);
  if (!last || samePerson(last.by, me)) return null;
  const kind = !to ? "unassigned" : samePerson(last.by, to) ? "took_over" : "handed";
  return change(subject, what, kind, last.at, last.by, to);
}

// A PR of mine someone else merged or closed unmerged [HIS-07]. Whether it left my hands before it ended is up to nextLedger,
// which knows when that happened. Nobody's known to have when the provider doesn't say who did.
function ended(pr: EndedChange, me: Person): OthersChange | null {
  if (pr.by === undefined || samePerson(pr.by, me)) return null;
  if (!pr.merged) return change(pr, "pr", "closed", pr.closedAt, pr.by);
  return pr.mergedAt ? change(pr, "pr", "merged", pr.mergedAt, pr.by) : null;
}

// My PRs that ended lately, from the closed search, as finished work whose sessions Wrap up puts away [ATT-22]: those I
// closed without merging, or that closed without the provider saying by whom, which no note and no week lists, and merged ones, which stand in for History's entry until its
// next fetch has them [FRESH-03]. A merge by someone else says who.
export function ownClosed({ ended, viewer: me }: Pick<LiveData, "ended" | "viewer">): Item[] {
  return ended
    .filter((pr) => pr.merged || pr.by === undefined || samePerson(pr.by, me))
    .map((pr) => {
      const item = baseItem({ key: pr.key, section: "done", kind: "pr", repo: pr.repo, number: pr.number, title: pr.title, url: pr.url }, pr.closedAt);
      // Its branch, so a session left on it finds its row in Wrap up [ATT-22].
      const target = { ...item.target, ...(pr.head ? { headRefName: pr.head } : {}) };
      if (!pr.merged) return { ...item, target, closedAt: pr.closedAt, closedUnmerged: true as const };
      return { ...item, target, closedAt: pr.mergedAt ?? pr.closedAt, ...(pr.by && !samePerson(pr.by, me) ? { mergedBy: pr.by.login } : {}) };
    });
}

// An issue assigned to me someone else closed, as completed or not planned [HIS-07]. My own closes are mine.
function closedByOther(issue: EndedIssue, me: Person): OthersChange | null {
  if (issue.by === undefined || samePerson(issue.by, me)) return null;
  return { ...change(issue, "issue", "issue_closed", issue.closedAt, issue.by), ...(issue.reason ? { reason: issue.reason } : {}) };
}

// A PR Attention Span saw closed, now open again by someone else [HIS-07]. Only PRs already tracked count, so a first run
// doesn't announce every old reopen, and issues don't come here: they surface in Next up.
function reopened(tracked: TrackedPr, { id, title, state, reopened: event }: Reopening, me: Person): OthersChange | null {
  if (state !== "open" || !event?.by || samePerson(event.by, me)) return null;
  const { key, repo, number, url } = tracked;
  return change({ id, key, repo, number, title: title || tracked.title, url }, "pr", "reopened", event.at, event.by);
}

function change(subject: ItemRef & { id: string }, kind: "pr" | "issue", what: OthersChange["kind"], at: string, by: Person | null, to?: Person): OthersChange {
  return {
    id: `${what}:${subject.id}:${at}`,
    kind: what,
    subjectId: subject.id,
    subject: kind,
    key: subject.key,
    repo: subject.repo,
    number: subject.number,
    title: subject.title,
    url: subject.url,
    ...(by ? { actor: by.login } : {}),
    ...(to ? { to: to.login } : {}),
    at,
  };
}

// The ledger after a refresh. New events count only within `windowDays` (mentionDays), so a first run catches up that far
// and no further; kept for `keepDays`, long enough for History. Work back in my hands drops its handover unless it was
// cleared, which stays in its week. What couldn't be looked up is left to retry next time.
export function nextLedger(
  ledger: ChangeLedger,
  data: Data,
  lookups: Lookups,
  now: Date,
  windowDays: number,
  keepDays: number,
  reopens: ReopenLookups = new Map(),
): ChangeLedger {
  const me = data.viewer;
  const since = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const found: OthersChange[] = [];
  const endedAt = new Map(data.ended.map((pr) => [pr.id, pr.mergedAt ?? pr.closedAt]));
  // Assigning a PR once it's merged or closed hands nothing over.
  const handovers = [...lookups.values()]
    .map((subject) => (subject ? handover(subject, me) : null))
    .filter((event): event is OthersChange => !!event && !(endedAt.has(event.subjectId) && event.at > endedAt.get(event.subjectId)!));
  found.push(...handovers);
  // A handover whose work came back to me no longer makes a later merge someone else's [HIS-06].
  const handedAt = (id: string) => [...ledger.events, ...handovers].filter((event) => isHandover(event) && !event.returned && event.subjectId === id).map((event) => event.at);
  for (const pr of data.ended) {
    // A PR someone else has whose hands aren't looked up yet waits a refresh, so a handover isn't reported as a merge.
    if (handedOver(pr, me) && !lookups.has(pr.id) && ledger.handed[pr.id] !== signature(pr)) continue;
    const event = ended(pr, me);
    // One that left my hands before it ended was a handover, not my work merged or closed.
    if (event && !handedAt(pr.id).some((at) => at <= event.at)) found.push(event);
  }
  for (const issue of data.endedIssues) {
    const event = closedByOther(issue, me);
    if (event) found.push(event);
  }

  // Track what Attention Span sees closed, so a later reopen by someone else is a change [HIS-07]. A merged PR can't reopen.
  const tracked: Record<string, TrackedPr> = { ...ledger.tracked };
  for (const pr of data.ended) {
    if (pr.merged) continue;
    tracked[pr.id] = { key: pr.key, number: pr.number, title: pr.title, url: pr.url, repo: pr.repo, closedAt: pr.closedAt };
  }
  // A reopen takes the old close out of History's week and adds a note. A lookup that failed keeps the PR tracked.
  const reopenedIds = new Set<string>();
  for (const [id, subject] of reopens) {
    const before = tracked[id];
    if (!subject) {
      delete tracked[id];
      continue;
    }
    // Merged: it can't reopen any more. Still closed: keep watching it.
    if (subject.state === "merged") {
      delete tracked[id];
      continue;
    }
    if (subject.state !== "open") continue;
    // Open again: the old close leaves its week whoever reopened it; only someone else's reopen is a note.
    delete tracked[id];
    reopenedIds.add(id);
    const event = before ? reopened(before, subject, me) : null;
    if (event) found.push(event);
  }

  // Mine again: my PRs with nobody else on them, and issues assigned to me.
  const mineNow = new Set([...data.mine.filter((pr) => !handedOver(pr, me)).map((pr) => pr.id), ...Object.keys(assignedNow(data))]);
  const known = new Set(ledger.events.map((event) => event.id));
  const fresh = found.filter((event) => !known.has(event.id) && event.at >= since(windowDays));
  const cleared = new Set(ledger.gotIt);
  const events = [...ledger.events, ...fresh]
    // A reopen leaves the closed PR's week; its note takes its place.
    .filter((event) => !(event.kind === "closed" && reopenedIds.has(event.subjectId)))
    .flatMap((event) => {
      if (!isHandover(event) || !mineNow.has(event.subjectId)) return [event];
      // Back in my hands: an uncleared handover goes; a cleared one stays in its week, marked so my later work is mine.
      return cleared.has(event.id) ? [{ ...event, returned: true as const }] : [];
    })
    .filter((event) => event.at >= since(keepDays))
    .sort((a, b) => b.at.localeCompare(a.at));
  const ids = new Set(events.map((event) => event.id));
  // Nothing older than the window is worth tracking, whether or not its lookup worked [GH-01].
  for (const [id, pr] of Object.entries(tracked)) if (pr.closedAt < since(keepDays)) delete tracked[id];

  // Issues that left my search and couldn't be looked up stay, so they're checked again.
  const assigned = assignedNow(data);
  if (ledger.assigned) for (const [id, key] of Object.entries(ledger.assigned)) if (!(id in assigned) && !lookups.has(id)) assigned[id] = key;
  // A PR's hands are settled once looked up; one that failed keeps its old signature, so it's asked again.
  const handed: Record<string, string> = {};
  for (const pr of handedPrs(data)) {
    const before = ledger.handed[pr.id];
    if (before !== undefined || lookups.has(pr.id)) handed[pr.id] = lookups.has(pr.id) ? pr.signature : before;
  }
  return { events, gotIt: ledger.gotIt.filter((id) => ids.has(id)), assigned, handed, tracked };
}

// An archive acknowledges exactly the events on its work at that moment, keyed by "owner/name#number" [ATT-22].
// `upTo` keeps what others did after then unread: a session archived in Paseo acknowledges only what came before it.
export function acknowledge(ledger: ChangeLedger, keys: string[], upTo?: string): ChangeLedger {
  const wanted = keySet(keys);
  const before = (at: string) => !upTo || Date.parse(at) <= Date.parse(upTo);
  const ids = ledger.events.filter((event) => wanted.has(event.key.toLowerCase()) && before(event.at)).map((event) => event.id);
  return { ...ledger, gotIt: [...new Set([...ledger.gotIt, ...ids])] };
}

// What a refresh found, with the Got its, and archives, tapped while it ran, as those changed the ledger after the refresh
// read it [HIS-07, ATT-22].
export function withGotIt(next: ChangeLedger, gotIt: string[]): ChangeLedger {
  const ids = new Set(next.events.map((event) => event.id));
  return { ...next, gotIt: gotIt.filter((id) => ids.has(id)) };
}

// The ledger as cards: History's unread notes, newest first, what was cleared into each week, and the finished work a live
// refresh saw before History's daily fetch did [HIS-07]. Unread notes expire after `windowDays`; cleared ones stay
// `historySince`, out of the week's copy [HIS-06, HIS-07].
export function changeItems(ledger: ChangeLedger, now: Date, windowDays: number, historySince: string): { notes: Item[]; history: Item[]; finished: Item[] } {
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const gotIt = new Set(ledger.gotIt);
  const base = (change: OthersChange, key: string, section: SectionId): Item => ({
    ...baseItem({ key, section, kind: change.subject, repo: change.repo, number: change.number, title: change.title, url: change.url }, change.at),
    closedAt: change.at,
    change,
  });
  const notes = ledger.events
    .filter((change) => !gotIt.has(change.id) && change.at >= since)
    .map((change): Item => ({ ...base(change, `change:${change.id}`, "changed"), actions: ["got_it"] }));
  const history = ledger.events
    // A merge or an issue close is the week's Finished, not a change repeated under it [HIS-07].
    .filter((change) => gotIt.has(change.id) && !isFinishedChange(change) && change.at >= historySince)
    .map((change) => base(change, `handed:${change.id}`, "handed_off"));
  // A merge or close someone else did is finished work at once, not only when History's daily fetch catches up [HIS-07].
  const finished = ledger.events
    .filter((change) => isFinishedChange(change) && change.at >= historySince)
    .map(
      (change): Item => ({
        ...base(change, change.key, "done"),
        // The week's cards say it in the finished wording, not the note's: "merged 2h ago by dave" [HIS-05, HIS-07].
        change: undefined,
        ...(change.kind === "merged" && change.actor ? { mergedBy: change.actor } : {}),
        ...(change.kind === "issue_closed" && change.actor ? { closedBy: change.actor } : {}),
        ...(change.reason === "not_planned" ? { notPlanned: true as const } : {}),
      }),
    );
  return { notes, history, finished };
}

// Keys of my PRs and issues still out of my hands: a merge by their new owner isn't my finished work [HIS-06]. A cleared
// handover whose work came back to me doesn't hide what I later finish.
export function handedKeys(ledger: ChangeLedger): Set<string> {
  return new Set(ledger.events.filter((event) => isHandover(event) && !event.returned).map((event) => event.key));
}
