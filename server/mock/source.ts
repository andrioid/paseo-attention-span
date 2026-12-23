import { tangledSite } from "../tangled/source";
import type { IssueCloseReason, Target } from "../../shared/attention";
import type { ProviderId } from "../../shared/identity";
import { sameName } from "../../shared/names";
import type { IssueField } from "../../shared/setup";
import { SYSTEMS } from "../../shared/systems";
import { bitbucketCloud } from "../bitbucket/source";
import { backOff, WAIT_MS } from "../cli";
import { gitHubOnGh } from "../github/source";
import { gitLabHost } from "../gitlab/source";
import { jiraSite } from "../jira/source";
import type { Change, EndedChange, Hands, HistoryData, Issue, LiveData, Person, ReferencedIssue, Reopening } from "../model";
import { type Adapter, type Changes, otherAccount, type Partly, type Source } from "../source";

// A made-up host of any system, for tests and previews: it answers in Attention Span's own models what a test says it has,
// and runs no CLI. Dressed as a system, it has that system's words, capabilities and lists only, so it can't show what no
// real one could. A tap changes what it has, as a host would, so the next refresh shows it.

// What a host has, as a test says, changed by taps; every refresh finds what's there then.
export interface MockHas {
  // Who's signed in there; null when nobody is, so its adapter doesn't list it.
  login: string | null;
  live: Partial<Omit<LiveData, "viewer">>;
  history: Partial<Omit<HistoryData, "viewer">>;
  // Who has a change or issue now, by its id; one that isn't here is gone, or hidden from me.
  hands: Record<string, Hands>;
  reopenings: Record<string, Reopening>;
  // Issues Wrap up asks about, by key.
  referenced: Record<string, ReferencedIssue>;
  // Lookups that fail, by id or key.
  unreadable: string[];
  // Next up's fields, where the system has them.
  fields: IssueField[];
  // While set, a refresh of that feed fails with these words.
  down: { live?: string; history?: string };
  // Set, it answers whatever's asked next that there were too many requests, and is then asked nothing for this long.
  limited: number | null;
  // Whose account it is by the end of each refresh, where another signs in meanwhile.
  switching: string | null;
}

type Feed = "live" | "history";
// A refresh of a feed, or the lookups of what others did that go with a live one.
type Asked = Feed | "lookups";
// What the next refresh of a feed does besides answering.
interface Once {
  fail?: string;
  partly?: Parameters<Partly>[];
  held?: Promise<void>;
}

export interface MockHost {
  readonly host: string;
  readonly provider: ProviderId;
  readonly source: Source;
  has: MockHas;
  // The next refresh of `feed` fails.
  fail(message?: string, feed?: Feed): void;
  // The next refresh of `feed` answers, but without something, said in a sentence.
  partly(sentence: string, settled?: boolean, feed?: Feed): void;
  // Asks for no requests for `ms` from now on, as after too many, as a refresh or tap would hear it next.
  wait(ms?: number): void;
  // Another account signs in halfway through the next refresh, which is then theirs.
  switchTo(login: string): void;
  // The next refresh of `asked` answers only once the answer is released, or fails if that's what it's told.
  // An answer held is what it had when asked; held lookups stay so until released.
  hold(asked?: Asked): { release(): void; fail(error: Error): void };
}

const none = (): MockHas => ({ login: "me", live: {}, history: {}, hands: {}, reopenings: {}, referenced: {}, unreadable: [], fields: [], down: {}, limited: null, switching: null });

// The real source of the system at `host`, which nothing is asked of: what it can do, and what it says, are the mock's too.
function real(provider: ProviderId, host: string): { adapter: Adapter; source: Source } {
  const silent = (async () => {
    throw new Error("A mock runs no CLI.");
  }) as never;
  const adapter = { github: () => gitHubOnGh(Date.now), gitlab: () => gitLabHost(silent), jira: () => jiraSite(silent), bitbucket: () => bitbucketCloud(silent), tangled: () => tangledSite(silent) }[
    provider
  ]();
  return { adapter, source: adapter.source(host) };
}

const TAPS: (keyof Changes)[] = [
  "updateBranch",
  "merge",
  "close",
  "reopen",
  "claim",
  "unclaim",
  "closeIssue",
  "reopenIssue",
  "setReady",
  "setAutoMerge",
  "react",
  "requestReviewers",
  "reviewerChoices",
  "rerunFailed",
];

const at = (target: Pick<Target, "repo" | "number">) => (of: { repo: string; number: number }) => of.repo === target.repo && of.number === target.number;

// A mock host of `provider` at `host`, on the port's clock, with what `has` says; `settleMs` as its system's unless given.
export function mockHost(provider: ProviderId, host: string, now: () => number, { has = {}, settleMs }: { has?: Partial<MockHas>; settleMs?: number } = {}): MockHost {
  const like = real(provider, host).source;
  const { shows, issues: hasIssues, provider: name } = SYSTEMS[provider];
  const changes = shows === "involved";
  const limits = backOff(name, now);
  const once: Record<Asked, Once> = { live: {}, history: {}, lookups: {} };
  // Closed by a tap, to come back as they were when reopened.
  const closed = new Map<string, Change | Issue>();
  let account: string | null = null;

  const mock: MockHost = {
    host,
    provider,
    source: undefined as never,
    has: { ...none(), ...has },
    fail: (message = `${host} didn't answer.`, feed = "live") => void (once[feed].fail = message),
    partly: (sentence, settled, feed = "live") => void (once[feed].partly ??= []).push([sentence, settled]),
    wait: (ms = WAIT_MS) => void (mock.has.limited = ms),
    switchTo: (login) => void (mock.has.switching = login),
    hold(asked = "live") {
      let release!: () => void;
      let fail!: (error: Error) => void;
      once[asked].held = new Promise<void>((yes, no) => ((release = yes), (fail = no)));
      return { release, fail };
    },
  };

  // Asked of the host: refused while it asked to wait, and answered that there were too many while it says so.
  const asked = async (): Promise<void> => {
    limits.check();
    const { limited } = mock.has;
    if (limited !== null) {
      mock.has.limited = null;
      throw limits.limited(limited);
    }
  };
  const patient =
    <A extends unknown[], R>(does: (...args: A) => Promise<R> | R) =>
    async (...args: A): Promise<R> => {
      await asked();
      return does(...args);
    };
  const me = (): Person => {
    if (!mock.has.login) throw new Error(`Nobody is signed in to ${host}.`);
    return { host, login: mock.has.login, kind: "person" };
  };

  // The next refresh of `feed`, as `once` says, then by whoever's signed in by its end.
  async function refreshed<T>(feed: Feed, heard: Partly, answer: (viewer: Person) => T): Promise<T> {
    await asked();
    const { fail, held, partly = [] } = once[feed];
    once[feed] = {};
    if (fail ?? mock.has.down[feed]) throw new Error(fail ?? mock.has.down[feed]);
    const viewer = me();
    const found = answer(viewer);
    await held;
    const { switching } = mock.has;
    if (switching && !sameName(switching, viewer.login)) {
      Object.assign(mock.has, { login: switching, switching: null });
      throw otherAccount(host);
    }
    for (const one of partly) heard(...one);
    return found;
  }

  // The lists the system has: no changes on one with only issues, and no issues on one without.
  const lists = (data: Partial<Omit<LiveData, "viewer">>): Omit<LiveData, "viewer"> => {
    const { mine = [], reviews = [], mentions = [], involved = [], assigned = [], unclaimed = [], ended = [], endedIssues = [], issues = {}, boardStatuses = {} } = data;
    return {
      ...(changes ? { mine, reviews, mentions, involved, ended } : { mine: [], reviews: [], mentions: [], involved: [], ended: [] }),
      ...(hasIssues || !changes ? { assigned, unclaimed, endedIssues } : { assigned: [], unclaimed: [], endedIssues: [] }),
      issues,
      boardStatuses,
    };
  };

  // What a tap changes: the open change or issue it's on, wherever it's listed.
  const live = () => mock.has.live;
  const changeAt = (target: Target): Change => {
    const found = [...(live().mine ?? []), ...(live().reviews ?? [])].find(at(target));
    if (!found) throw new Error(`${target.repo}#${target.number} isn't open on ${host}.`);
    return found;
  };
  const issueAt = (target: Target): Issue => {
    const found = [...(live().assigned ?? []), ...(live().unclaimed ?? [])].find(at(target));
    if (!found) throw new Error(`${target.repo}#${target.number} isn't an open issue on ${host}.`);
    return found;
  };
  const stamp = () => new Date(now()).toISOString();
  const without = <T extends { repo: string; number: number }>(list: T[] | undefined, target: Target) => (list ?? []).filter((of) => !at(target)(of));
  function end(target: Target, merged: boolean): void {
    const change = changeAt(target);
    closed.set(change.key, change);
    const ended: EndedChange = { ...change, head: change.head, merged, mergedAt: merged ? stamp() : null, closedAt: stamp(), by: me(), assignees: change.assignees };
    mock.has.live = { ...live(), mine: without(live().mine, target), reviews: without(live().reviews, target), ended: [ended, ...(live().ended ?? [])] };
    if (merged) {
      const { key, repo, number, title, url, head, linkedIssues, closing } = change;
      const done = { key, repo, number, title, url, head, mergedAt: stamp(), mergedBy: me(), labels: [], linked: linkedIssues.map(({ key: linked }) => linked), closing };
      mock.has.history = { ...mock.has.history, merged: [done, ...(mock.has.history.merged ?? [])] };
    }
  }
  const edit = (target: Target, fields: Partial<Change>) => {
    const change = changeAt(target);
    Object.assign(change, fields);
  };
  const taps: Changes = {
    updateBranch: async (target) => edit(target, { behindBy: 0 }),
    merge: async (target) => end(target, true),
    close: async (target) => end(target, false),
    async reopen(target) {
      const change = [...closed.values()].find(at(target)) as Change | undefined;
      if (!change) throw new Error(`${target.repo}#${target.number} isn't closed on ${host}.`);
      closed.delete(change.key);
      mock.has.live = { ...live(), mine: [...(live().mine ?? []), change], ended: without(live().ended, target) };
    },
    async claim(target) {
      const issue = issueAt(target);
      mock.has.live = { ...live(), unclaimed: without(live().unclaimed, target), assigned: [...without(live().assigned, target), issue] };
    },
    async unclaim(target) {
      // Nobody's, it's there for anyone to pick up.
      const issue = issueAt(target);
      mock.has.live = { ...live(), assigned: without(live().assigned, target), unclaimed: [...without(live().unclaimed, target), issue] };
    },
    async closeIssue(target, reason: IssueCloseReason | undefined) {
      const issue = issueAt(target);
      closed.set(issue.key, issue);
      const { key, repo, number, title, url } = issue;
      mock.has.live = {
        ...live(),
        assigned: without(live().assigned, target),
        unclaimed: without(live().unclaimed, target),
        endedIssues: [{ key, repo, number, title, url, id: issue.id ?? key, closedAt: stamp(), by: me(), ...(reason ? { reason } : {}) }, ...(live().endedIssues ?? [])],
      };
      const done = { key, repo, number, title, url, closedAt: stamp(), notPlanned: reason === "not_planned", closedBy: me(), labels: issue.labels };
      mock.has.history = { ...mock.has.history, closed: [done, ...(mock.has.history.closed ?? [])] };
    },
    async reopenIssue(target) {
      const issue = [...closed.values()].find(at(target)) as Issue | undefined;
      if (!issue) throw new Error(`${target.repo}#${target.number} isn't closed on ${host}.`);
      closed.delete(issue.key);
      mock.has.live = { ...live(), assigned: [...(live().assigned ?? []), issue], endedIssues: without(live().endedIssues, target) };
      mock.has.history = { ...mock.has.history, closed: without(mock.has.history.closed, target) };
    },
    setReady: async (target, ready) => edit(target, { draft: !ready }),
    setAutoMerge: async (target, on) => edit(target, { autoMerge: on }),
    async react(subjectIds, on) {
      const conversations = [...(live().mentions ?? []), ...(live().involved ?? [])];
      for (const message of [...conversations.flatMap(({ opening, comments }) => [opening, ...comments]), ...[...(live().mine ?? []), ...(live().reviews ?? [])].flatMap(({ comments }) => comments)])
        if (message.id && subjectIds.includes(message.id)) message.reacted = on;
    },
    async requestReviewers(target, reviewers, on) {
      const change = changeAt(target);
      const asked = change.requested.filter((who) => !who || !reviewers.some((login) => sameName(login, who.login)));
      change.requested = on ? [...asked, ...reviewers.map((login): Person => ({ host, login, kind: "person" }))] : asked;
    },
    reviewerChoices: async (_target, recent) => ({ suggested: [], recent, teams: [] }),
    rerunFailed: async (target) => edit(target, { checks: "pending" }),
  };

  // Of a lookup by ids, what's there; what can't be read is missed, and what isn't there is gone.
  const lookup = async <T>(ids: string[], missed: (id: string) => void, found: Record<string, T>): Promise<Map<string, T | null>> => {
    await once.lookups.held;
    const unreadable = ids.filter((id) => mock.has.unreadable.includes(id));
    unreadable.forEach(missed);
    if (mock.has.switching) throw otherAccount(host);
    return new Map(ids.filter((id) => !unreadable.includes(id)).map((id) => [id, found[id] ?? null]));
  };

  // A tap is made as whoever's signed in: signed out it fails, and as another account than whose the cards are it changes
  // nothing, where its system says who it's made as [PRIV-01, SAFE-01]; dressed as one that doesn't, it's that account's.
  const asMe = (does: (...args: unknown[]) => Promise<unknown>) =>
    patient(async (...args: unknown[]) => {
      const { login } = me();
      if (!like.tapsAsWhoever && account && !sameName(login, account)) throw otherAccount(host);
      return does(...args);
    });
  // Only the changes its system can make.
  const made = Object.fromEntries(TAPS.filter((method) => like[method]).map((method) => [method, asMe(taps[method] as (...args: unknown[]) => Promise<unknown>)]));
  const source: Source = {
    ...made,
    host,
    provider,
    cli: like.cli,
    settleMs: settleMs ?? like.settleMs,
    ...(like.covers ? { covers: true } : {}),
    ...(like.followsUpdates ? { followsUpdates: true } : {}),
    cardsOf: (login) => void (account = login),
    live: ({ partly }) => refreshed("live", partly, (viewer) => ({ data: { viewer, ...lists(structuredClone(mock.has.live)) } })),
    hands: patient(async (ids, missed) => lookup(ids, missed, mock.has.hands)),
    reopenings: patient(async (ids, missed) => lookup(ids, missed, mock.has.reopenings)),
    async history(_config, _now, _timeZone, partly) {
      const { merged = [], reviewed = [], closed: done = [], referenced = {} } = structuredClone(mock.has.history);
      return refreshed("history", partly, (viewer): HistoryData => ({
        viewer,
        merged: changes ? merged : [],
        reviewed: changes ? reviewed : [],
        closed: hasIssues || !changes ? done : [],
        referenced,
      }));
    },
    issues: patient(async (refs) => Object.fromEntries(refs.flatMap(({ repo, number }) => Object.entries(mock.has.referenced).filter(([, issue]) => issue.repo === repo && issue.number === number)))),
    itemDetails: patient(async () => ({ linked: [], failing: [] })),
    // Only where it has changes, as a system of issues has no code.
    defaultBranch: patient(async () => (changes ? "main" : null)),
    sessionContext: patient(async (_kind, { url }) => ({ provider, url, first: [`It's on a made-up ${name} at ${host}.`] })),
    async cliStatus() {
      const login = mock.has.login;
      return login ? { found: true, login, error: null } : { found: true, login: null, error: `${like.cli.name} isn't signed in to ${host}${account ? ` (it was as ${account})` : ""}.` };
    },
    ...(like.myOrgs ? { myOrgs: patient(async () => []) } : {}),
    ...(like.findProjects ? { findProjects: patient(async () => []) } : {}),
    ...(like.checkCoverage ? { checkCoverage: patient(async (_kind, input) => ({ name: input.trim(), error: null })) } : {}),
    ...(like.projectsAccess ? { projectsAccess: async () => ({ state: "on" as const, token: "gh" as const }) } : {}),
    ...(like.issueFields ? { issueFields: patient(async () => mock.has.fields) } : {}),
  };
  return Object.assign(mock, { source });
}

export interface MockAdapter extends Adapter {
  // The mock at a host, made as `make` says where there's none yet.
  at(host: string): MockHost;
  // Whether it can tell where it's signed in: it fails to, or never answers.
  unsure: "fails" | "hangs" | null;
}

// An adapter of mock hosts of one system, listing those someone's signed in to each time it's asked. One asked for that
// isn't there yet is made by `make`: empty, with nobody signed in, unless that says otherwise. Dressed as GitHub, it's
// always listed, as GitHub is.
export function mockAdapter(provider: ProviderId, now: () => number, { hosts = [], make }: { hosts?: MockHost[]; make?: (host: string) => MockHost } = {}): MockAdapter {
  const made = new Map(hosts.map((mock) => [mock.host, mock]));
  const at = (host: string) => made.get(host) ?? made.set(host, make?.(host) ?? mockHost(provider, host, now, { has: { login: null } })).get(host)!;
  const { always } = real(provider, hosts[0]?.host ?? "").adapter;
  const adapter: MockAdapter = {
    provider,
    ...(always ? { always } : {}),
    unsure: null,
    at,
    source: (host) => at(host).source,
    async hosts() {
      if (adapter.unsure === "hangs") return new Promise<never>(() => {});
      if (adapter.unsure === "fails") throw new Error(`${SYSTEMS[provider].provider} couldn't tell where it's signed in.`);
      return [...made.values()].filter((mock) => mock.has.login || always?.includes(mock.host)).map((mock) => mock.host);
    },
  };
  return adapter;
}
