import { type AgentSummary, type AttentionView, baseItem, type CloseAsk, type Hosts, isIdle, type Item, matchSessions, memberKeys, type RememberedGroups, type WrapItem } from "./attention";
import { type ArchiveOutcome, type UnsavedSession, unsavedOf } from "./archive";
import { ago } from "./format";
import { changeText } from "./changes";
import { keySet } from "./names";
import { wordsAt } from "./systems";

// Wrap up: finished or out-of-my-hands work whose unarchived Paseo sessions are all idle [ATT-22]. Pure, so the rules are
// testable. It's assembled on the client, which already polls Paseo's sessions for the screen and the sidebar's count; the
// server archives and acknowledges.

export type SessionCleanliness = "clean" | "dirty" | "unknown";

// What archiving a session would lose, from Paseo's reading of its worktree; the server asks git again before archiving.
// Previews count the files [ATT-22].
export function sessionUnsaved(agent: AgentSummary): UnsavedSession | null {
  const workspace = agent.workspace;
  return unsavedOf({ agentId: agent.id, title: agent.title }, workspace && { ...workspace, files: workspace.dirtyFiles, lines: workspace.dirtyLines });
}

// Dirty as soon as Paseo says something is unsaved, even when it couldn't tell the other half; unknown only when it knows
// of nothing unsaved but can't say it's clean.
export function sessionCleanliness(agent: AgentSummary): SessionCleanliness {
  const unsaved = sessionUnsaved(agent);
  if (!unsaved) return "clean";
  return unsaved.files || unsaved.uncommitted || unsaved.commits ? "dirty" : "unknown";
}

// A row with one session, clean: Archive session archives it at once, whatever happened on GitHub [ATT-22]. A row asking to
// close an issue answers that first [ATT-24].
export function cleanSingle(item: WrapItem): boolean {
  return !item.wrap.ask && item.wrap.sessions.length === 1 && sessionCleanliness(item.wrap.sessions[0]) === "clean";
}

// What a Wrap up row's sheet offers under its place and stack: its sessions, where it lives, then its own cleanup: Archive,
// or for an issue to close, another session, Close and Keep open [ATT-22, ATT-24]. A chat's footer leaves out the sessions,
// as a chat can't switch to them [SES-12].
export type WrapStep = { kind: "session"; agent: AgentSummary } | { kind: "github" } | { kind: "start"; any: boolean } | { kind: "close" } | { kind: "keep" } | { kind: "archive" };

export function wrapSheetPlan(item: WrapItem, agents: AgentSummary[], opensSessions = true): WrapStep[] {
  // An issue to close names every session on its work, working or not; archiving is only ever the row's own [ATT-24].
  const sessions = item.wrap.ask ? matchSessions(agents, item.wrap.keys) : item.wrap.sessions;
  const own: WrapStep[] = item.wrap.ask ? [{ kind: "start", any: sessions.length > 0 }, { kind: "close" }, { kind: "keep" }] : [{ kind: "archive" }];
  return [...(opensSessions ? sessions.map((agent) => ({ kind: "session" as const, agent })) : []), { kind: "github" }, ...own];
}

// What a Wrap up row shows over itself after Archive: its sheet, to pick among several sessions, or the confirm naming what
// archiving would lose and the terminals it would close [ATT-22]. Undefined leaves what's shown as it is.
export type WrapSheet = { kind: "item" } | { kind: "dirty"; unsaved: UnsavedSession[]; terminals: string[]; leaving: string[] } | null;
// Archives a row's sessions: `confirm` once the sheet named what they'd lose, closing only the `terminals` it named.
export type ArchiveRow = (item: WrapItem, confirm: boolean, terminals?: string[]) => Promise<ArchiveOutcome | null>;

// What the confirm names of a session the server hasn't checked: Paseo's reading of it.
export const readingOf = (session: AgentSummary | undefined): UnsavedSession =>
  session ? (sessionUnsaved(session) ?? { agentId: session.id, title: session.title }) : { agentId: "", title: null, unknown: true };

// The server found unsaved work or open terminals: the confirm names them, and nothing's archived yet.
const asked = (outcome: ArchiveOutcome | null): WrapSheet | undefined =>
  outcome && !outcome.ok && outcome.reason === "unsaved" ? { kind: "dirty", unsaved: outcome.sessions, terminals: outcome.terminals, leaving: outcome.leaving } : undefined;

// Archive session: several sessions open the sheet, to archive them together or open one first. One is archived unless the
// server, checking git again, finds something it would lose, and asks. A preview has no daemon to ask; its made-up
// snapshot is the answer [ATT-22].
export async function pressArchive(item: WrapItem, archive: ArchiveRow, fixture: boolean): Promise<WrapSheet | undefined> {
  const { sessions } = item.wrap;
  if (sessions.length > 1) return { kind: "item" };
  if (fixture && sessionCleanliness(sessions[0]) !== "clean") {
    const workspace = sessions[0].workspace;
    return { kind: "dirty", unsaved: [readingOf(sessions[0])], terminals: [], leaving: workspace?.kind === "worktree" ? [workspace.name] : [] };
  }
  return asked(await archive(item, false));
}

// The sheet's Archive, `confirm`ing what it named, or the item sheet's, for several sessions, which asks first like one.
// Done, nothing's left over the row; asked, the confirm names what the server found this time [ATT-22].
export async function confirmArchive(item: WrapItem, archive: ArchiveRow, confirm: boolean, named: string[] = []): Promise<WrapSheet | undefined> {
  const outcome = await archive(item, confirm, confirm ? named : []);
  return outcome?.ok ? null : asked(outcome);
}

// Archive all clean: every row with one clean session, at once; what the server finds unsaved stops them all, and is said
// [ATT-22]. Null when there's nothing to say.
export async function archiveAllClean(rows: WrapItem[], archive: (items: WrapItem[]) => Promise<ArchiveOutcome | null>): Promise<string | null> {
  const clean = rows.filter(cleanSingle);
  if (clean.length === 0) return null;
  const outcome = await archive(clean);
  return outcome && !outcome.ok && outcome.reason === "unsaved" ? "Some sessions have unsaved changes or open terminals. Archive them one by one." : null;
}

// What finishing looked like, in the same words the cards use [HIS-05, HIS-07].
export function finishText(item: Item, now: Date): string {
  if (item.change) return changeText(item.change, now);
  const at = item.closedAt ?? item.othersActivityAt;
  const age = `${ago(at, now)} ago`;
  if (item.section === "reviewed") return `merged ${age}${item.mergedBy ? ` by ${item.mergedBy}` : ""}`;
  if (item.closedUnmerged) return `closed ${age}, not merged`;
  if (item.kind === "pr") return `merged ${age}${item.mergedBy ? ` by ${item.mergedBy}` : ""}`;
  return `closed ${age}${item.closedBy ? ` by ${item.closedBy}` : ""}${item.notPlanned ? " as not planned" : ""}`;
}

// Remembers each open stack's and issue group's member keys under every member, so a member that merges or closes still
// knows its open siblings: History lists a merged PR alone, as its branches are gone [ATT-22, ATT-04]. Forgotten after
// keepDays.
export function rememberGroups(groups: RememberedGroups, items: Pick<Item, "key" | "children">[], now: Date, keepDays: number): RememberedGroups {
  const at = now.toISOString();
  const since = new Date(now.getTime() - keepDays * 86_400_000).toISOString();
  const next = Object.fromEntries(Object.entries(groups).filter(([, group]) => group.at >= since));
  for (const item of items) {
    if (item.children.length === 0) continue;
    const keys = [...keySet(memberKeys(item))];
    for (const key of keys) next[key] = { keys, at };
  }
  return next;
}

// Every source's remembered groups as one, each member's by whichever source saw its group last.
export function newestGroups(all: RememberedGroups[]): Record<string, string[]> {
  const newest: RememberedGroups = {};
  for (const groups of all) for (const [key, group] of Object.entries(groups)) if (!newest[key] || group.at > newest[key].at) newest[key] = group;
  return Object.fromEntries(Object.entries(newest).map(([key, { keys }]) => [key, keys]));
}

// The finished work and changes that could appear in Wrap up: my done and reviewed items, my own unmerged closes, work that
// left my hands, and a change on finished work that History hasn't fetched yet [ATT-22, HIS-01, HIS-07]. A done item beats
// the note about it. A merged PR from the live feed only stands in until History lists it, alone or under its issue, so
// it never makes a row of its own beside its issue's [FRESH-03].
export function finishedItems(view: WrapView): Item[] {
  const listed = new Set(view.history.flatMap((item) => [item.key, ...item.children.map((child) => child.key)]).map((key) => key.toLowerCase()));
  const seen = new Set<string>();
  const ordered = [...view.history, ...(view.ownClosed ?? []).filter((item) => !listed.has(item.key.toLowerCase()))].sort((a, b) => Number(a.section === "changed") - Number(b.section === "changed"));
  return ordered.filter((item) => {
    // A reopened PR is open again, not work to wrap up.
    if (item.section === "changed" && (!item.change || item.change.kind === "reopened")) return false;
    const key = item.key.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// What Wrap up reads from the view.
export type WrapView = Pick<AttentionView, "history" | "doing" | "waiting"> & Partial<Pick<AttentionView, "activeKeys" | "groups" | "ownClosed" | "closeAsks" | "hosts">>;

// "#34 merged 2h ago", "#34 and #35 merged 2h ago", "4 PRs merged 2h ago": what's done under an issue asked about, by its
// latest merge [ATT-24].
export function askText(ask: CloseAsk, now: Date, hosts?: Hosts): string {
  const { prs, sigil } = wordsAt(ask.repo, hosts);
  const numbers = ask.prs.map((pr) => `${sigil.pr}${pr.number}`);
  const which = numbers.length > 3 ? `${numbers.length} ${prs}` : numbers.length > 1 ? `${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)}` : numbers[0];
  return `${which} merged ${ago(ask.mergedAt, now)} ago`;
}

// What Doing's Wrap up shows, newest finish first. A row needs at least one open session, all idle. A stack or issue group
// enters once, and only when everything its sessions serve is done: a key still open in Doing or Waiting, or a remembered
// sibling of one, keeps the group out [ATT-22].
export function wrapItems(view: WrapView, agents: AgentSummary[], now = new Date()): WrapItem[] {
  const asks = view.closeAsks ?? [];
  if (agents.length === 0 && asks.length === 0) return [];
  const active = keySet([...(view.activeKeys ?? []), ...[...view.doing.flatMap((section) => section.items), ...view.waiting.flatMap((group) => group.items)].flatMap(memberKeys)]);
  const groups = view.groups ?? {};
  const serving = (key: string) => [key.toLowerCase(), ...(groups[key.toLowerCase()] ?? [])].some((other) => active.has(other));
  const rows: { item: WrapItem; at: string }[] = [];
  const used = new Set<string>();
  // The group's sessions must all be idle, none may serve work that's still active, and a session belongs to one row only.
  // A sub-agent still working keeps its session's row out too.
  const unready = (sessions: AgentSummary[]) => sessions.some((agent) => !isIdle(agent) || agent.subAgents?.working || serving(agent.itemKey) || used.has(agent.id));
  // An issue to close leads its row, with its merged PRs' sessions once they're ready, so they don't make rows of their own;
  // it asks with or without them [ATT-24].
  const asked = new Set<string>();
  for (const ask of asks) {
    const keys = [ask.key, ...ask.prs.map((pr) => pr.key)];
    const found = matchSessions(agents, keys);
    const sessions = unready(found) ? [] : found;
    for (const agent of sessions) used.add(agent.id);
    for (const key of keys) asked.add(key.toLowerCase());
    const base = baseItem({ key: `wrap:${ask.key}`, section: "wrap", kind: "issue", repo: ask.repo, number: ask.number, title: ask.title, url: ask.url }, ask.mergedAt);
    rows.push({ item: { ...base, section: "wrap", children: ask.prs, wrap: { sessions, itemKey: ask.key, keys, finish: askText(ask, now, view.hosts), ask: true } }, at: ask.mergedAt });
  }
  for (const item of finishedItems(view)) {
    const keys = memberKeys(item);
    if (keys.some((key) => asked.has(key.toLowerCase()))) continue;
    const sessions = matchSessions(agents, keys);
    if (sessions.length === 0) continue;
    if (unready(sessions) || keys.some(serving)) continue;
    for (const agent of sessions) used.add(agent.id);
    rows.push({
      item: {
        ...item,
        key: `wrap:${item.key}`,
        section: "wrap",
        actions: [],
        chips: [],
        wrap: { sessions, itemKey: item.key, keys, finish: finishText(item, now), ...(item.section === "reviewed" ? { review: true as const } : {}) },
      },
      at: item.closedAt ?? item.change?.at ?? item.othersActivityAt,
    });
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at)).map(({ item }) => item);
}

// The unread changes History shows: every note except the ones already in Wrap up, where archiving is the acknowledgement
// [HIS-07, ATT-22]. A note whose work has no session left, or whose sessions are busy, stays unread.
export function unreadChanges(notes: Item[], wrap: WrapItem[]): Item[] {
  // A row asking to close an issue only acknowledges when it has sessions to archive [ATT-24].
  const inWrap = keySet(wrap.filter((item) => item.wrap.sessions.length > 0).flatMap((item) => item.wrap.keys));
  return notes.filter((note) => !memberKeys(note).some((key) => inWrap.has(key.toLowerCase())));
}

// Doing's and the sidebar's count: what needs me, plus the rows Wrap up asks me to clean up [ATT-09, ATT-22].
export function doingCount(view: Pick<AttentionView, "count">, wrap: WrapItem[]): number {
  return view.count + wrap.length;
}
