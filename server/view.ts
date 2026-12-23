import { requestsFor } from "../shared/follow-up";
import {
  type Attention,
  type AttentionView,
  baseItem,
  type CardChange,
  changesOn,
  type Chip,
  type CloseAsk,
  type DismissTab,
  type FeedId,
  type FeedStatus,
  type HistoryFilter,
  type Hosts,
  type Item,
  memberKeys,
  type NewHost,
  type NextUpIssue,
  type Section,
  SECTION_ORDER,
  SECTIONS,
  type TabId,
  type WaitingGroup,
  waitingKey,
} from "../shared/attention";
import { GITHUB_HOST } from "../shared/identity";
import type { AttentionConfig } from "../shared/config";
import type { KeptRow } from "../shared/archive";
import type { NewIssueInfo } from "../shared/new-issue";
import { keySet, shownName } from "../shared/names";
import { workChip, workOf } from "../shared/work";
import { type ChangeLedger, changeItems, EMPTY_LEDGER, handedKeys } from "./changes";
import { historySince } from "./time-zone";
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
  hosts?: Hosts;
  everyHostOff?: boolean;
  newHost?: NewHost;
  revision: number;
}

// What a tap changed on a change itself, which its card is sorted again with [FRESH-04].
export interface Facts {
  draft?: boolean;
  autoMerge?: boolean;
  // Logins, a team by its path.
  reviewers?: { logins: string[]; on: boolean };
}

// What a tap on GitHub changed, shown until a fetch can show it for itself [FRESH-02].
// Only where the outcome is certain does a card move; otherwise it stays, with a chip saying what's under way.
export type Effect =
  | { kind: "gone" }
  // Merged, or an issue of mine closed: off the lists, and into History as it will be fetched.
  | { kind: "done"; item: Item }
  | { kind: "claimed" }
  | { kind: "unclaimed" }
  | { kind: "chip"; chip: Chip }
  // Sorted again with what each tap changed, in order, where the fetch they were done on is at hand; the chip says so where
  // it isn't, as after a restart.
  | { kind: "facts"; facts: Facts[]; chip?: Chip };

export interface Pending {
  at: string;
  effect: Effect;
  // The card it was done from.
  card?: string;
}

// GitHub's search shows a change within seconds (3s, measured), so a fetch begun this long after it shows it.
export const SETTLE_MS = 30_000;
// While fetches keep failing, a change stops being shown after this.
export const GIVE_UP_MS = 10 * 60_000;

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
  const chip = effect.kind === "chip" || effect.kind === "facts" ? effect.chip : undefined;
  if (chip) return card.chips.some(({ text }) => text === chip.text) ? items : put([{ ...card, chips: [...card.chips, chip] }]);
  if (effect.kind !== "gone" && effect.kind !== "done") return items;
  const children = card.children.filter((child) => child.key !== key);
  const changes = changesOn(card).filter((change) => change.key !== key);
  if (card.key === from || card.key === key || !changes.length) return put([]);
  // What can be done next is only known once it's fetched, where the actions were this change's; a stack's top closed is
  // offered no more [PRS-16].
  const { closes, ...rest } = card;
  const closing = closes?.key === key ? { actions: card.actions.filter((action) => action !== "close") } : closes ? { closes } : {};
  return put([{ ...rest, children, changes, ...closing, ...(card.target.key === key ? { actions: [] } : {}) }]);
}

// The fetched lists with what's pending applied on top.
export function applyPending(attention: Attention | null, history: Item[], pending: Record<string, Pending>): { attention: Attention | null; history: Item[] } {
  if (!attention || Object.keys(pending).length === 0) return { attention, history };
  const effect = (key: string) => pending[key]?.effect.kind;
  const off = takenOff(pending);
  const items = Object.entries(pending).reduce((list, [key, change]) => onItsCard(list, key, change), attention.items);
  const assigned = [...attention.assigned.filter((issue) => !off.has(issue.key) && effect(issue.key) !== "unclaimed"), ...attention.unclaimed.filter((issue) => effect(issue.key) === "claimed")];
  const unclaimed = [...attention.unclaimed.filter((issue) => !off.has(issue.key) && effect(issue.key) !== "claimed"), ...attention.assigned.filter((issue) => effect(issue.key) === "unclaimed")];
  // PRs listed under their issue count as known too, so a merge doesn't show twice [HIS-01].
  const known = new Set(history.flatMap((item) => [item.key, ...item.children.map((child) => child.key)]));
  const done = Object.values(pending).flatMap(({ effect }) => (effect.kind === "done" && !known.has(effect.item.key) ? [effect.item] : []));
  // History is newest first; what I just finished is newest of all.
  return { attention: { ...attention, items, assigned, unclaimed }, history: [...done, ...history] };
}

// No one else did something since, and I added no words or push.
export function nothingNew(entry: Dismissal, { othersActivityAt, mineAt }: Pick<Item, "othersActivityAt" | "mineAt">): boolean {
  return othersActivityAt <= entry.at && !(entry.mine && mineAt && mineAt > entry.mine);
}

// A card stays hidden while every change on it was dismissed, whatever led it then, with nothing new since and the same reason:
// the card's, on the card it was dismissed from, else its own [ATT-08].
export function isDismissed(item: Item, dismissed: Dismissed): boolean {
  return changesOn(item).every(({ key, section, ...change }) => {
    const entry = dismissed[key];
    if (!entry || !nothingNew(entry, change)) return false;
    return !section || (item.key === (entry.card ?? key) ? item.section === entry.section : section === (entry.own ?? entry.section));
  });
}

// Dismisses changes of a card. Those it had before and hasn't now are dismissed by themselves from then on, so that Undo takes
// back only this one.
export function dismissing(dismissed: Dismissed, key: string, card: Pick<Item, "section" | "othersActivityAt" | "mineAt">, changes: CardChange[]): Dismissed {
  const made = changes.map(({ key: of, mineAbove = "", section: own }) => {
    const mine = [card.mineAt ?? "", mineAbove].sort()[1];
    return [of, { at: card.othersActivityAt, section: card.section, card: key, ...(mine ? { mine } : {}), ...(own === card.section ? {} : { own }) }] as const;
  });
  return Object.fromEntries([...Object.entries(dismissed).map(([of, entry]) => [of, entry.card === key ? { ...entry, card: of } : entry] as const), ...made]);
}

// Dismissals with those an earlier version saved, of a card's key alone, on every change the card has instead.
export function onEveryChange(dismissed: Dismissed, items: Item[]): Dismissed {
  const all = { ...dismissed };
  for (const item of items) {
    const entry = all[item.key];
    if (!entry || entry.card) continue;
    delete all[item.key];
    for (const { key } of changesOn(item)) if (!all[key]?.card) all[key] = { ...entry, card: item.key };
  }
  return all;
}

// A tab's dismissed items: Doing's, or Waiting's, where my Doing PRs that wait on others are too [ATT-08, PRS-15].
export function dismissedIn(items: Item[], dismissed: Dismissed, tab: DismissTab): Item[] {
  const inTab = tab === "doing" ? (item: Item) => SECTIONS[item.section].tab === "doing" : inWaiting;
  return items.filter((item) => inTab(item) && isDismissed(item, dismissed));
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
    (a, b) => Number(!!a.who!.bot) - Number(!!b.who!.bot) || b.items.length - a.items.length || oldest(a.items).localeCompare(oldest(b.items)) || shownName(a.who!).localeCompare(shownName(b.who!)),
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
    .map(({ changes: _, named: __, ...item }) => item)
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
      .map((id) => ({
        id,
        title: id === "ci" && shown.some((item) => item.section === "ci" && !item.ciFailing) ? "CI needs attention" : SECTIONS[id].title,
        items: shown.filter((item) => item.section === id),
      }))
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
  // An issue I asked about that waits on an answer says so, as its card in Waiting does; mine come after the ones I can
  // start on [NXT-06, WAI-01].
  const waits = new Map(visible.filter((item) => item.section === "wait_answer" && item.wait).map((item) => [item.key.toLowerCase(), item]));
  const marked = (issues: NextUpIssue[]) =>
    issues.map((issue) => {
      const card = waits.get(issue.key.toLowerCase());
      return { ...issue, ...(asked.has(issue.key.toLowerCase()) ? { prsMerged: true as const } : {}), ...(card ? { wait: card.wait, ...(card.waitingOn ? { waitingOn: card.waitingOn } : {}) } : {}) };
    });
  const assigned = marked(attention?.assigned ?? []).sort((a, b) => Number(!!a.wait) - Number(!!b.wait));
  return {
    ...meta,
    // GitHub's, for an app from before `logins` had every host's, as one may still ask for moments around an update. Nothing reads it now.
    login: meta.logins?.[GITHUB_HOST] ?? null,
    // What needs me; Wrap up's cleanup rows are added client-side, where the sessions are [ATT-09, ATT-22].
    count: doing.reduce((sum, section) => sum + section.items.length, 0),
    doing,
    waiting: waitingGroups(visible.filter(inWaiting)),
    // Dismissing a reply clears my part, leaving the review request on the person's list [WAI-07].
    dismissedRequests: items.filter((item) => (item.section === "reply" || item.section === "answered") && isDismissed(item, dismissed)).flatMap((item) => requestsFor(item, true)),
    history: shown.filter((item) => SECTIONS[item.section].tab === "history"),
    // Dismissed or not, these are still open; Wrap up must not call their sessions finished [ATT-22].
    ownClosed: attention?.ownClosed ?? [],
    activeKeys,
    closeAsks,
    assigned,
    unclaimed: marked(attention?.unclaimed ?? []),
    unclaimedFrom: attention?.unclaimedFrom ?? "config",
    projects: attention?.projects ?? [],
    dismissed: { doing: dismissedIn(items, dismissed, "doing").length, waiting: dismissedIn(items, dismissed, "waiting").length },
  };
}
