import type { Attention, Item, SubRow } from "../shared/attention";
import { hostOfKey, issueName, repoPlace } from "../shared/identity";
import { compareItems, underIssue } from "./classify";
import type { ItemRef } from "./model";

// Issues at one source leading changes at another, once several sources are shown [ATT-03]. Pure, from what each source last
// answered, so one that fails or is starting keeps its grouping. A change goes under the issue a link of its own provider's
// says it closes, which its source did already; else the first its branches name; else the first its titles do. Only an issue
// its own source knows leads, and one called the same at two sources leads nothing. It says nothing about closing.

// `sources` are the same lists, each by its host.
export function groupAcross(all: Attention, sources: { host: string; attention: Attention }[]): Attention {
  const known = knownIssues(sources);
  const groups = new Map<string, { lead?: ItemRef; cards: Item[]; refs: ItemRef[] }>();
  for (const card of all.items) {
    const refs = (card.named?.names ?? []).flatMap((name) => known.get(name) ?? []);
    const lead = card.kind === "issue" ? card : refs[0];
    const key = lead?.key ?? card.key;
    const group = groups.get(key);
    groups.set(key, { lead, cards: [...(group?.cards ?? []), card], refs: [...(group?.refs ?? []), ...refs] });
  }
  const leads = new Set<string>();
  const items = [...groups].map(([key, { lead, cards, refs }]) => {
    const work = cards.filter((card) => card.kind === "pr" || card.children.length > 0);
    if (!lead || !work.length) return cards[0];
    if (work.some(({ target }) => repoPlace(target.repo).host !== hostOfKey(key))) leads.add(key);
    const own = cards.find((card) => !work.includes(card));
    const card = cards.length === 1 && cards[0].key === key ? cards[0] : underIssue(lead, work.map(withRows), own?.person ? own : undefined);
    const related = new Map(refs.filter((ref) => ref.key !== key).map((ref) => [ref.key, relatedRow(ref)]));
    return related.size ? { ...card, related: [...related.values()] } : card;
  });
  const rest = <T extends { key: string }>(issues: T[]) => issues.filter((issue) => !leads.has(issue.key));
  return { ...all, items: items.sort(compareItems), assigned: rest(all.assigned), unclaimed: rest(all.unclaimed) };
}

// By what they're called; null for one called the same at several sources.
function knownIssues(sources: { host: string; attention: Attention }[]): Map<string, ItemRef | null> {
  const known = new Map<string, ItemRef | null>();
  for (const { host, attention } of sources) {
    // An unclaimed issue may lead my PRs, but its kind isn't mine to report: only an issue assigned to me lends one [ATT-25].
    const unclaimed = attention.unclaimed.map(({ work: _, ...issue }) => issue);
    for (const issue of [...attention.items, ...attention.assigned, ...unclaimed, ...(attention.issues ?? [])]) {
      const name = issueName(issue.key);
      if (!name || hostOfKey(issue.key) !== host) continue;
      const before = known.get(name);
      known.set(name, before === undefined || before?.key === issue.key ? issue : null);
    }
  }
  return known;
}

const withRows = (card: Item) => ({ card, rows: card.kind === "pr" && card.named?.row ? [card.named.row, ...card.children] : card.children });

const relatedRow = ({ key, number, title, url }: ItemRef): SubRow => ({
  key,
  issue: true,
  number,
  title,
  url,
  draft: false,
  chips: [{ text: `related ${issueName(key)}`, tone: "neutral" }],
  attention: false,
});
