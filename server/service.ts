import {
  type AttentionView,
  type DismissTab,
  type FeedId,
  changesOn,
  type FeedStatus,
  type HistoryFilter,
  type Item,
  memberKeys,
  type ProjectsAccess,
  type Reviewer,
  SOURCE_ACTIONS,
  type SourceAction,
  type Target,
} from "../shared/attention";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { AttentionConfig, coverageOf, type FieldRole, type NextUpMode, offHosts, savedCodeRepos } from "../shared/config";
import { type CodeRepoSuggestion, suggestCodeRepos } from "../shared/code-repos";
import { files, newIssueRepos } from "../shared/new-issue";
import type { CliStatus, HostStatus, HostSwitched, IssueField, SetupStatus, Unchecked } from "../shared/setup";
import type { ArchiveOutcome, ArchiveTarget, KeptRow, KeptWorktree } from "../shared/archive";
import { combineParts, combineStatuses, type Part } from "./combine";
import type { Port } from "./port";
import { isTimeZone } from "./time-zone";
import { type Able, type Adapter, canDo, type Source, supportsOf } from "./source";
import { NoAnswer } from "./cli";
import { SYSTEMS } from "../shared/systems";
import { type Change, SourceFeeds } from "./source-feeds";
import { type Dismissed, SourceState, State } from "./store";
import { buildView, dismissedIn, dismissing } from "./view";
import { hostOfKey, ownIds, type ProviderId, repoPlace } from "../shared/identity";
import { keySet, uniqueKeys } from "../shared/names";
import { itemOfSession } from "../shared/item-sessions";
import { closedBranches } from "../shared/linked-sessions";
import { newestGroups } from "../shared/wrap-up";
import type { ProfileRole } from "../shared/providers";

export type { Change } from "./source-feeds";

// Refreshes of several sources are answered together, but one that answers late holds the others up no longer than this.
const LATE_MS = 10_000;

// One list of every source: what's saved, the schedule, and what isn't any one source's. Each source's own is its feeds'
// (source-feeds.ts) [FRESH-01, PRIV-01].
export class AttentionService {
  private state!: State;
  // One per source listed; a saved source that isn't listed any more stays saved, and isn't shown.
  private sources: SourceFeeds[] = [];
  // What each adapter last listed, why it couldn't when last asked, and the asking under way.
  private found: Source[][] = [];
  private failures: (string | null)[] = [];
  private looks: (Promise<void> | undefined)[] = [];
  // Workspaces Paseo said were archived; an archive that keeps one of them after the fact adds no row for it [ATT-22].
  private archivedWorkspaces = new Set<string>();
  private config: AttentionConfig = AttentionConfig.parse({});
  private configError: string | null = null;
  private saving: Promise<void> = Promise.resolve();
  private timer: (() => void) | null = null;
  private intervalMinutes = 0;
  // When the schedule next refreshes the live feed.
  private tickAt = 0;
  // The app's connection to Paseo, from its last request; background refreshes have none of their own.
  private paseo: PluginHandlerContext["paseo"] | null = null;
  // Counts every change to what the view shows, as it's made, so a view answered before a change can't undo the change's
  // own answer on the screen [FRESH-04]. Started from the clock, so a restarted server's views are newer than the last's.
  private revision: number;
  // Whoever follows the view, told once after each run of changes [FRESH-04].
  private watchers = new Set<() => void>();
  private telling = false;

  constructor(private readonly port: Port) {
    this.revision = port.now();
    this.load(State.parse({}));
    this.listBefore();
    this.list();
  }

  // Every host there is, switched off or not.
  private get known(): Source[] {
    return this.found.flat();
  }

  // Whether a host is listed whatever is signed in (`Adapter.always`).
  private always(host: string): boolean {
    return this.port.adapters.some(({ always }) => always?.includes(host));
  }

  // What each adapter listed when it was last asked, and what it always lists, shown at once, before it's asked whether it still is.
  private listBefore(): void {
    this.found = this.port.adapters.map((adapter) =>
      [...new Set([...(adapter.always ?? []), ...this.everListed(adapter.provider).filter((host) => !this.state.hosts[host].unlisted)])].map((host) => adapter.source(host)),
    );
  }

  // Lists the hosts there are now and not switched off in config.json. One that went has its timers stopped and stays saved;
  // one that's new, or back, shows what was saved of it and, once the schedule runs, is fetched.
  private list(): void {
    const before = this.sources;
    const off = offHosts(this.config);
    this.sources = this.known
      .filter(({ host }) => !off.has(host))
      .map(
        (source) =>
          before.find(({ host }) => host === source.host) ??
          new SourceFeeds(source, {
            port: this.port,
            config: () => ({ ...this.config, ...coverageOf(this.config, source.provider) }),
            timeZone: () => this.timeZone,
            reloadConfig: () => this.reloadConfig(),
            projectRepos: async (host) => (await this.listProjects(), this.projectsOn(host)),
            changed: () => this.changed(),
            save: () => this.save(),
            grouped: () => this.shown().attention?.items ?? [],
            failed: () => void (this.always(source.host) || this.look()),
          }),
      );
    const added = this.sources.filter((feeds) => !before.includes(feeds));
    const gone = before.filter((feeds) => !this.sources.includes(feeds));
    // One I switched off is no news when it's switched on again.
    this.announce(this.known.map(({ host }) => host).filter((host) => off.has(host)));
    for (const feeds of gone) feeds.stop();
    for (const { host, provider } of this.known) {
      const saved = (this.state.hosts[host] ??= SourceState.parse({}));
      // Switched off, too: it's to be known once its CLI is signed out.
      Object.assign(saved, { provider, unlisted: undefined });
    }
    for (const feeds of added) {
      feeds.state = this.state.hosts[feeds.host];
      feeds.expireLater(); // what it saved of my changes, a host switched off and on again's too
    }
    if (gone.length) this.changed(); // one added is, as that's saved and it's fetched
    if (this.timer) for (const feeds of added) feeds.tick();
  }

  // The hosts ever listed with a provider.
  private everListed(provider: ProviderId): string[] {
    return Object.keys(this.state.hosts).filter((host) => this.state.hosts[host].provider === provider);
  }

  // Asks the adapters where they're signed in now: at the start, on the schedule, when Settings opens and after a fetch of
  // theirs failed. Each is asked once at a time, so one that's late holds up no other. GitHub's answers without asking gh [GH-01].
  async look(): Promise<void> {
    const ask = async (adapter: Adapter, at: number) => {
      const listed = this.everListed(adapter.provider);
      try {
        const hosts = await adapter.hosts(listed);
        this.failures[at] = null;
        if (!hosts) return;
        const before = this.found[at] ?? [];
        this.found[at] = hosts.map((host) => adapter.source(host));
        for (const host of listed) this.state.hosts[host].unlisted = true; // but those listed
        this.list();
        if (hosts.some((host, index) => host !== before[index]?.host) || hosts.length < before.length) await this.save();
      } catch (error) {
        this.failures[at] = (error as Error).message;
        console.error("Couldn't tell which hosts I'm signed in to:", this.failures[at]);
      }
    };
    await Promise.all(this.port.adapters.map((adapter, at) => (this.looks[at] ??= ask(adapter, at).finally(() => (this.looks[at] = undefined)))));
  }

  // The adapters that list nothing, as they couldn't tell what there is [SET-01].
  get unchecked(): Unchecked[] {
    return this.port.adapters.flatMap(({ provider }, at) => (this.failures[at] && !this.found[at]?.length ? [{ provider, error: this.failures[at] }] : []));
  }

  // Each source listed keeps its own part of the state, the same one that's saved.
  private load(saved: State): void {
    this.state = saved;
    for (const feeds of this.sources) feeds.state = this.state.hosts[feeds.host] ??= SourceState.parse({});
  }

  // Called as a change is made, before anything can answer with it [FRESH-04].
  private changed(): void {
    this.revision = Math.max(this.revision + 1, this.port.now());
    if (this.telling || this.watchers.size === 0) return;
    // After what's being changed now is done, so the changes made together are told as one view.
    this.telling = true;
    queueMicrotask(() => {
      this.telling = false;
      for (const watcher of this.watchers) watcher();
    });
  }

  // The view now, then again after each change, until the returned function stops it [FRESH-01, FRESH-04].
  watch(send: (view: AttentionView) => void): () => void {
    const watcher = () => send(this.view());
    this.watchers.add(watcher);
    watcher();
    return () => void this.watchers.delete(watcher);
  }

  private configure(config: AttentionConfig): void {
    this.config = config;
    this.configError = null;
    this.changed();
    this.list();
  }

  async start(): Promise<void> {
    await this.port.store.moveOldFiles().catch((error) => console.error("Couldn't move the old settings folder:", error));
    this.load(await this.port.store.loadState());
    this.listBefore();
    await this.reloadConfig().catch(() => this.list()); // shown as the screen's error
    this.schedule();
    void this.refreshStale();
    for (const feeds of this.sources) {
      feeds.followChecks();
      feeds.expireLater();
    }
    void this.look(); // behind the first list
  }

  connect(paseo: PluginHandlerContext["paseo"]): void {
    this.paseo = paseo;
  }

  stop(): void {
    this.timer?.();
    this.timer = null;
    for (const feeds of this.sources) feeds.stop();
  }

  // ⟳ fetches its tab's feed now; otherwise feeds older than their schedule are fetched first.
  // `cached` answers from memory, with no GitHub refresh first. `timeZone` is the device's: History's weeks follow the last
  // one sent, so a new one fetches History again, once [HIS-01]. `opened` is the screen just opened: it's answered from
  // memory at once, while what's old is fetched behind it, the live feed already after a few minutes [FRESH-01].
  async get(refresh?: FeedId, cached?: boolean, timeZone?: string, opened?: boolean): Promise<AttentionView> {
    const rezoned = !!timeZone && timeZone !== this.timeZone && isTimeZone(timeZone);
    if (rezoned) {
      this.state.timeZone = timeZone;
      await this.save();
    }
    if (!cached) await this.reloadIfNone();
    const history = rezoned && refresh !== "history" ? this.refresh("history", true) : null;
    // Only with something to show: a screen with nothing yet waits for it.
    const behind = opened && !refresh && !cached && this.sources.some((feeds) => !!feeds.state.live);
    if (refresh) await this.refresh(refresh);
    else if (behind) for (const feeds of this.sources) feeds.opened();
    else if (!cached) await this.refreshStale();
    if (!cached && !behind) await history;
    return this.view();
  }

  // A turn just ended in a Paseo session: one on an item, started here or linked to it by its workspace or PR, may have
  // pushed, commented or opened a PR, so the live feed is refreshed once GitHub's search has caught up [FRESH-04]. Paseo's
  // lists tell, as the hook's agent has no labels; a sub-agent's turn counts for its session. A failed lookup skips it.
  async turnEnded(paseo: PluginHandlerContext["paseo"], agent: { id: string; parentAgentId: string | null }): Promise<void> {
    const now = this.port.now();
    if (!this.port.backgroundRefreshes) return;
    // An extra refresh already planned for then meets it: no need to ask Paseo whose turn it was, as agents end many [GH-01].
    const unmet = this.sources.map((feeds) => ({ feeds, at: now + feeds.source.settleMs })).filter(({ feeds, at }) => !feeds.extraBy(at));
    if (unmet.length === 0) return;
    try {
      const { agents, workspaces } = await this.port.paseo.sessions(paseo);
      const key = itemOfSession(agent.parentAgentId ?? agent.id, agents, workspaces, closedBranches(this.view()));
      // Its work may be on another host than the issue that leads it.
      const hosts = new Set(key ? this.groupKeysOf(key).map(hostOfKey) : []);
      for (const { feeds, at } of unmet) if (hosts.has(feeds.host)) feeds.want("turn", at);
    } catch (error) {
      console.error("Couldn't tell whose turn ended:", (error as Error).message);
    }
  }

  // The source on a host; none when it isn't listed.
  private at(host: string): SourceFeeds | undefined {
    return this.sources.find((feeds) => feeds.host === host);
  }

  // The same for what needs one: a host that isn't listed is refused, whatever the app offered [SAFE-01].
  private listed(host: string): SourceFeeds {
    const feeds = this.at(host);
    if (!feeds) throw new Error(this.known.some((source) => source.host === host) ? `${host} is switched off in config.json.` : `Attention Span doesn't work with ${host} yet.`);
    return feeds;
  }

  // The source a repository is on, for a change only if it can make it [SAFE-01].
  source(repo: string): Source;
  source<A extends SourceAction>(repo: string, change: A): Able<A>;
  source(repo: string, change?: SourceAction): Source {
    const source = this.sourceAt(repoPlace(repo).host);
    if (change && !canDo(source, change)) throw new Error(`Attention Span can't ${SOURCE_ACTIONS[change]} on ${source.host} yet.`);
    return source;
  }

  isListed(host: string): boolean {
    return !!this.at(host);
  }

  // Every host there is, for the setup checklist and settings [SET-01, SRC-07]. It runs each listed one's CLI, so it's asked
  // only when one of them opens, never with a refresh [GH-01]; one switched off isn't asked.
  hosts(): Promise<HostStatus[]> {
    return Promise.all(this.known.map((source) => this.hostStatus(source)));
  }

  // The same once it's looked where I'm signed in, all of it within LATE_MS: what hasn't answered by then is said not to have.
  async setup(): Promise<Pick<SetupStatus, "hosts" | "unchecked">> {
    let over = false;
    let cancel = () => {};
    const late = new Promise<void>((resolve) => (cancel = this.port.setTimer(resolve, LATE_MS))).then(() => void (over = true));
    const noAnswer = (site: string) => new NoAnswer(site, LATE_MS).message;
    const asked = async (source: Source, justLooked: boolean): Promise<HostStatus> => {
      const none = late.then(() => ({ ...this.hostWith(source, null), status: this.isListed(source.host) ? { found: true, login: null, error: noAnswer(source.cli.site), unanswered: true } : null }));
      return over ? none : Promise.race([this.hostStatus(source, justLooked), none]);
    };
    const own = this.known.filter(({ host }) => this.always(host)).map((source) => asked(source, false)); // not behind the look
    await Promise.race([this.look(), late]);
    const looked = this.known.filter(({ host }) => !this.always(host)).map((source) => asked(source, true));
    const hosts = await Promise.all([...own, ...looked]);
    cancel();
    const silent = this.port.adapters.flatMap(({ provider }, at) =>
      over && this.looks[at] && !this.failures[at] && !this.found[at]?.length ? [{ provider, error: noAnswer(SYSTEMS[provider].provider) }] : [],
    );
    return { hosts, unchecked: [...this.unchecked, ...silent] };
  }

  private hostWith({ host, provider, cli, covers }: Source, status: CliStatus | null): HostStatus {
    return { host, provider, off: !this.isListed(host), cli, status, covers: !!covers };
  }

  private async hostStatus(source: Source, justLooked = false): Promise<HostStatus> {
    const off = !this.isListed(source.host);
    const status = off ? null : await source.cliStatus(justLooked).catch((error: Error) => ({ found: true, login: null, error: error.message }));
    return this.hostWith(source, status);
  }

  // Switched on or off in settings or the checklist [SRC-07]. Off, it's gone with the answer; on, it's fetched first, and
  // History catches up behind. A host not always listed that doesn't answer is waited for no longer than LATE_MS.
  async setHost(host: string, on: boolean): Promise<HostSwitched> {
    const source = this.known.find((known) => known.host === host);
    if (!source) throw new Error(`Attention Span doesn't work with ${host} yet.`);
    this.configure(await this.port.store.saveHost(host, on));
    const [status] = await Promise.all([this.hostStatus(source), on ? this.refreshed(host, false) : null]);
    return { view: this.view(), host: status };
  }

  // The one at a host.
  sourceAt(host: string): Source {
    return this.listed(host).source;
  }

  // The notice of a host listed beside those always listed: read for these, for good. Saved here and nothing else.
  private announce(hosts: string[]): void {
    this.state.announced = [...new Set([...this.state.announced, ...hosts.filter((host) => !this.always(host))])];
  }

  async gotItHost(host: string): Promise<AttentionView> {
    this.announce([host]);
    await this.save();
    return this.view();
  }

  private get timeZone(): string {
    return this.state.timeZone ?? "UTC";
  }

  async dismiss(key: string): Promise<AttentionView> {
    const items = this.listedItems();
    const card = items.find((item) => item.key === key) ?? items.find((item) => memberKeys(item).includes(key));
    if (!card) return this.view();
    // Led by something else since the screen showed it, only what it showed is dismissed.
    const changes = changesOn(card).filter((change) => card.key === key || change.key === key);
    for (const { host, state } of this.sources)
      state.dismissed = dismissing(
        state.dismissed,
        key,
        card.key === key ? card : { ...changes[0], section: card.section },
        changes.filter((change) => hostOfKey(change.key) === host),
      );
    await this.save();
    return this.view();
  }

  async undismiss(key: string): Promise<AttentionView> {
    for (const state of Object.values(this.state.hosts)) state.dismissed = Object.fromEntries(Object.entries(state.dismissed).filter(([of, { card = of }]) => card !== key));
    await this.save();
    return this.view();
  }

  private get dismissed(): Dismissed {
    return Object.assign({}, ...this.sources.map(({ state }) => state.dismissed));
  }

  // Keep open: Wrap up stops asking to close the issue until another PR of mine merges under it; `on: false` is its Undo.
  // Nothing changes on GitHub [ATT-24].
  async keepOpen(key: string, on: boolean): Promise<AttentionView> {
    this.at(hostOfKey(key))?.keepOpen(key, on);
    await this.save();
    return this.view();
  }

  // Clears Changed by others notes, or brings them back for Undo; nothing changes on GitHub [HIS-07].
  async gotIt(ids: string[], on: boolean): Promise<AttentionView> {
    for (const feeds of this.sources) feeds.gotIt(ownIds(feeds.host, ids), on);
    await this.save();
    return this.view();
  }

  // A tab's dismissed items, or all of them [ATT-08].
  async restoreDismissed(tab?: DismissTab): Promise<AttentionView> {
    if (tab) for (const { key } of dismissedIn(this.listedItems(), this.dismissed, tab).flatMap(changesOn)) delete this.at(hostOfKey(key))?.state.dismissed[key];
    else for (const { state } of this.sources) state.dismissed = {};
    await this.save();
    return this.view();
  }

  // Reviewed and Changed by others in each of History's weeks [HIS-07].
  async setHistoryFilter(filter: HistoryFilter[]): Promise<AttentionView> {
    this.state.historyFilter = [...new Set(filter)];
    await this.save();
    return this.view();
  }

  // Archive acknowledges exactly the events on the work at that moment, including ones a refresh added meanwhile; `upTo`
  // leaves out what came after then [HIS-07, ATT-22].
  async acknowledge(keys: string[], upTo?: string): Promise<AttentionView> {
    for (const feeds of this.sources) feeds.acknowledge(keys, upTo);
    await this.save();
    return this.view();
  }

  // The keys of the item's whole stack or issue group: its own members, as GitHub spells them, since Paseo's labels match
  // exactly, plus what was remembered while it was open [ATT-22, ATT-04].
  groupKeysOf(itemKey: string): string[] {
    const wanted = itemKey.toLowerCase();
    const view = this.view();
    const items = [...view.history, ...(view.ownClosed ?? []), ...view.doing.flatMap((section) => section.items), ...view.waiting.flatMap((group) => group.items)];
    const found = items
      .map(memberKeys)
      .filter((keys) => keySet(keys).has(wanted))
      .flat();
    return uniqueKeys([itemKey, ...found, ...(view.groups?.[wanted] ?? [])]);
  }

  // Archive a Wrap up row's sessions; success acknowledges the events on that work, so they go to their week as cleared, not
  // History's unread notes [ATT-22, HIS-07]. A failure leaves the row to try again.
  // A worktree that stayed keeps its row, as a kept row [ATT-22].
  async archive(paseo: PluginHandlerContext["paseo"], targets: ArchiveTarget[], confirm: boolean, terminals: string[] = []): Promise<ArchiveOutcome> {
    const answer = await this.port.paseo.archive(
      paseo,
      targets.flatMap((target) => target.agentIds),
      confirm,
      terminals,
      [],
    );
    if (!answer.ok) return { ...answer, view: this.view() };
    this.remember(answer.kept, (kept) => targets.find((target) => target.agentIds.some((id) => kept.sessionIds.includes(id))));
    const view = await this.acknowledge(targets.flatMap((target) => target.keys));
    return { ...answer, view };
  }

  // A session I just started, and its new worktree, put away to start it in another repository [SES-14]. Though it's
  // working, work it already left there isn't lost: the worktree then stays, as a kept row in Wrap up [ATT-22].
  async takeBack(paseo: PluginHandlerContext["paseo"], agentId: string, item: Pick<KeptRow, "itemKey" | "title" | "repo" | "number" | "kind">): Promise<ArchiveOutcome> {
    const answer = await this.port.paseo.archive(paseo, [agentId], false, [], [], true);
    if (!answer.ok) return { ...answer, view: this.view() };
    this.remember(answer.kept, () => item);
    await this.save();
    return { ...answer, view: this.view() };
  }

  // A kept worktree tried again on its own, with the same checks; it stays kept, perhaps for a new reason, until it goes.
  async archiveWorktree(paseo: PluginHandlerContext["paseo"], workspaceId: string, confirm: boolean, terminals: string[] = []): Promise<ArchiveOutcome> {
    const row = this.state.kept.find((kept) => kept.workspaceId === workspaceId);
    const answer = await this.port.paseo.archive(paseo, [], confirm, terminals, [workspaceId]);
    if (!answer.ok) return { ...answer, view: this.view() };
    this.state.kept = this.state.kept.filter((kept) => kept.workspaceId !== workspaceId);
    if (row) this.remember(answer.kept, () => row);
    await this.save();
    return { ...answer, view: this.view() };
  }

  // Dismiss on a kept row: the worktree stays, and so does Paseo's sidebar entry; Wrap up stops showing it [ATT-22].
  async dismissKept(workspaceId: string): Promise<AttentionView> {
    await this.forgetKept(workspaceId);
    return this.view();
  }

  // A kept worktree archived anywhere, Paseo's sidebar included, takes its row with it [ATT-22]. Remembered, so an archive
  // still running that keeps it afterwards doesn't bring the row back.
  async forgetKept(workspaceId: string): Promise<void> {
    this.archivedWorkspaces.add(workspaceId);
    if (!this.state.kept.some((kept) => kept.workspaceId === workspaceId)) return;
    this.state.kept = this.state.kept.filter((kept) => kept.workspaceId !== workspaceId);
    await this.save();
  }

  private remember(kept: KeptWorktree[], rowOf: (kept: KeptWorktree) => Pick<KeptRow, "itemKey" | "title" | "repo" | "number" | "kind"> | undefined): void {
    const at = new Date(this.port.now()).toISOString();
    for (const found of kept) {
      const row = rowOf(found);
      if (!row || this.archivedWorkspaces.has(found.workspaceId)) continue;
      const { sessionIds, ...worktree } = found;
      const { itemKey, title, repo, number, kind } = row;
      this.state.kept = [...this.state.kept.filter((other) => other.workspaceId !== worktree.workspaceId), { ...worktree, itemKey, title, repo, number, kind, at }];
    }
  }

  // Repositories an issue source's code may live in, from the work shown and History, not yet saved for it [SES-13].
  codeRepoSuggestions(source: string): CodeRepoSuggestion[] {
    return suggestCodeRepos(source, this.listedItems(), savedCodeRepos(this.config, source));
  }

  // Add a repository an issue source's code lives in, or take one off [SES-07].
  async setCodeRepo(issueRepo: string, codeRepo: string, remove = false): Promise<AttentionView> {
    this.configure(await this.port.store.saveCodeRepo(issueRepo, codeRepo, remove));
    return this.view();
  }

  // Orgs and repos chosen in settings [SRC-02], of this host's provider. Its lists follow right away; History catches up behind them.
  async setCoverage(orgs: string[], repos: string[], host: string): Promise<void> {
    this.configure(await this.port.store.saveCoverage(orgs, repos, this.providerAt(host)));
    void this.at(host)
      ?.refresh("history", true)
      .catch(() => {});
    await this.refreshed(host);
  }

  // Where Next up looks, chosen in settings [NXT-04]. Only the live feed has Next up.
  async setNextUpSources(sources: Pick<AttentionConfig["nextUp"], "mine" | "orgs" | "repos">, host: string): Promise<void> {
    this.configure(await this.port.store.saveNextUpSources(sources, this.providerAt(host)));
    await this.refreshed(host);
  }

  // Where a host's unclaimed issues come from, chosen in settings [NXT-16]. Only the live feed has Next up.
  async setNextUpMode(mode: NextUpMode, host: string): Promise<void> {
    this.configure(await this.port.store.saveNextUpMode(mode, this.providerAt(host)));
    await this.refreshed(host);
  }

  // Which fields Next up uses, chosen in settings [NXT-04]. Only the live feed has Next up.
  async setNextUpFields(fields: Partial<Record<FieldRole, string | null>>, host: string): Promise<void> {
    this.configure(await this.port.store.saveNextUpFields(fields, this.providerAt(host)));
    await this.refreshed(host);
  }

  private providerAt(host: string): ProviderId {
    const source = this.known.find((known) => known.host === host);
    if (!source) throw new Error(`Attention Span doesn't work with ${host} yet.`);
    return source.provider;
  }

  // A host's live feed, fetched from now unless it's under way and that will do; one not always listed that doesn't answer is
  // waited for no longer than LATE_MS.
  private async refreshed(host: string, fresh = true): Promise<void> {
    const fetched = this.at(host)
      ?.refresh("live", fresh)
      .catch(() => {});
    if (!fetched) return;
    await (this.always(host) ? fetched : this.together([Promise.resolve(true), fetched.then(() => true)]));
  }

  // The fields Next up might use at a host, merged by name, for settings [NXT-04]. On GitHub the single-select fields of every
  // org it might pick from: the orgs chosen, the owners of the repos chosen and of my projects, and of the issues it last showed.
  async issueFields(host: string): Promise<IssueField[]> {
    await this.reloadConfig().catch(() => {});
    const feeds = this.at(host);
    if (!feeds?.source.issueFields) return [];
    const config = { ...this.config, ...coverageOf(this.config, feeds.source.provider) };
    const { orgs, repos, nextUp } = config;
    const live = feeds.state.live?.attention;
    const shown = [...(live?.unclaimed ?? []), ...(live?.assigned ?? [])].map((issue) => issue.repo);
    const projectRepos = this.projectsOn(host);
    const owners = [...orgs, ...nextUp.orgs, ...[...repos, ...nextUp.repos, ...projectRepos, ...shown].map((repo) => repoPlace(repo).path.split("/")[0])];
    return feeds.source.issueFields({ owners: uniqueKeys(owners), config, projectRepos });
  }

  // Replies on others' threads without a tag [ATT-17]. Only the live feed has them.
  async setFollowThreads(on: boolean): Promise<void> {
    this.configure(await this.port.store.saveFollowThreads(on));
    await this.refresh("live");
  }

  // Only questions wait [WAI-01]. Only the live feed has threads.
  async setOnlyQuestionsWait(on: boolean): Promise<void> {
    this.configure(await this.port.store.saveOnlyQuestionsWait(on));
    await this.refresh("live");
  }

  // The agent profile sessions use [SES-01]. Nothing shown changes, so nothing is fetched.
  async setProfile(role: ProfileRole, profileId: string | null): Promise<void> {
    this.configure(await this.port.store.saveProfile(role, profileId));
  }

  // Next up's filter, each answered with the view, so a refresh that read the old ticks can't undo them [NXT-03, NXT-09, FRESH-04].
  async setScopes(scopes: string[]): Promise<AttentionView> {
    this.state.scopes = scopes;
    await this.save();
    return this.view();
  }

  async setSources(sources: string[]): Promise<AttentionView> {
    this.state.sources = sources;
    await this.save();
    return this.view();
  }

  // What the New issue sheet starts with next time [ISS-01].
  async setNewIssueChoice(repo: string, profileId: string | null): Promise<AttentionView> {
    this.state.newIssue = { repo, profileId };
    await this.save();
    return this.view();
  }

  async setProjectFilter(projects: string[]): Promise<AttentionView> {
    this.state.projectFilter = projects;
    await this.save();
    return this.view();
  }

  // Not a filter, so Clear leaves it [NXT-14]. Answered with the view, so a refresh that read the old choice can't undo it.
  async setUnclaimedByRepo(on: boolean): Promise<AttentionView> {
    this.state.unclaimedByRepo = on;
    await this.save();
    return this.view();
  }

  // "Not now" on an update notice holds until a newer one [UPD-01].
  get skippedUpdate(): string | null {
    return this.state.skippedUpdate;
  }

  async skipUpdate(latest: string): Promise<void> {
    this.state.skippedUpdate = latest;
    await this.save();
  }

  // Who reviewed or was asked on my PRs in a repo, from the last fetch, and who I am [PRS-12].
  reviewers(repo: string): { recent: Reviewer[]; login: string | null } {
    const live = this.at(repoPlace(repo).host)?.state.live?.attention;
    return { recent: live?.reviewers?.[repo] ?? [], login: live?.login ?? null };
  }

  // A change from one tap [SAFE-01], answered with the list as it is after it, to what `target` names, whatever card it's from.
  // Only the source that's on, which a card led by an issue elsewhere isn't, shows it, waits for it and is refreshed for it
  // [FRESH-02].
  async act(key: string, work: () => Promise<void>, change: Change, target?: Pick<Target, "key" | "repo">): Promise<AttentionView> {
    const host = target ? repoPlace(target.repo).host : hostOfKey(key);
    await this.listed(host).act(target?.key ?? key, key, work, change);
    return this.view();
  }

  // Every source's feed, for the schedule and ⟳; a failure is in the view.
  async refresh(id: FeedId, fresh = false): Promise<void> {
    const work = this.sources.map((feeds) =>
      feeds.refresh(id, fresh).then(
        () => true,
        () => false,
      ),
    );
    await this.together(work);
  }

  private async refreshStale(): Promise<void> {
    await this.together(this.sources.map(async (feeds) => (await feeds.refreshStale(), !!feeds.state.live)));
  }

  // Waits for every source's work, but no longer than LATE_MS once one's has worked, so a late one holds up no other: the
  // view says it still refreshes, and has it once it's in.
  private async together(work: Promise<boolean>[]): Promise<void> {
    const all = Promise.all(work).then(() => {});
    if (work.length < 2) return all;
    let cancel = () => {};
    let done = false;
    const worked = Promise.any(work.map((each) => each.then((ok) => ok || Promise.reject())));
    const late = worked.then(
      () => (done ? undefined : new Promise<void>((resolve) => (cancel = this.port.setTimer(resolve, LATE_MS)))),
      () => all,
    );
    await Promise.race([all, late]);
    done = true;
    cancel();
  }

  private projectsOn = (host: string) => this.state.projectRepos.filter((repo) => repoPlace(repo).host === host);

  // My Paseo projects' repositories, where Next up looks when none are chosen [NXT-08].
  // Without a connection yet, or if listing fails, the last list is used.
  private async listProjects(): Promise<void> {
    if (this.paseo) {
      try {
        this.state.projectRepos = await this.port.paseo.projectRepos(this.paseo);
      } catch (error) {
        console.error("Couldn't list Paseo projects:", error);
      }
    }
  }

  // Whether the gh login may read projects, for Settings: GitHub's alone can say [NXT-12].
  async projectsAccess(force = false): Promise<ProjectsAccess> {
    return (await this.sources.find(({ source }) => !!source.projectsAccess)?.source.projectsAccess?.(force)) ?? { state: "unknown", token: "gh" };
  }

  private async reloadConfig(): Promise<void> {
    try {
      this.configure(await this.port.store.loadConfig());
    } catch (error) {
      this.configError = (error as Error).message;
      this.changed();
      throw error;
    }
    if (this.timer && this.intervalMinutes !== this.config.refreshMinutes) this.schedule();
  }

  // Each fetch reads config.json; with every host switched off there's none, so one switched on again is noticed here.
  private async reloadIfNone(): Promise<void> {
    if (!this.sources.length) await this.reloadConfig().catch(() => {}); // shown as the screen's error
  }

  // A new refreshMinutes restarts the schedule; follow-ups already waiting still run.
  private schedule(): void {
    this.timer?.();
    this.intervalMinutes = this.config.refreshMinutes;
    const next = () => {
      this.tickAt = this.port.now() + this.intervalMinutes * 60_000;
      this.timer = this.port.setTimer(tick, this.intervalMinutes * 60_000);
    };
    const tick = () => {
      next();
      for (const feeds of this.sources) feeds.tick();
      void this.reloadIfNone();
      void this.look();
    };
    next();
  }

  // Feeds finish independently; saves go one at a time so an older snapshot never lands last. Every change to the state
  // saves, so it counts here.
  private save(): Promise<void> {
    this.changed();
    this.saving = this.saving.catch(() => {}).then(() => this.port.store.saveState(this.state));
    return this.saving;
  }

  // The repositories the New issue sheet offers, each host's: the ones covered, from my projects and what's on screen [ISS-01].
  private newIssueRepos(parts: Part[]): string[] {
    return parts.flatMap(({ host, attention }) => {
      const feeds = this.listed(host);
      if (!files(feeds.source.provider)) return [];
      const shown = [...(attention?.items ?? []), ...(feeds.state.history?.items ?? []), ...(attention?.unclaimed ?? []), ...(attention?.assigned ?? [])].map((item) => item.repo);
      const here = shown.filter((repo) => repoPlace(repo).host === host);
      return newIssueRepos(coverageOf(this.config, feeds.source.provider), this.projectsOn(host), here, attention?.login ?? null, { host, provider: feeds.source.provider });
    });
  }

  // Every source's lists as one.
  private shown() {
    const now = this.port.now();
    const parts = this.sources.map((feeds) => ({ host: feeds.host, ledger: feeds.ledger, ...feeds.shown(now) }));
    return { ...combineParts(parts), parts, now };
  }

  private listedItems(): Item[] {
    const { attention, history } = this.shown();
    return [...(attention?.items ?? []), ...history];
  }

  private view(): AttentionView {
    const { parts, now, ...shown } = this.shown();
    const status = (id: FeedId): FeedStatus =>
      combineStatuses(
        this.sources.map((feeds) => ({ host: feeds.host, name: SYSTEMS[feeds.source.provider].provider, status: feeds.status(id, this.configError) })),
        this.configError,
      );
    // When the live feed is next refreshed by itself, so the screen reads the view soon after [FRESH-01, FRESH-04].
    const nextAt = Math.min(this.timer ? this.tickAt : Infinity, ...this.sources.map((feeds) => feeds.extraAt));
    const saved = this.sources.map((feeds) => feeds.state);
    const news = this.sources.find(({ host }) => !this.always(host) && !this.state.announced.includes(host));
    return buildView(
      shown.attention,
      shown.history,
      this.dismissed,
      {
        feeds: { live: { ...status("live"), ...(Number.isFinite(nextAt) ? { nextAt: new Date(nextAt).toISOString() } : {}) }, history: status("history") },
        scopes: this.state.scopes,
        sources: this.state.sources,
        projectFilter: this.state.projectFilter,
        unclaimedByRepo: this.state.unclaimedByRepo,
        historyFilter: this.state.historyFilter,
        groups: newestGroups(saved.map(({ groups }) => groups)),
        config: this.config,
        pending: parts.reduce((sum, { pending }) => sum + pending, 0),
        newIssue: { repos: this.newIssueRepos(parts), ...this.state.newIssue },
        kept: this.state.kept.filter((row) => this.at(repoPlace(row.repo).host)),
        closeAsks: shown.closeAsks,
        hosts: Object.fromEntries(this.sources.map(({ host, source }) => [host, { provider: source.provider, supports: supportsOf(source) }])),
        ...(news ? { newHost: { host: news.host, cli: news.source.cli.name } } : {}),
        logins: shown.logins,
        ...(this.sources.length ? {} : { everyHostOff: true }),
        revision: this.revision,
      },
      shown.ledger,
      new Date(now),
      this.timeZone,
    );
  }
}
