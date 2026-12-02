import type { Attention, CloseAsk, FeedStatus, Item, NextUpIssue } from "../shared/attention";
import { GITHUB_HOST, shownId } from "../shared/identity";
import { type ChangeLedger, EMPTY_LEDGER } from "./changes";
import { compareIssues, compareItems } from "./classify";
import { groupAcross } from "./group";

// Every source's lists as one, in the order one source's are in. Pure. One source alone comes through as it is.

// What one source has to show (source-feeds.ts).
export interface Part {
  host: string;
  attention: Attention | null;
  // What I just did on top.
  history: Item[];
  closeAsks: CloseAsk[];
  ledger: ChangeLedger;
}

// One list of several, each kept in its own order: the one whose next comes first goes first, the first list in a tie.
function interleave<T>(lists: T[][], compare: (a: T, b: T) => number): T[] {
  return lists.slice(1).reduce((merged, list) => {
    const out: T[] = [];
    let at = 0;
    for (const entry of list) {
      while (at < merged.length && compare(merged[at], entry) <= 0) out.push(merged[at++]);
      out.push(entry);
    }
    return [...out, ...merged.slice(at)];
  }, lists[0] ?? []);
}

// Its ids qualified; GitHub's as they are.
function qualified({ host, attention }: Part): Attention | null {
  if (!attention || host === GITHUB_HOST) return attention;
  const board = <T extends { id: string }>(of: T): T => ({ ...of, id: shownId(host, of.id) });
  const issue = (of: NextUpIssue): NextUpIssue => ({
    ...of,
    sources: of.sources.map((id) => shownId(host, id)),
    ...(of.projects ? { projects: of.projects.map(board) } : {}),
  });
  return { ...attention, assigned: attention.assigned.map(issue), unclaimed: attention.unclaimed.map(issue), ...(attention.projects ? { projects: attention.projects.map(board) } : {}) };
}

// Null until a source has been fetched; with none listed, there's nowhere to look. The login is GitHub's, empty while it's unknown; the others' are in `logins`.
function combineAttention(parts: Part[]): Attention | null {
  const all = parts.map(qualified).filter((attention): attention is Attention => !!attention);
  if (parts.length === 0) return { login: "", items: [], assigned: [], unclaimed: [], unclaimedFrom: "none" };
  if (all.length === 0 || (parts.length === 1 && parts[0].host === GITHUB_HOST)) return all[0] ?? null;
  const effort = (issue: NextUpIssue) => all.map(({ effortRanks }) => effortRanks?.[issue.key]).find((rank) => rank !== undefined);
  const byRank = (a: NextUpIssue, b: NextUpIssue) => compareIssues({ ...a, effortRank: effort(a) }, { ...b, effortRank: effort(b) });
  // A source that doesn't look for unclaimed issues doesn't say.
  const from = all.flatMap(({ unclaimedFrom }) => unclaimedFrom ?? []);
  const combined: Attention = {
    login: parts.find(({ host }) => host === GITHUB_HOST)?.attention?.login ?? "",
    items: interleave(
      all.map(({ items }) => items),
      compareItems,
    ),
    assigned: interleave(
      all.map(({ assigned }) => assigned),
      byRank,
    ),
    unclaimed: interleave(
      all.map(({ unclaimed }) => unclaimed),
      byRank,
    ),
    // Nowhere to look only when that's so everywhere [NXT-08].
    unclaimedFrom: (["config", "projects", "none"] as const).find((where) => from.includes(where)),
    projects: interleave(
      all.map(({ projects }) => projects ?? []),
      (a, b) => a.title.localeCompare(b.title),
    ),
    ownClosed: all.flatMap(({ ownClosed }) => ownClosed ?? []),
    askOff: all.flatMap(({ askOff }) => askOff ?? []),
  };
  return parts.length < 2
    ? combined
    : groupAcross(
        combined,
        parts.flatMap(({ host, attention }) => (attention ? [{ host, attention }] : [])),
      );
}

// Each source's notes, newest first, under ids no other source's have [HIS-07].
function combineLedgers(parts: Part[]): ChangeLedger {
  if (parts.length === 1 && parts[0].host === GITHUB_HOST) return parts[0].ledger;
  return {
    ...EMPTY_LEDGER,
    events: interleave(
      parts.map(({ host, ledger }) => ledger.events.map((event) => ({ ...event, id: shownId(host, event.id) }))),
      (a, b) => b.at.localeCompare(a.at),
    ),
    gotIt: parts.flatMap(({ host, ledger }) => ledger.gotIt.map((id) => shownId(host, id))),
  };
}

// Who I am on each host besides GitHub; nothing with GitHub alone.
function combineLogins(parts: Part[]): { logins?: Record<string, string> } {
  const others = parts.flatMap(({ host, attention }) => (host !== GITHUB_HOST && attention ? [[host, attention.login]] : []));
  return others.length ? { logins: Object.fromEntries(others) } : {};
}

export function combineParts(parts: Part[]) {
  return {
    attention: combineAttention(parts),
    history: interleave(
      parts.map(({ history }) => history),
      compareItems,
    ),
    closeAsks: parts.flatMap(({ closeAsks }) => closeAsks),
    ledger: combineLedgers(parts),
    ...combineLogins(parts),
  };
}

// Every host by name, with until when on those that want to be asked nothing for a while; nothing while none does [GH-01].
// Two of a provider go by their host.
function sites(parts: { host: string; name: string; status: FeedStatus }[]): Pick<FeedStatus, "sites"> {
  if (!parts.some(({ status }) => status.sites?.some(({ until }) => until))) return {};
  const named = (of: (typeof parts)[number]) => (parts.filter(({ name }) => name === of.name).length > 1 ? of.host : of.name);
  return {
    sites: parts.map((of) => {
      const until = of.status.sites?.find((site) => site.until)?.until;
      return { name: named(of), ...(until ? { until } : {}) };
    }),
  };
}

// One feed of every source as one: as old as the oldest, failed when any failed, partly updated when any was, so a tab is
// calm only once each source's last fetch worked (shared/still.ts) [ATT-18]. An error or problem says whose it is, unless it's everyone's, like a broken config.json.
export function combineStatuses(parts: { host: string; name: string; status: FeedStatus }[], configError: string | null): FeedStatus {
  if (parts.length === 1) return parts[0].status;
  // Nothing is fetched, so nothing is calm.
  if (parts.length === 0) return { fetchedAt: null, refreshing: false, error: configError ?? "Nowhere to look yet." };
  const statuses = parts.map(({ status }) => status);
  const times = statuses.map(({ fetchedAt }) => fetchedAt).filter((at) => at !== null);
  const said = (host: string, problem: string) => (problem === configError ? problem : `${host}: ${problem}`);
  const errors = parts.flatMap(({ host, status }) => (status.error ? [said(host, status.error)] : []));
  const problems = parts.flatMap(({ host, status }) => (status.problems ?? []).map((problem) => said(host, problem)));
  const lacked = errors.length ? parts.flatMap(({ host, status }) => ((status.error ? status.lacked : status.problems) ?? []).map((problem) => said(host, problem))) : [];
  const waiting = errors.length > 0 && statuses.every(({ error, waiting }) => !error || waiting);
  return {
    fetchedAt: times.length < statuses.length ? null : (times.sort()[0] ?? null),
    refreshing: statuses.some(({ refreshing }) => refreshing),
    error: errors.length ? [...new Set(errors)].join("; ") : null,
    ...(problems.length
      ? {
          problems: [...new Set(problems)],
          ...(lacked.length ? { lacked: [...new Set(lacked)] } : {}),
          ...(waiting ? { waiting } : {}),
          ...(statuses.every(({ problems, settled }) => !problems || settled) ? { settled: true as const } : {}),
        }
      : {}),
    ...sites(parts),
  };
}
