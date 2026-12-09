import { ACTION_NEEDS, type ActionId, type Attention, baseItem, type CloseAsk, type FeedId, type FeedStatus, type Item, memberKeys } from "../shared/attention";
import type { AttentionConfig } from "../shared/config";
import { hostOfKey, parseKey } from "../shared/identity";
import { rememberGroups } from "../shared/wrap-up";
import { cantTellMerge, named, sameName } from "../shared/names";
import { acknowledge, changeCandidates, type ChangeLedger, EMPTY_LEDGER, nextLedger, ownClosed, reopenCandidates, withGotIt } from "./changes";
import { classify, classifyCloseAsks, classifyHistory } from "./classify";
import type { Change as ChangeFacts, LiveData, Person } from "./model";
import type { Port } from "./port";
import { historySince } from "./time-zone";
import { canDo, OtherAccount, type Partly, type Source, Waiting } from "./source";
import { SourceState } from "./store";
import { applyPending, doneItem, type Effect, type Facts, GIVE_UP_MS, isPending, onEveryChange, type Pending, takenOff } from "./view";

// History changes only when I finish something, so it's fetched daily, on ⟳ in its tab and after a merge.
const HISTORY_MAX_AGE_SECONDS = 24 * 60 * 60;
// A failed refresh is retried at most this often, except on ⟳.
const RETRY_MS = 5 * 60_000;
// How long a dismissed change no answer lists is remembered.
const FORGET_DISMISSED_MS = 24 * 60 * 60_000;
// So is a partly updated History, this many times; then it waits for its day, as a lasting problem mustn't fetch it for ever
// [GH-01].
const HISTORY_RETRIES = 3;
// Besides its schedule, the live feed is refreshed after a turn in one of my items' sessions, while my CI runs and when the
// screen opens on an old one; those extra refreshes share one budget, at most one this often [FRESH-01, FRESH-04, GH-01].
const EXTRA_GAP_MS = 5 * 60_000;
// While checks run on a PR of mine, the live feed is fetched again this long after the last fetch [FRESH-01].
const CHECKS_MS = 5 * 60_000;
// Opening the screen fetches a live feed older than this [FRESH-01].
const OPENED_MAX_AGE_MS = 5 * 60_000;

// As often as that in a row, a provider that wants to be asked nothing for a while is asked as soon as it may be.
const WAITS = 3;

// What a refresh goes without, as it's said: in doubt if any of the same words is.
function hearing() {
  const heard = new Map<string, boolean>();
  const partly: Partly = (text, settled = false) => void heard.set(text, settled && heard.get(text) !== false);
  const went = () => (heard.size ? { partly: [...heard].map(([text, settled]) => ({ text, settled })) } : {});
  return { partly, went };
}

// Why an extra live refresh is wanted, and from when on a refresh would do.
type Want = { why: "turn" | "checks" | "opened"; at: number };

// An action that shows what's fetched after it waits no longer than this for that.
const FETCHED_MS = 10_000;

// What a change does to the lists: an effect, Finished (merged or closed, so off the lists and maybe into History), only what's
// fetched after it, whether it worked or not, or nothing.
export type Change = Effect | { kind: "finished"; notPlanned?: boolean } | { kind: "fetched" } | null;

interface Feed {
  inFlight: Promise<void> | null;
  // A fetch queued to start once the one in flight is done, for callers that need data from after now.
  next: Promise<void> | null;
  lastAttemptAt: number;
  error: string | null;
  // Why it failed last, as the provider wants to be asked nothing for a while, when it's refreshed again, and how often in a row
  // it was asked and said so.
  waiting: Waiting | null;
  wait: { at: number; cancel: () => void } | null;
  waits: number;
}

// What a source's feeds need of the service they're in.
export interface Service {
  port: Port;
  config(): AttentionConfig;
  timeZone(): string;
  reloadConfig(): Promise<void>;
  // My Paseo projects' repositories on this host [NXT-08].
  projectRepos(host: string): Promise<string[]>;
  // Called as a change is made, before anything can answer with it [FRESH-04].
  changed(): void;
  // Saves the state, which counts as a change.
  save(): Promise<void>;
  // Every source's cards, as they're grouped across them.
  grouped(): Item[];
  // A fetch failed, maybe because I'm signed out there.
  failed(): void;
}

// What a source has to show: its feeds with what I just did on top.
export interface Shown {
  attention: Attention | null;
  history: Item[];
  closeAsks: CloseAsk[];
  pending: number;
}

// One source's feeds, pending changes, notes and extra refreshes [FRESH-01, PRIV-01]. Nothing here reads or writes another
// source's, so one that fails, answers late or lists nothing leaves the others as they are.
export class SourceFeeds {
  state: SourceState = SourceState.parse({});
  // Merged PRs of mine a History fetch was asked for, once each, so a search slow to show one doesn't fetch on every refresh.
  private historyAskedFor = new Set<string>();
  private feeds: Record<FeedId, Feed> = {
    live: { inFlight: null, next: null, lastAttemptAt: 0, error: null, waiting: null, wait: null, waits: 0 },
    history: { inFlight: null, next: null, lastAttemptAt: 0, error: null, waiting: null, wait: null, waits: 0 },
  };
  private followUps: Partial<Record<FeedId, () => void>> = {};
  // Extra live refreshes still wanted, the one waiting for its time, and when the last one began [FRESH-01, FRESH-04].
  private wants: Want[] = [];
  private extra: { at: number; cancel: () => void } | null = null;
  // The next time a change stops being shown on its own, which nothing else would tell the view [FRESH-02, FRESH-04].
  private expiry: (() => void) | null = null;
  // The live answer the cards were last sorted from, kept to sort them again after a tap; not saved [FRESH-04].
  private found: { data: LiveData; now: Date } | null = null;
  private lastExtraAt = -Infinity;
  // How often the account changed, so a fetch knows whether it did while it ran.
  private accounts = 0;
  private accountChangedAt = -Infinity;
  // Fetches of History since its last scheduled one. Not saved: a restart allows as many again.
  private historyTries = 0;
  // Not listed any more: nothing is fetched or planned from here on, and an answer still on its way changes nothing.
  private stopped = false;

  constructor(
    readonly source: Source,
    private readonly service: Service,
  ) {}

  get host(): string {
    return this.source.host;
  }

  private now(): number {
    return this.service.port.now();
  }

  stop(): void {
    this.stopped = true;
    for (const cancel of Object.values(this.followUps)) cancel();
    for (const feed of Object.values(this.feeds)) feed.wait?.cancel();
    this.extra?.cancel();
    this.extra = null;
    this.expiry?.();
    this.expiry = null;
  }

  // A change GitHub never confirmed stops being shown 10 minutes after it was made; the view changes then, with no fetch or
  // tap to say so, so it's told then [FRESH-02, FRESH-04]. One timer, for the next one due.
  expireLater(): void {
    this.expiry?.();
    this.expiry = null;
    if (this.stopped) return;
    const now = this.now();
    const due = Object.values(this.state.pending)
      .map(({ at }) => new Date(at).getTime() + GIVE_UP_MS)
      .filter((at) => at > now);
    if (!due.length) return;
    this.expiry = this.service.port.setTimer(
      () => {
        this.expiry = null;
        this.service.changed();
        this.expireLater();
      },
      Math.min(...due) - now,
    );
  }

  // ---- Refreshes ----

  // Concurrent callers share one refresh per feed. `fresh` won't share one that began before the call, which can't show a change just made.
  refresh(id: FeedId, fresh = false): Promise<void> {
    const feed = this.feeds[id];
    if (fresh && feed.inFlight) {
      feed.next ??= feed.inFlight.catch(() => {}).then(() => ((feed.next = null), this.refresh(id)));
      return feed.next;
    }
    // Starting and ending change what the view says is refreshing [FRESH-04].
    if (!feed.inFlight) this.service.changed();
    feed.inFlight ??= this.fetch(id).finally(() => ((feed.inFlight = null), this.service.changed()));
    return feed.inFlight;
  }

  refreshStale(): Promise<unknown> {
    const stale = (["live", "history"] as const).filter((id) => this.isStale(id));
    return Promise.all(stale.map((id) => this.refresh(id).catch(() => {})));
  }

  // The schedule's refresh: the live feed, and History once it's old.
  tick(): void {
    void this.refresh("live").catch(() => {});
    if (this.isStale("history")) void this.refresh("history").catch(() => {});
  }

  // Feeds older than their schedule refresh as ever; a live feed only a few minutes old takes an extra refresh.
  opened(): void {
    void this.refreshStale();
    const fetchedAt = this.state.live ? Date.parse(this.state.live.fetchedAt) : 0;
    if (!this.feeds.live.inFlight && this.now() - fetchedAt >= OPENED_MAX_AGE_MS) this.want("opened", this.now());
  }

  // While checks run on a PR of mine, the live feed is fetched again a few minutes after the last fetch; once none run, it
  // stops [FRESH-01]. A failed fetch keeps the last answer, so it's tried again as often, as a failure is anyway.
  followChecks(): void {
    this.wants = this.wants.filter((want) => want.why !== "checks");
    const live = this.state.live;
    if (live?.attention.checksRunning) this.want("checks", Math.max(Date.parse(live.fetchedAt), this.feeds.live.lastAttemptAt) + CHECKS_MS);
    else this.planExtra();
  }

  // An extra refresh already planned, for `at` or later, meets what's wanted then.
  extraBy(at: number): boolean {
    return !!this.extra && this.extra.at >= at;
  }

  want(why: Want["why"], at: number): void {
    if (!this.service.port.backgroundRefreshes) return;
    this.wants.push({ why, at });
    this.planExtra();
  }

  // The next extra refresh: when the earliest want is due, but never within EXTRA_GAP_MS of the last one, which it waits
  // for; every want due by then is met by it [FRESH-01, GH-01]. One due now starts now, so the view answered says it runs.
  private planExtra(): void {
    this.extra?.cancel();
    this.extra = null;
    if (this.stopped) return;
    const now = this.now();
    if (this.wants.length) {
      const at = Math.max(Math.min(...this.wants.map((want) => want.at)), this.lastExtraAt + EXTRA_GAP_MS);
      if (at <= now) return this.runExtra();
      this.extra = { at, cancel: this.service.port.setTimer(() => this.runExtra(), at - now) };
    }
    this.service.changed(); // the view says when it's due
  }

  private runExtra(): void {
    this.extra = null;
    this.lastExtraAt = this.now();
    void this.refresh("live", true).catch(() => {});
  }

  // One fetch once the source has caught up with the latest change, which ends what's pending.
  private followUp(id: FeedId): void {
    if (this.stopped || !this.service.port.backgroundRefreshes) return;
    this.followUps[id]?.();
    this.followUps[id] = this.service.port.setTimer(() => void this.refresh(id, true).catch(() => {}), this.source.settleMs);
  }

  // Older than the feed's schedule, or a partial History, and not tried within the last few minutes.
  private isStale(id: FeedId): boolean {
    const partial = id === "history" && !!this.state.history?.partly && this.historyTries < HISTORY_RETRIES;
    return (partial || this.isOld(id)) && this.now() - this.feeds[id].lastAttemptAt >= RETRY_MS;
  }

  private isOld(id: FeedId): boolean {
    const maxAgeSeconds = id === "live" ? this.service.config().refreshMinutes * 60 : HISTORY_MAX_AGE_SECONDS;
    const fetchedAt = this.state[id]?.fetchedAt;
    return !fetchedAt || this.now() - new Date(fetchedAt).getTime() >= maxAgeSeconds * 1000;
  }

  private async fetch(id: FeedId): Promise<void> {
    const feed = this.feeds[id];
    feed.lastAttemptAt = this.now();
    if (id === "history") this.historyTries = this.isOld(id) ? 0 : this.historyTries + 1;
    // Any live refresh begun now meets what was wanted by now, scheduled, ⟳ or extra; the rest wait on.
    if (id === "live" && this.wants.some((want) => want.at <= feed.lastAttemptAt)) {
      this.wants = this.wants.filter((want) => want.at > feed.lastAttemptAt);
      this.planExtra();
    }
    try {
      await this.service.reloadConfig();
      if (this.stopped) return; // gone since it was asked for, or switched off just now
      const now = new Date(this.now());
      if (id === "live") await this.fetchLive(now);
      else await this.fetchHistory(now);
      feed.wait?.cancel();
      Object.assign(feed, { error: null, waiting: null, wait: null, waits: 0 });
      await this.service.save();
    } catch (error) {
      // A CLI may say more than a line; the log has it all.
      const { message } = error as Error;
      const before = feed.error;
      const stillWaits = !!feed.waiting && error instanceof Waiting;
      feed.error = message.trim().split("\n")[0].slice(0, 200);
      if (error instanceof Waiting) this.waitFor(feed, id, error);
      else Object.assign(feed, { waiting: null, waits: 0 });
      this.service.changed();
      this.service.failed();
      if (feed.error !== before && !stillWaits) console.error(`Attention Span ${id} refresh of ${this.host} failed:`, message);
      throw error;
    } finally {
      if (id === "live") this.followChecks();
    }
  }

  // Refreshed again once its provider may be asked, a few times in a row; then its schedule does it. Asked sooner, nothing is
  // sent, which is none of them.
  private waitFor(feed: Feed, id: FeedId, waiting: Waiting): void {
    feed.waiting = waiting;
    if (waiting.sent) feed.waits += 1;
    feed.wait?.cancel();
    feed.wait = null;
    if (this.stopped || !this.service.port.backgroundRefreshes || feed.waits > WAITS) return;
    const at = Math.max(waiting.until, this.now());
    const again = () => ((feed.wait = null), void this.refresh(id).catch(() => {}));
    feed.wait = { at, cancel: this.service.port.setTimer(again, at - this.now()) };
  }

  private async fetchLive(now: Date): Promise<void> {
    const { accounts } = this;
    const { partly, went } = hearing();
    const projectRepos = await this.service.projectRepos(this.host);
    const found = await this.source.live({ config: this.service.config(), now, projectRepos, login: this.state.account ?? null, partly });
    const { login } = found.data.viewer;
    if (!this.from(login, "live", accounts)) return;
    const changes = await this.nextChanges(found.data, now, partly);
    if (!this.from(login, "live", accounts)) return;
    this.state.changes = changes;
    const askOff = await this.askOff(partly, now);
    if (!this.from(login, "live", accounts)) return;
    const finished = ownClosed(found.data);
    const untold: string[] = [];
    const data = this.withPushes(found.data, now);
    const attention: Attention = {
      ...classify({ data, config: this.service.config(), now, untold: (key) => untold.push(key) }),
      ...(found.unclaimedFrom ? { unclaimedFrom: found.unclaimedFrom } : {}),
      ...(finished.length ? { ownClosed: finished } : {}),
      ...(askOff.length ? { askOff } : {}),
    };
    this.found = { data, now };
    // Only where Merge is offered at all.
    if (untold.length && canDo(this.source, "merge")) partly(cantTellMerge(untold));
    this.fetched({ live: { fetchedAt: now.toISOString(), attention, ...went() } });
    // With the issues leading them from elsewhere, under every member, wherever it's from: the source that answers last knows
    // the group, and another's change may merge before that one is asked again.
    const across = this.service.grouped().filter((item) => memberKeys(item).some((key) => hostOfKey(key) === this.host) && memberKeys(item).some((key) => hostOfKey(key) !== this.host));
    this.state.groups = rememberGroups(this.state.groups, [...attention.items, ...across], now, this.keepDays);
    this.followMerges();
  }

  // How long what isn't listed any more is remembered: long enough for History.
  private get keepDays(): number {
    const { mentionDays, historyWeeks } = this.service.config();
    return Math.max(mentionDays, historyWeeks * 7 + 7);
  }

  // When each open change was pushed, where the source doesn't know: its last commit's date or when its head was first seen
  // to have changed, whichever is later, as an amend or a rebase can keep the commit's date [PRS-02]. One not listed for
  // a while is remembered too, as it may come back with another head.
  private withPushes(data: LiveData, now: Date): LiveData {
    const { heads = {} } = this.state;
    const at = now.toISOString();
    const since = new Date(now.getTime() - this.keepDays * 86_400_000).toISOString();
    const seen: typeof heads = Object.fromEntries(
      Object.entries(heads)
        .map(([key, head]) => [key, { at, ...head }] as const)
        .filter(([, head]) => head.at >= since),
    );
    const withPush = (change: ChangeFacts): ChangeFacts => {
      if (change.pushedAt) return (delete seen[change.key], change);
      const { key, headCommit: head, lastCommitAt = "", mergeError, ...rest } = change;
      const before = heads[key];
      const moved = !!before && before.head !== head;
      const pushedAt = moved ? at : before?.pushedAt;
      // What went wrong at an earlier head isn't this one's, unless it's said anew.
      const old = mergeError && !change.rebasing && mergeError === (moved ? before.error : before?.old) ? mergeError : undefined;
      seen[key] = { head, pushedAt, at, ...(mergeError ? { error: mergeError } : {}), ...(old ? { old } : {}) };
      const known = old ? { ...rest, key, headCommit: head, lastCommitAt: change.lastCommitAt } : change;
      return pushedAt && pushedAt > lastCommitAt ? { ...known, pushedAt } : known;
    };
    const { mine, reviews } = data;
    const pushed = { ...data, mine: mine.map(withPush), reviews: reviews.map(withPush) };
    this.state.heads = Object.keys(seen).length ? seen : undefined;
    return pushed;
  }

  // The ledger after what others did to my work since the last refresh [HIS-07]. Only PRs whose hands changed, issues that
  // left my assigned list and closed PRs that left theirs are looked up, as an item missing from a list proves nothing; the
  // two lookups run together [GH-01]. Kept long enough for History.
  private async nextChanges(data: LiveData, now: Date, partly: Partly): Promise<ChangeLedger> {
    const ledger = this.state.changes;
    const { mentionDays } = this.service.config();
    const unseen: string[] = [];
    const missed = (id: string) => void unseen.push([...data.mine, ...data.ended].find((of) => of.id === id)?.key ?? ledger.tracked[id]?.key ?? ledger.assigned?.[id] ?? id);
    const [lookups, reopens] = await Promise.all([
      this.source.hands?.(changeCandidates(ledger, data), missed) ?? new Map(),
      this.source.reopenings?.(reopenCandidates(ledger, data), missed) ?? new Map(),
    ]);
    if (unseen.length) partly(`Couldn't tell what others did to it: ${named(unseen)}.`);
    // A Got it tapped, or an archive acknowledging, while the lookups ran still counts, and decides too, so a handover
    // cleared meanwhile survives its work coming back.
    const { gotIt } = this.state.changes;
    const next = withGotIt(nextLedger({ ...ledger, gotIt }, data, lookups, now, mentionDays, this.keepDays, reopens), gotIt);
    return this.service.port.ledger?.(next, now, this.host) ?? next;
  }

  // History, the issues to ask about closing, and which issues my merged PRs refer to were found open [ATT-24].
  private async fetchHistory(now: Date): Promise<void> {
    const { accounts } = this;
    const { partly, went } = hearing();
    const data = await this.source.history(this.service.config(), now, this.service.timeZone(), partly);
    if (!this.from(data.viewer?.login, "history", accounts)) return;
    const items = classifyHistory(data);
    const asks = classifyCloseAsks(data);
    this.fetched({ history: { fetchedAt: now.toISOString(), items, asks, ...went() } });
    // What it finds open, with no PR open for it, asks again though a live refresh begun before found it closed; one begun
    // since is newer, whichever ends last (askOff) [ATT-24].
    const { live } = this.state;
    if (live?.attention.askOff && live.fetchedAt <= now.toISOString()) {
      const asking = new Set(asks.map((ask) => ask.key.toLowerCase()));
      const askOff = live.attention.askOff.filter((key) => !asking.has(key.toLowerCase()));
      const { askOff: _, ...attention } = live.attention;
      this.state.live = { ...live, attention: askOff.length ? { ...attention, askOff } : attention };
    }
    // Keep open, and an issue closed when asked, last as long as History's weeks: an ask missing from one fetch, while
    // someone's PR is open or a lookup failed, may come back. A closed one History lists itself needs no keeping [ATT-24].
    const since = historySince(now, this.service.config().historyWeeks, this.service.timeZone());
    for (const [key, mergedAt] of Object.entries(this.state.keptOpen)) if (mergedAt < since) delete this.state.keptOpen[key];
    const listed = new Set(items.map((item) => item.key));
    // Reopened there, it's open again: only a lookup that answered says so, so a failed one keeps it.
    const open = new Set(Object.entries(data.referenced).flatMap(([key, issue]) => (issue.open ? [key] : [])));
    for (const [key, item] of Object.entries(this.state.closedAsks)) if (listed.has(key) || open.has(key) || (item.closedAt ?? "") < since) delete this.state.closedAsks[key];
  }

  // Whether an answer is the current account's, taking the account from it. Another account's first answer drops what's from
  // the last one's: cached feeds, pending changes, notes and the closed issues History stands in for. Dismissals, Keep open
  // and the groups sessions are found by stay. The other feed is fetched again; an answer asked for before the change, when
  // it was the other account's or doesn't say, is dropped.
  private from(login: string | undefined, id: FeedId, accounts: number): boolean {
    if (this.stopped) return false;
    const { account } = this.state;
    if (accounts !== this.accounts) return sameName(login, account);
    if (!login) return true;
    this.state.account = login;
    this.source.cardsOf?.(login);
    if (!account || sameName(login, account)) return true;
    this.accounts += 1;
    for (const entry of Object.values(this.state.dismissed)) entry.account ??= account;
    Object.assign(this.state, { live: null, history: null, pending: {}, changes: EMPTY_LEDGER, closedAsks: {}, heads: undefined } satisfies Partial<SourceState>);
    this.found = null;
    this.historyAskedFor.clear();
    this.service.changed();
    // Once in a while: two feeds that never agree on who I am mustn't fetch each other for ever. The schedule does it then.
    const often = this.now() - this.accountChangedAt < RETRY_MS;
    this.accountChangedAt = this.now();
    if (!often) void this.refresh(id === "live" ? "history" : "live", true).catch(() => {});
    return true;
  }

  // Takes a feed that was fetched, and forgets what it settles.
  private fetched(feed: Pick<SourceState, "live"> | Pick<SourceState, "history">): void {
    Object.assign(this.state, feed);
    const items = this.items();
    this.state.dismissed = onEveryChange(this.state.dismissed, items);
    // Dismissals of changes on no card any more, whatever led them, once they've been left out a day: one answer may leave out
    // what the next has again. Only while neither feed went without anything is one forgotten; what's another account's comes back with it [ATT-08].
    const now = this.now();
    const keys = new Set(items.flatMap(memberKeys));
    const whole = !this.state.live?.partly?.length && !this.state.history?.partly?.length;
    for (const [key, entry] of Object.entries(this.state.dismissed)) {
      if (keys.has(key)) delete entry.left;
      else if (entry.account && !sameName(entry.account, this.state.account)) continue;
      else if (!entry.left) entry.left = new Date(now).toISOString();
      else if (whole && now - Date.parse(entry.left) >= FORGET_DISMISSED_MS) delete this.state.dismissed[key];
    }
    // And changes the source now shows for itself.
    for (const [key, pending] of Object.entries(this.state.pending)) if (!this.waits(pending, now)) delete this.state.pending[key];
  }

  // History is fetched daily, so the issues it asks about are looked up again with each live refresh: one closed since,
  // or with anyone's PR open for it, stops asking until History says otherwise [ATT-24, GH-01]. One that can't be looked
  // up keeps asking.
  private async askOff(partly: Partly, now: Date): Promise<string[]> {
    const { asks } = this;
    if (asks.length === 0 || !this.source.issues) return [];
    const found = await this.source
      .issues(
        asks.map((ask) => ({ repo: ask.repo, number: ask.number })),
        partly,
      )
      .catch((error) => {
        if (error instanceof OtherAccount || error instanceof Waiting) throw error;
        partly("Couldn't check the issues Wrap up asks to close.");
        return {};
      });
    // What a History fetch begun since found open still asks, whichever ends last.
    const { history } = this.state;
    const newer = history && history.fetchedAt > now.toISOString() ? new Set(history.asks.map((ask) => ask.key.toLowerCase())) : new Set<string>();
    return asks
      .filter((ask) => {
        const issue = Object.entries(found).find(([key]) => key.toLowerCase() === ask.key.toLowerCase())?.[1];
        return issue && (!issue.open || issue.openChange) && !newer.has(ask.key.toLowerCase());
      })
      .map((ask) => ask.key);
  }

  // A PR of mine the live feed saw merged, which History doesn't list yet, perhaps merged outside Attention Span: History is
  // fetched once its search has caught up, once per PR [FRESH-03]. Until then the live feed's own entry stands in (ownClosed).
  private followMerges(): void {
    const listed = new Set((this.state.history?.items ?? []).flatMap((item) => [item.key, ...item.children.map((child) => child.key)]).map((key) => key.toLowerCase()));
    const merged = (this.state.live?.attention.ownClosed ?? []).filter((item) => !item.closedUnmerged).map((item) => item.key.toLowerCase());
    // Kept only while the live feed still lists them, so the record stays as small as its recent closes.
    this.historyAskedFor = new Set(merged.filter((key) => this.historyAskedFor.has(key)));
    const unseen = merged.filter((key) => !listed.has(key) && !this.historyAskedFor.has(key));
    if (unseen.length === 0) return;
    for (const key of unseen) this.historyAskedFor.add(key);
    this.followUp("history");
  }

  // ---- What I do ----

  keepOpen(key: string, on: boolean): void {
    const ask = this.state.history?.asks.find((candidate) => candidate.key === key);
    if (on && ask) this.state.keptOpen[key] = ask.mergedAt;
    if (!on) delete this.state.keptOpen[key];
  }

  // Clears notes, or brings them back; ids that aren't this ledger's are left out [HIS-07].
  gotIt(ids: string[], on: boolean): void {
    const { changes } = this.state;
    const gotIt = changes.gotIt.filter((other) => !ids.includes(other));
    const known = ids.filter((id) => changes.events.some((event) => event.id === id));
    this.state.changes = { ...changes, gotIt: on ? [...gotIt, ...known] : gotIt };
  }

  acknowledge(keys: string[], upTo?: string): void {
    this.state.changes = acknowledge(this.state.changes, keys, upTo);
  }

  // A change from one tap [SAFE-01], to what `key` names, from the card `card`. GitHub's search, say, takes seconds to show it,
  // so its effect shows until a fetch can [FRESH-02]; no change (Undo) clears it.
  async act(key: string, card: string, work: () => Promise<void>, change: Change): Promise<void> {
    const { accounts } = this;
    const fetched = change?.kind === "fetched";
    if (this.state.account) this.source.cardsOf?.(this.state.account); // as saved, before any fetch
    let done = false;
    try {
      await work();
    } catch (error) {
      // Answered for another account, whose lists take the place of these cards.
      const other = error instanceof OtherAccount;
      if (fetched || other) await this.fetchNow();
      done = other && error.done;
      if (!done) throw error;
    }
    // Another account's state by now, or the host is gone: only a fetch may show or clear anything [PRIV-01].
    if (done || this.stopped || accounts !== this.accounts) {
      this.followUp("live");
      this.followUp("history");
      // These cards are still here, so nothing else shows that it was.
      if (done && !this.stopped && accounts === this.accounts) {
        this.state.pending[key] = { at: new Date(this.now()).toISOString(), card, effect: { kind: "chip", chip: { text: "done as another account", tone: "warn" } } };
        await this.service.save();
        this.expireLater();
      }
      return;
    }
    const before = this.state.pending[key];
    const wasClosed = key in this.state.closedAsks;
    const at = new Date(this.now()).toISOString();
    // Another tap on a change before a fetch showed what an earlier one changed on it keeps that, and adds to it: a chip of its
    // own, or more changed; Undo of a chip leaves the earlier changes.
    const earlier = before?.effect.kind === "facts" && this.waits(before, this.now()) ? before.effect.facts : [];
    const further = (effect: Effect): Effect => {
      if (effect.kind === "facts") return { ...effect, facts: [...earlier, ...effect.facts] };
      if (!earlier.length) return effect;
      return effect.kind === "chip" ? { kind: "facts", facts: earlier, chip: effect.chip } : effect;
    };
    if (change && change.kind !== "fetched") this.state.pending[key] = { at, card, effect: change.kind === "finished" ? this.finished(key, card, at, change.notPlanned) : further(change) };
    else if (!change && earlier.length) this.state.pending[key] = { at, card, effect: { kind: "facts", facts: earlier } };
    else if (!change) delete this.state.pending[key];
    // History's search only finds closed issues assigned to me, so one Wrap up asked to close is kept here, its merged PRs
    // under it, for its week and its sessions' row; Undo forgets it [ATT-24, HIS-01].
    const effect = this.state.pending[key]?.effect;
    if (effect?.kind === "done" && this.state.history?.asks.some((ask) => ask.key === effect.item.key)) this.state.closedAsks[effect.item.key] = effect.item;
    else if (!change) delete this.state.closedAsks[key];
    await this.service.save();
    this.expireLater();
    // Undo of a close brings back its ask once History is fetched, even after the close stopped pending [ATT-24].
    const history = change?.kind === "finished" || before?.effect.kind === "done" || (!change && wasClosed);
    if (fetched) await this.fetchNow();
    this.followUp("live");
    if (history) this.followUp("history");
  }

  private async fetchNow(): Promise<void> {
    if (this.stopped || !this.service.port.backgroundRefreshes) return;
    let cancel = () => {};
    await Promise.race([this.refresh("live", true).catch(() => {}), new Promise<void>((resolve) => (cancel = this.service.port.setTimer(resolve, FETCHED_MS)))]);
    cancel();
  }

  // Into History if it's mine: a PR in my lists, or an issue assigned to me [HIS-01]. Else just off the lists.
  // Where its card got another leader since the screen showed it, only what it was done to is finished.
  private finished(key: string, card: string, at: string, notPlanned?: boolean): Effect {
    const live = this.state.live?.attention;
    const listed = (of: string) => live?.items.find((item) => item.key === of && memberKeys(item).includes(key));
    const row = live?.items.flatMap(({ children }) => children).find((child) => child.key === key);
    const beneath = row && baseItem({ ...row, section: "done", kind: "pr", repo: parseKey(key)!.repo });
    const source = listed(card) ?? listed(key) ?? beneath ?? live?.assigned.find((issue) => issue.key === key);
    const ask = this.state.history?.asks.find((candidate) => candidate.key === (source?.key ?? key));
    // An issue Wrap up asked to close keeps my merged PRs under it, assigned to me or not [ATT-24, HIS-01].
    if (ask) return { kind: "done", item: { ...doneItem(source ?? this.askItem(ask), at, notPlanned), children: notPlanned ? [] : ask.prs } };
    return source ? { kind: "done", item: doneItem(source, at, notPlanned) } : { kind: "gone" };
  }

  // An issue Wrap up asked to close, not in the live feed's lists [ATT-24].
  private askItem(ask: CloseAsk): Item {
    return baseItem({ key: ask.key, section: "done", kind: "issue", repo: ask.repo, number: ask.number, title: ask.title, url: ask.url });
  }

  // ---- What it shows ----

  items(): Item[] {
    return [...(this.state.live?.attention.items ?? []), ...(this.state.history?.items ?? [])];
  }

  // Waits for a fetch of this source, after its own settling time.
  private waits(pending: Pending, now: number): boolean {
    return isPending(pending, { live: this.state.live?.fetchedAt ?? null, history: this.state.history?.fetchedAt ?? null }, now, this.source.settleMs);
  }

  status(id: FeedId, configError: string | null): FeedStatus {
    const { waiting: wait } = this.feeds[id];
    const error = wait?.left(this.now()) ?? this.feeds[id].error ?? configError;
    const partly = this.state[id]?.partly ?? [];
    const lacked = partly.map(({ text }) => text);
    const problems = [...(error ? [error] : []), ...lacked];
    const waiting = !!wait;
    const settled = !error && partly.every((problem) => "settled" in problem && problem.settled);
    return {
      fetchedAt: this.state[id]?.fetchedAt ?? null,
      refreshing: this.feeds[id].inFlight !== null,
      error,
      ...(problems.length ? { problems, ...(error && lacked.length ? { lacked } : {}), ...(waiting ? { waiting } : {}), ...(settled ? { settled } : {}) } : {}),
      ...(wait ? { sites: [{ name: wait.site, until: new Date(wait.until).toISOString() }] } : {}),
    };
  }

  // When its next refresh beside the schedule is due.
  get extraAt(): number {
    return Math.min(this.extra?.at ?? Infinity, this.feeds.live.wait?.at ?? Infinity, this.feeds.history.wait?.at ?? Infinity);
  }

  shown(now: number): Shown {
    const pending = Object.fromEntries(Object.entries(this.state.pending).filter(([, entry]) => this.waits(entry, now)));
    const { attention, history } = applyPending(this.sortedAgain(pending) ?? this.state.live?.attention ?? null, this.historyItems(), pending);
    return { attention: attention && { ...attention, items: attention.items.map((item) => this.supported(item)) }, history, closeAsks: this.closeAsks(pending), pending: Object.keys(pending).length };
  }

  // The live feed's cards sorted again with what taps changed on their changes, where the answer it was made of is at hand
  // [FRESH-04].
  private sortedAgain(pending: Record<string, Pending>): Attention | null {
    const changed = Object.entries(pending).flatMap(([key, { effect }]) => (effect.kind === "facts" ? [[key, effect.facts] as const] : []));
    if (!this.found || changed.length === 0) return null;
    const { data, now } = this.found;
    const facts = new Map(changed);
    const as = (change: ChangeFacts) => {
      const these = facts.get(change.key);
      return these ? these.reduce((so, one) => withFacts(so, one, data.viewer.host), change) : change;
    };
    // Only the cards: what else the cached feed has may have been settled since.
    const live = this.state.live?.attention;
    return live ? { ...live, ...classify({ data: { ...data, mine: data.mine.map(as), reviews: data.reviews.map(as) }, config: this.service.config(), now, untold: () => {} }) } : null;
  }

  // A card with only what can be done here. Left out as it's shown rather than as it's fetched, so that what's supported since
  // is offered at once; and before cards are grouped across sources, as each one's actions are then its own source's.
  private supported(item: Item): Item {
    const offered = (action: ActionId) => {
      const needs = ACTION_NEEDS[action];
      return !needs || canDo(this.source, needs);
    };
    return { ...item, actions: item.actions.filter(offered) };
  }

  // The issues to ask about closing: none where that can't be done.
  private get asks(): CloseAsk[] {
    return canDo(this.source, "closeIssue") ? (this.state.history?.asks ?? []) : [];
  }

  get ledger(): ChangeLedger {
    return this.state.changes;
  }

  // History's asks, less those kept open since their latest merge, and an issue I just closed until History shows it [ATT-24].
  private closeAsks(pending: Record<string, Pending>): CloseAsk[] {
    const off = takenOff(pending);
    return this.asks.filter((ask) => !off.has(ask.key) && !((this.state.keptOpen[ask.key] ?? "") >= ask.mergedAt));
  }

  // History as fetched, with the issues closed when Wrap up asked, which its search can't find, and their PRs under them
  // rather than alone [ATT-24, HIS-01].
  private historyItems(): Item[] {
    const items = this.state.history?.items ?? [];
    const listed = new Set(items.map((item) => item.key));
    const closed = Object.values(this.state.closedAsks).filter((item) => !listed.has(item.key));
    const under = new Set(closed.flatMap((item) => item.children.map((child) => child.key)));
    return [...closed, ...items.filter((item) => !under.has(item.key))];
  }
}

// A change as a tap left it.
function withFacts(change: ChangeFacts, { draft, autoMerge, reviewers }: Facts, host: string): ChangeFacts {
  const named = (who: Person | null) => !!who && !!reviewers?.logins.some((login) => sameName(login, who.login));
  const requested = !reviewers
    ? change.requested
    : reviewers.on
      ? [
          ...change.requested,
          ...reviewers.logins
            .filter((login) => !change.requested.some((who) => who && sameName(login, who.login)))
            .map((login): Person => ({ host, login, ...(login.includes("/") ? { kind: "team" as const } : {}) })),
        ]
      : change.requested.filter((who) => !named(who));
  return { ...change, requested, ...(draft === undefined ? {} : { draft }), ...(autoMerge === undefined ? {} : { autoMerge }) };
}
