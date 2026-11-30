import { type Attention, type AttentionView, baseItem, type CardPart, changeKeys, type Chip, type CloseAsk, type DismissTab, type FeedId, type FeedStatus, type HistoryFilter, type Item, memberKeys, type NextUpIssue, type Section, SECTION_ORDER, SECTIONS, type TabId, type WaitingGroup, waitingKey } from "../shared/attention";
import type { AttentionConfig } from "../shared/config";
import type { KeptRow } from "../shared/archive";
import type { NewIssueInfo } from "../shared/new-issue";
import { keySet } from "../shared/names";
import { workChip, workOf } from "../shared/work";
import { type ChangeLedger, changeItems, EMPTY_LEDGER, handedKeys } from "./changes";
import { historySince } from "./queries";
import type { Dismissal, Dismissed } from "./store";

export interface ViewMeta {
  feeds: Record<FeedId, FeedStatus>;
  scopes: string[];
  sources: string[];
  projectFilter: string[];
  unclaimedByRepo: boolean;
  historyFilter: HistoryFilter[];
  groups?: Record<string, string[]>;
  config: AttentionConfig;
  pending: number;
  newIssue: NewIssueInfo;
  kept?: KeptRow[];
  // History's asks, less those kept open or just closed [ATT-24].
  closeAsks?: CloseAsk[];
  logins?: Record<string, string>;
  revision: number;
}

// What a tap on GitHub changed, shown until a fetch can show it for itself [FRESH-02].
// Only where the outcome is certain does a card move; otherwise it stays, with a chip saying what's under way.
export type Effect =
  | { kind: "gone" }
  // Merged, or an issue of mine closed: off the lists, and into History as it will be fetched.
  | { kind: "done"; item: Item }
  | { kind: "claimed" }
  | { kind: "unclaimed" }
  | { kind: "chip"; chip: Chip };

export interface Pending {
  at: string;
  effect: Effect;
  // The card it was done from.
  card?: string;
}

// GitHub's search shows a change within seconds (3s, measured), so a fetch begun this long after it shows it.
export const SETTLE_MS = 30_000;
// While fetches keep failing, a change stops being shown after this.
const GIVE_UP_MS = 10 * 60_000;

// Shown until every feed it touches has been fetched from after its source caught up.
export function isPending({ at, effect }: Pending, fetchedAt: Record<FeedId, string | null>, now: number, settleMs = SETTLE_MS): boolean {
  const time = new Date(at).getTime();
  if (now - time >= GIVE_UP_MS) return false;
  const feeds: FeedId[] = effect.kind === "done" ? ["live", "history"] : ["live"];
  return feeds.some((id) => !fetchedAt[id] || new Date(fetchedAt[id]).getTime() < time + settleMs);
}

// The History entry a merge or close will be, as classifyHistory makes it [HIS-01].
export function doneItem(source: Item | NextUpIssue, closedAt: string, notPlanned = false): Item {
  const { key, repo, number, title, url } = source;
  const kind = "kind" in source ? source.kind : "issue";
  // A Next up issue keeps the kind its card showed; a PR's labels come with the next History fetch, so until then its title
  // prefix tells [HIS-04, NXT-15].
  const work = "kind" in source ? workOf({ title }) : source.work;
  const base = baseItem({ key, section: "done", kind, repo, number, title, url });
  // A PR keeps its branch, so a session left on it finds its Wrap up row before History is fetched again [ATT-22].
  const head = "target" in source && source.target.headRefName ? { headRefName: source.target.headRefName } : {};
  return {
    ...base,
    target: { ...base.target, ...head },
    chips: work ? [workChip(work)] : [],
    ...(work ? { work } : {}),
    ...(notPlanned ? { notPlanned: true as const } : {}),
    // Not planned issues list their PRs on their own, as classifyHistory does [HIS-03].
    children: "children" in source && !notPlanned ? source.children.map((child) => ({ ...child, draft: false, chips: [], attention: false })) : [],
    closedAt,
  };
}

// What's pending off the lists: each change or issue merged or closed, and the card that was done from.
export function takenOff(pending: Record<string, Pending>): Set<string> {
  return new Set(Object.entries(pending).flatMap(([key, { effect, card = key }]) => (effect.kind === "gone" || effect.kind === "done" ? [key, card] : [])));
}

// What's pending on a change or issue, on the card that has it now, whatever leads it, else the one it was done from. Merged or
// closed, the card it was done from goes as a whole, as does one with nothing else on it; another keeps the rest.
function onItsCard(items: Item[], key: string, { effect, card: from = key }: Pending): Item[] {
  const card = items.find((item) => memberKeys(item).includes(key)) ?? items.find((item) => item.key === from);
  if (!card) return items;
  const put = (now: Item[]) => items.flatMap((item) => (item === card ? now : [item]));
  if (effect.kind === "chip") return card.chips.some(({ text }) => text === effect.chip.text) ? items : put([{ ...card, chips: [...card.chips, effect.chip] }]);
  if (effect.kind !== "gone" && effect.kind !== "done") return items;
  const children = card.children.filter((child) => child.key !== key);
  if (card.key === from || card.key === key || !changeKeys({ ...card, children }).length) return put([]);
  const parts = card.parts?.map((part) => ({ ...part, keys: part.keys.filter((member) => member !== key) })).filter(({ keys }) => keys.length);
  // What can be done next is only known once it's fetched, where the actions were this change's.
  return put([{ ...card, children, ...(parts ? { parts } : {}), ...(card.target.key === key ? { actions: [] } : {}) }]);
}

// The fetched lists with what's pending applied on top.
export function applyPending(attention: Attention | null, history: Item[], pending: Record<string, Pending>): { attention: Attention | null; history: Item[] } {
  if (!attention || Object.keys(pending).length === 0) return { attention, history };
  const effect = (key: string) => pending[key]?.effect.kind;
  const off = takenOff(pending);
  let items = attention.items;
  for (const [key, change] of Object.entries(pending)) items = onItsCard(items, key, change);
  const assigned = [...attention.assigned.filter((issue) => !off.has(issue.key) && effect(issue.key) !== "unclaimed"), ...attention.unclaimed.filter((issue) => effect(issue.key) === "claimed")];
  const unclaimed = [...attention.unclaimed.filter((issue) => !off.has(issue.key) && effect(issue.key) !== "claimed"), ...attention.assigned.filter((issue) => effect(issue.key) === "unclaimed")];
  // PRs listed under their issue count as known too, so a merge doesn't show twice [HIS-01].
  const known = new Set(history.flatMap((item) => [item.key, ...item.children.map((child) => child.key)]));
  const done = Object.values(pending).flatMap(({ effect }) => (effect.kind === "done" && !known.has(effect.item.key) ? [effect.item] : []));
  // History is newest first; what I just finished is newest of all.
  return { attention: { ...attention, items, assigned, unclaimed }, history: [...done, ...history] };
}

// Dismissed for one reason, and nothing new since: no one else did something, its reason is the same, and I added no words or
// push.
function nothingNew({ section, othersActivityAt, mineAt }: Omit<CardPart, "keys">, entries: Dismissal[]): boolean {
  const words = entries.flatMap(({ mine }) => mine ?? []);
  return entries.some((entry) => entry.section === section) && entries.some(({ at }) => at >= othersActivityAt) && (!mineAt || !words.length || words.some((mine) => mine >= mineAt));
}

// A card stays hidden while every change on it was dismissed, whatever led them then, and nothing new happened on it since.
// Dismissed as several cards, each is compared with its own part; one the issue adds by itself counts too [ATT-08].
export function isDismissed(item: Item, dismissed: Dismissed): boolean {
  const changes = changeKeys(item);
  const cards = new Map<string | undefined, { parts: CardPart[]; entries: Dismissal[] }>();
  for (const part of item.parts ?? [{ ...item, keys: changes.length ? changes : [item.key] }]) {
    const entries = part.keys.map((key) => dismissed[key]);
    if (!entries.every((entry) => !!entry)) return false;
    const card = cards.get(entries[0].card);
    cards.set(entries[0].card, { parts: [...(card?.parts ?? []), part], entries: [...(card?.entries ?? []), ...entries] });
  }
  return [...cards.values()].every(({ parts, entries }) => nothingNew(asOne(parts), entries));
}

// Several parts as the card they were says it.
function asOne(parts: CardPart[]): Omit<CardPart, "keys"> {
  const newest = (dates: string[]) => dates.reduce((a, b) => (a > b ? a : b), "");
  return {
    section: SECTION_ORDER.find((section) => parts.some((part) => part.section === section))!,
    othersActivityAt: newest(parts.map((part) => part.othersActivityAt)),
    mineAt: newest(parts.map(({ mineAt }) => mineAt ?? "")),
  };
}

// Dismissals with those an earlier version saved, of a card's key alone, on every change the card has.
export function onEveryChange(dismissed: Dismissed, items: Item[]): Dismissed {
  const all = { ...dismissed };
  for (const item of items) {
    const entry = dismissed[item.key];
    if (entry && !entry.card) for (const key of memberKeys(item)) if (!all[key]?.card) all[key] = { ...entry, card: item.key };
  }
  return all;
}

// Dismisses these members of a card, instead of what dismissed it before; the ones it had and hasn't now are dismissals of
// their own from then on, so that Undo takes back only this one.
export function dismissing(dismissed: Dismissed, { key: card, section, othersActivityAt, mineAt }: Item, members: string[], known: (key: string) => boolean): Dismissed {
  const others = Object.entries(dismissed).map(([key, entry]) => [key, entry.card === card && !members.includes(key) ? { ...entry, card: key } : entry] as const);
  const made = members.filter(known).map((key) => {
    const { before: _, ...before } = dismissed[key] ?? {};
    return [key, { at: othersActivityAt, section, ...(mineAt ? { mine: mineAt } : {}), card, ...("at" in before && before.card !== card ? { before: before as Dismissal } : {}) }] as const;
  });
  return Object.fromEntries([...others, ...made]);
}

// Takes back what dismissing a card did. `undo` brings back what it took the place of, and Show again brings back nothing.
export function takenBack(dismissed: Dismissed, card: string, undo: boolean): Dismissed {
  return Object.fromEntries(
    Object.entries(dismissed).flatMap(([key, entry]) => {
      if ((entry.card ?? key) !== card) return [[key, entry]];
      return undo && entry.before ? [[key, entry.before]] : [];
    }),
  );
}

// The keys of a tab's dismissed items: Doing's, or Waiting's, where my Doing PRs that wait on others are too [ATT-08, PRS-15].
export function dismissedIn(items: Item[], dismissed: Dismissed, tab: DismissTab): string[] {
  const inTab = tab === "doing" ? (item: Item) => SECTIONS[item.section].tab === "doing" : inWaiting;
  return items.filter((item) => inTab(item) && isDismissed(item, dismissed)).map((item) => item.key);
}

// Waiting by who it waits on, so I know whom to nudge: whoever blocks the most first, ties by the longest wait, then bots, who
// can't be nudged, and last the work no person holds up. The same login on two hosts is two people. Each one's work oldest first; the screen lifts work with an active
// session. My PRs in Doing that wait on whom I asked are here too, so nudging them is one list [WAI-01, WAI-03, PRS-15].
function waitingGroups(items: Item[]): WaitingGroup[] {
  const oldest = (list: Item[]) => list.map((item) => item.wait?.since ?? "").sort()[0] ?? "";
  const people = new Map<string, WaitingGroup>();
  const nobody: Item[] = [];
  for (const item of items) {
    if (!item.waitingOn?.length) nobody.push(item);
    for (const who of item.waitingOn ?? []) {
      const key = waitingKey(who);
      const group = people.get(key) ?? { who: { ...who }, items: [] };
      // A requested bot is a bot wherever else its name turns up, like a tag [WAI-03].
      if (who.bot) group.who!.bot = true;
      group.items.push(item);
      people.set(key, group);
    }
  }
  const byWait = (a: Item, b: Item) => (a.wait?.since ?? "").localeCompare(b.wait?.since ?? "");
  const groups = [...people.values()].map((group) => ({ ...group, items: group.items.sort(byWait) }));
  groups.sort(
    (a, b) =>
      Number(!!a.who!.bot) - Number(!!b.who!.bot) ||
      b.items.length - a.items.length ||
      oldest(a.items).localeCompare(oldest(b.items)) ||
      a.who!.login.localeCompare(b.who!.login),
  );
  return nobody.length ? [...groups, { items: nobody.sort(byWait) }] : groups;
}

// Waiting's work: its own sections, and my PRs in Doing while they wait on someone I asked [WAI-01, PRS-15].
const inWaiting = (item: Item) => SECTIONS[item.section].tab === "waiting" || (SECTIONS[item.section].tab === "doing" && !!item.wait && !!item.waitingOn?.length);

export function buildView(attention: Attention | null, fetched: Item[], dismissed: Dismissed, meta: ViewMeta, ledger: ChangeLedger = EMPTY_LEDGER, now = new Date(), timeZone = "UTC"): AttentionView {
  // History's weeks in the device's time zone; what a fetch from before a new week began has that's older is left out [HIS-01].
  const since = historySince(now, meta.config.historyWeeks, timeZone);
  const history = fetched.filter((item) => !item.closedAt || Date.parse(item.closedAt) >= Date.parse(since));
  const items = [...(attention?.items ?? []), ...history];
  // A PR that left my hands isn't my finished work, even once its new owner merges it [HIS-06].
  const handed = handedKeys(ledger);
  const visible = items
    .filter((item) => !isDismissed(item, dismissed) && !(item.section === "done" && handed.has(item.key)))
    .map(({ parts: _, named: __, ...item }) => item)
    .map((item) => (item.section === "done" && item.children.some((child) => handed.has(child.key)) ? { ...item, children: item.children.filter((child) => !handed.has(child.key)) } : item));
  // Notes on what others did, what was cleared into a week, and finished work a live refresh saw first; never dismissed,
  // only cleared with Got it or an archive [HIS-06, HIS-07, ATT-22].
  const changes = changeItems(ledger, now, meta.config.mentionDays, since);
  // History's daily fetch has the richer item; one seen live fills in until then, so a merge or close shows in its week now.
  const knownDone = new Set(visible.filter((item) => SECTIONS[item.section].tab === "history" && item.section === "done").flatMap((item) => [item.key, ...item.children.map((child) => child.key)]));
  const liveFinished = changes.finished.filter((item) => !knownDone.has(item.key));
  const shown = [...visible, ...liveFinished, ...changes.notes, ...changes.history];
  const sections = (tab: TabId): Section[] =>
    SECTION_ORDER.filter((id) => SECTIONS[id].tab === tab)
      .map((id) => ({ id, title: SECTIONS[id].title, items: shown.filter((item) => item.section === id) }))
      .filter((section) => section.items.length > 0);
  const doing = sections("doing");
  const activeKeys = (attention?.items ?? []).flatMap((item) => [item.key, ...item.children.map((child) => child.key)]);
  // Not done while a PR is open for it: one of mine grouped under it in the live feed (a mention on the issue alone doesn't
  // count), anyone's Next up knows of, or what the live refresh found when it looked again; and not once it closed since.
  // Only what merged within History's weeks counts, as History shows it, until it's fetched again [ATT-24, HIS-01].
  const off = keySet([
    ...(attention?.items ?? []).filter((item) => item.kind === "issue" && item.children.length > 0).map((item) => item.key),
    ...[...(attention?.assigned ?? []), ...(attention?.unclaimed ?? [])].filter((issue) => issue.openPrs.length > 0).map((issue) => issue.key),
    ...(attention?.askOff ?? []),
  ]);
  const closeAsks = (meta.closeAsks ?? [])
    .filter((ask) => !off.has(ask.key.toLowerCase()) && Date.parse(ask.mergedAt) >= Date.parse(since))
    .map((ask) => ({ ...ask, prs: ask.prs.filter((pr) => Date.parse(pr.mergedAt ?? ask.mergedAt) >= Date.parse(since)) }));
  // Next up keeps an issue it asks about, saying its PRs merged [ATT-24].
  const asked = keySet(closeAsks.map((ask) => ask.key));
  const marked = (issues: NextUpIssue[]) => issues.map((issue) => (asked.has(issue.key.toLowerCase()) ? { ...issue, prsMerged: true as const } : issue));
  return {
    ...meta,
    login: attention?.login || null,
    // What needs me; Wrap up's cleanup rows are added client-side, where the sessions are [ATT-09, ATT-22].
    count: doing.reduce((sum, section) => sum + section.items.length, 0),
    doing,
    waiting: waitingGroups(visible.filter(inWaiting)),
    history: shown.filter((item) => SECTIONS[item.section].tab === "history"),
    // Dismissed or not, these are still open; Wrap up must not call their sessions finished [ATT-22].
    ownClosed: attention?.ownClosed ?? [],
    activeKeys,
    closeAsks,
    assigned: marked(attention?.assigned ?? []),
    unclaimed: marked(attention?.unclaimed ?? []),
    unclaimedFrom: attention?.unclaimedFrom ?? "config",
    projects: attention?.projects ?? [],
    dismissed: { doing: dismissedIn(items, dismissed, "doing").length, waiting: dismissedIn(items, dismissed, "waiting").length },
  };
}
