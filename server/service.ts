import { type Attention, type AttentionView, baseItem, type CloseAsk, type DismissTab, type FeedId, type FeedStatus, type HistoryFilter, type Item, memberKeys, type NextUpIssue, type ProjectsAccess, type Reviewer } from "../shared/attention";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { AttentionConfig, type FieldRole, jiraProjects } from "../shared/config";
import { newIssueRepos } from "../shared/new-issue";
import type { IssueField } from "../shared/setup";
import type { ArchiveOutcome, ArchiveTarget, KeptRow, KeptWorktree } from "../shared/archive";
import { rememberGroups } from "../shared/wrap-up";
import { acknowledge, ownClosed } from "./changes";
import { classifyBitbucket, classifyBitbucketHistory } from "./bitbucket-classify";
import { classifyJira, type JiraIssues } from "./jira";
import { classify, classifyCloseAsks, classifyHistory, order } from "./classify";
import { probeAnswer, projectsFailure, projectsWarning } from "./projects";
import type { Port } from "./port";
import { historySince, isTimeZone, type UnclaimedSearch, unclaimedSearches } from "./queries";
import type { Details, LiveResult, ReferencedIssue } from "./github-types";
import { State } from "./store";
import { applyPending, buildView, dismissedIn, doneItem, type Effect, isPending, type Pending, SETTLE_MS } from "./view";
import { keySet, uniqueKeys } from "../shared/names";
import { itemOfSession } from "../shared/item-sessions";
import { closedBranches } from "../shared/linked-sessions";

// History changes only when I finish something, so it's fetched daily, on ⟳ in its tab and after a merge.
const HISTORY_MAX_AGE_SECONDS = 24 * 60 * 60;
// A failed refresh is retried at most this often, except on ⟳.
const RETRY_MS = 5 * 60_000;
// Whether projects can be read is asked again at most this often, unless Settings asks [NXT-12].
const PROJECTS_CHECK_MS = 60 * 60_000;
// Besides its schedule, the live feed is refreshed after a turn in one of my items' sessions, while my CI runs and when the
// screen opens on an old one; those extra refreshes share one budget, at most one this often [FRESH-01, FRESH-04, GH-01].
const EXTRA_GAP_MS = 5 * 60_000;
// While checks run on a PR of mine, the live feed is fetched again this long after the last fetch [FRESH-01].
const CHECKS_MS = 5 * 60_000;
// Opening the screen fetches a live feed older than this [FRESH-01].
const OPENED_MAX_AGE_MS = 5 * 60_000;

// Why an extra live refresh is wanted, and from when on a refresh would do.
type Want = { why: "turn" | "checks" | "opened"; at: number };

// Where gh's token comes from: an environment variable, which gh reads before its own login, or that login [NXT-12].
const tokenSource = (): ProjectsAccess["token"] => (process.env.GH_TOKEN ? "GH_TOKEN" : process.env.GITHUB_TOKEN ? "GITHUB_TOKEN" : "gh");

// What a change does to the lists: an effect, Finished (merged or closed, so off the lists and maybe into History), or nothing.
export type Change = Effect | { kind: "finished"; notPlanned?: boolean } | null;

interface Feed {
  inFlight: Promise<void> | null;
  // A fetch queued to start once the one in flight is done, for callers that need data from after now.
  next: Promise<void> | null;
  lastAttemptAt: number;
  error: string | null;
}

// Owns the cache and the background refresh of each feed [FRESH-01, PRIV-01].
export class AttentionService {
  private state: State = State.parse({});
  // Workspaces Paseo said were archived; an archive that keeps one of them after the fact adds no row for it [ATT-22].
  private archivedWorkspaces = new Set<string>();
  // Merged PRs of mine a History fetch was asked for, once each, so a search slow to show one doesn't fetch on every refresh.
  private historyAskedFor = new Set<string>();
  private config: AttentionConfig = AttentionConfig.parse({});
  private configError: string | null = null;
  private feeds: Record<FeedId, Feed> = {
    live: { inFlight: null, next: null, lastAttemptAt: 0, error: null },
    history: { inFlight: null, next: null, lastAttemptAt: 0, error: null },
  };
  private saving: Promise<void> = Promise.resolve();
  private timer: (() => void) | null = null;
  private followUps: Partial<Record<FeedId, () => void>> = {};
  private intervalMinutes = 0;
  // When the schedule next refreshes the live feed.
  private tickAt = 0;
  // Extra live refreshes still wanted, the one waiting for its time, and when the last one began [FRESH-01, FRESH-04].
  private wants: Want[] = [];
  private extra: { at: number; cancel: () => void } | null = null;
  private lastExtraAt = -Infinity;
  private projects: { access: ProjectsAccess; checkedAt: number } = { access: { state: "unknown", token: tokenSource() }, checkedAt: 0 };
  private projectsProbe: Promise<ProjectsAccess> | null = null;
  private projectsWarning: string | undefined;
  // The app's connection to Paseo, from its last request; background refreshes have none of their own.
  private paseo: PluginHandlerContext["paseo"] | null = null;
  // Counts every change to what the view shows, as it's made, so a view answered before a change can't undo the change's
  // own answer on the screen [FRESH-04]. Started from the clock, so a restarted server's views are newer than the last's.
  private revision: number;
  // My Paseo projects' keys, whose Bitbucket repos are asked for review requests [SRC-03].
  private projectKeys: string[] = [];

  constructor(private readonly port: Port) {
    this.revision = port.now();
  }

  // Called as a change is made, before anything can answer with it [FRESH-04].
  private changed(): void {
    this.revision = Math.max(this.revision + 1, this.port.now());
  }

  private configure(config: AttentionConfig): void {
    this.config = config;
    this.changed();
  }

  async start(): Promise<void> {
    await this.port.store.moveOldFiles().catch((error) => console.error("Couldn't move the old settings folder:", error));
    this.state = await this.port.store.loadState();
    await this.reloadConfig().catch(() => {}); // shown as the screen's error
    this.schedule();
    void this.refreshStale();
    this.followChecks();
  }

  connect(paseo: PluginHandlerContext["paseo"]): void {
    this.paseo = paseo;
  }

  stop(): void {
    this.timer?.();
    this.timer = null;
    for (const cancel of Object.values(this.followUps)) cancel();
    this.extra?.cancel();
    this.extra = null;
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
    const history = rezoned && refresh !== "history" ? this.refresh("history", true).catch(() => {}) : null;
    // Only with something to show: a screen with nothing yet waits for it.
    const behind = opened && !refresh && !cached && !!this.state.live;
    if (refresh) await this.refresh(refresh).catch(() => {});
    else if (behind) this.opened();
    else if (!cached) await this.refreshStale();
    if (!cached && !behind) await history;
    return this.view();
  }

  // Feeds older than their schedule refresh as ever; a live feed only a few minutes old takes an extra refresh.
  private opened(): void {
    void this.refreshStale();
    const fetchedAt = this.state.live ? Date.parse(this.state.live.fetchedAt) : 0;
    if (!this.feeds.live.inFlight && this.port.now() - fetchedAt >= OPENED_MAX_AGE_MS) this.want("opened", this.port.now());
  }

  // A turn just ended in a Paseo session: one on an item, started here or linked to it by its workspace or PR, may have
  // pushed, commented or opened a PR, so the live feed is refreshed once GitHub's search has caught up [FRESH-04]. Paseo's
  // lists tell, as the hook's agent has no labels; a sub-agent's turn counts for its session. A failed lookup skips it.
  async turnEnded(paseo: PluginHandlerContext["paseo"], agent: { id: string; parentAgentId: string | null }): Promise<void> {
    const at = this.port.now() + SETTLE_MS;
    if (!this.port.backgroundRefreshes) return;
    // An extra refresh already planned for then meets it: no need to ask Paseo whose turn it was, as agents end many [GH-01].
    if (this.extra && this.extra.at >= at) return;
    try {
      const { agents, workspaces } = await this.port.paseo.sessions(paseo);
      if (itemOfSession(agent.parentAgentId ?? agent.id, agents, workspaces, closedBranches(this.view()))) this.want("turn", at);
    } catch (error) {
      console.error("Couldn't tell whose turn ended:", (error as Error).message);
    }
  }

  // While checks run on a PR of mine, the live feed is fetched again a few minutes after the last fetch; once none run, it
  // stops [FRESH-01]. A failed fetch keeps the last answer, so it's tried again as often, as a failure is anyway.
  private followChecks(): void {
    this.wants = this.wants.filter((want) => want.why !== "checks");
    const live = this.state.live;
    if (live?.attention.checksRunning) this.want("checks", Math.max(Date.parse(live.fetchedAt), this.feeds.live.lastAttemptAt) + CHECKS_MS);
    else this.planExtra();
  }

  private want(why: Want["why"], at: number): void {
    if (!this.port.backgroundRefreshes) return;
    this.wants.push({ why, at });
    this.planExtra();
  }

  // The next extra refresh: when the earliest want is due, but never within EXTRA_GAP_MS of the last one, which it waits
  // for; every want due by then is met by it [FRESH-01, GH-01]. One due now starts now, so the view answered says it runs.
  private planExtra(): void {
    this.extra?.cancel();
    this.extra = null;
    const now = this.port.now();
    if (this.wants.length) {
      const at = Math.max(Math.min(...this.wants.map((want) => want.at)), this.lastExtraAt + EXTRA_GAP_MS);
      if (at <= now) return this.runExtra();
      this.extra = { at, cancel: this.port.setTimer(() => this.runExtra(), at - now) };
    }
    this.changed(); // the view says when it's due
  }

  private runExtra(): void {
    this.extra = null;
    this.lastExtraAt = this.port.now();
    void this.refresh("live", true).catch(() => {});
  }

  private get timeZone(): string {
    return this.state.timeZone ?? "UTC";
  }

  async dismiss(key: string): Promise<AttentionView> {
    const item = this.items().find((candidate) => candidate.key === key);
    if (item) {
      this.state.dismissed[key] = { at: item.othersActivityAt, section: item.section, ...(item.mineAt ? { mine: item.mineAt } : {}) };
      await this.save();
    }
    return this.view();
  }

  async undismiss(key: string): Promise<AttentionView> {
    delete this.state.dismissed[key];
    await this.save();
    return this.view();
  }

  // Keep open: Wrap up stops asking to close the issue until another PR of mine merges under it; `on: false` is its Undo.
  // Nothing changes on GitHub [ATT-24].
  async keepOpen(key: string, on: boolean): Promise<AttentionView> {
    const ask = this.state.history?.asks.find((candidate) => candidate.key === key);
    if (on && ask) this.state.keptOpen[key] = ask.mergedAt;
    if (!on) delete this.state.keptOpen[key];
    await this.save();
    return this.view();
  }

  // Clears Changed by others notes, or brings them back for Undo; nothing changes on GitHub [HIS-07].
  async gotIt(ids: string[], on: boolean): Promise<AttentionView> {
    const gotIt = this.state.changes.gotIt.filter((other) => !ids.includes(other));
    const known = ids.filter((id) => this.state.changes.events.some((event) => event.id === id));
    this.state.changes.gotIt = on ? [...gotIt, ...known] : gotIt;
    await this.save();
    return this.view();
  }

  // A tab's dismissed items, or all of them [ATT-08].
  async restoreDismissed(tab?: DismissTab): Promise<AttentionView> {
    if (!tab) this.state.dismissed = {};
    else for (const key of dismissedIn(this.items(), this.state.dismissed, tab)) delete this.state.dismissed[key];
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
    this.state.changes = acknowledge(this.state.changes, keys, upTo);
    await this.save();
    return this.view();
  }

  // The keys of the item's whole stack or issue group: its own members, as GitHub spells them, since Paseo's labels match
  // exactly, plus what was remembered while it was open [ATT-22, ATT-04].
  groupKeysOf(itemKey: string): string[] {
    const wanted = itemKey.toLowerCase();
    const view = this.view();
    const items = [...view.history, ...(view.ownClosed ?? []), ...view.doing.flatMap((section) => section.items), ...view.waiting.flatMap((group) => group.items)];
    const found = items.map(memberKeys).filter((keys) => keySet(keys).has(wanted)).flat();
    return uniqueKeys([itemKey, ...found, ...(this.state.groups[wanted]?.keys ?? [])]);
  }

  // Archive a Wrap up row's sessions; success acknowledges the events on that work, so they go to their week as cleared, not
  // History's unread notes [ATT-22, HIS-07]. A failure leaves the row to try again.
  // A worktree that stayed keeps its row, as a kept row [ATT-22].
  async archive(paseo: PluginHandlerContext["paseo"], targets: ArchiveTarget[], confirm: boolean, terminals: string[] = []): Promise<ArchiveOutcome> {
    const answer = await this.port.paseo.archive(paseo, targets.flatMap((target) => target.agentIds), confirm, terminals, []);
    if (!answer.ok) return { ...answer, view: this.view() };
    this.remember(answer.kept, (kept) => targets.find((target) => target.agentIds.some((id) => kept.sessionIds.includes(id))));
    const view = await this.acknowledge(targets.flatMap((target) => target.keys));
    return { ...answer, view };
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

  // Remember where an issue repo's code lives [SES-07].
  async setCodeRepo(issueRepo: string, codeRepo: string): Promise<AttentionView> {
    this.configure(await this.port.store.saveCodeRepo(issueRepo, codeRepo));
    return this.view();
  }

  // Orgs and repos chosen in settings [SRC-02]. The lists follow right away; History catches up behind them.
  async setCoverage(orgs: string[], repos: string[]): Promise<void> {
    this.configure(await this.port.store.saveCoverage(orgs, repos));
    void this.refresh("history").catch(() => {});
    await this.refresh("live").catch(() => {});
  }

  // Where Next up looks, chosen in settings [NXT-04]. Only the live feed has Next up.
  async setNextUpSources(sources: Pick<AttentionConfig["nextUp"], "mine" | "orgs" | "repos">): Promise<void> {
    this.configure(await this.port.store.saveNextUpSources(sources));
    await this.refresh("live").catch(() => {});
  }

  // Which org issue fields Next up uses, chosen in settings [NXT-04]. Only the live feed has Next up.
  async setNextUpFields(fields: Partial<Record<FieldRole, string | null>>): Promise<void> {
    this.configure(await this.port.store.saveNextUpFields(fields));
    await this.refresh("live").catch(() => {});
  }

  // The single-select fields of every org Next up might pick from, merged by name, for settings [NXT-04]:
  // the orgs chosen, the owners of the repos chosen and of my projects, and of the issues it last showed.
  async issueFields(): Promise<IssueField[]> {
    await this.reloadConfig().catch(() => {});
    const { orgs, repos, nextUp } = this.config;
    const live = this.state.live?.attention;
    const shown = [...(live?.unclaimed ?? []), ...(live?.assigned ?? [])].filter((issue) => issue.forge !== "jira").map((issue) => issue.repo);
    const owners = [...orgs, ...nextUp.orgs, ...[...repos, ...nextUp.repos, ...this.state.projectRepos, ...shown].map((repo) => repo.split("/")[0])];
    return this.port.github.issueFields(uniqueKeys(owners));
  }

  // Bitbucket Cloud, chosen in settings [SRC-03]. Only the live feed has it.
  async setBitbucket(change: Partial<Pick<AttentionConfig["bitbucket"], "enabled" | "workspaces" | "repos">>): Promise<void> {
    this.configure(await this.port.store.saveBitbucket(change));
    await this.refresh("live").catch(() => {});
  }

  bitbucketStatus() {
    return this.port.bitbucket.status(this.config);
  }

  // Jira Cloud, chosen in settings [SRC-04]. Only the live feed has it.
  async setJira(change: Partial<Pick<AttentionConfig["jira"], "enabled" | "projects">>): Promise<void> {
    this.configure(await this.port.store.saveJira(change));
    await this.refresh("live").catch(() => {});
  }

  jiraStatus() {
    return this.port.jira.status();
  }

  checkJiraProject(name: string) {
    return this.port.jira.checkProject(name);
  }

  checkBitbucketRepo(repo: string) {
    return this.port.bitbucket.checkRepo(this.config, repo);
  }

  // I looked at these items, or opened them: their new-activity dot goes until someone else does something [ATT-25].
  async markSeen(keys: string[]): Promise<AttentionView> {
    const at = new Date(this.port.now()).toISOString();
    for (const key of keys) this.state.seen[key] = at;
    await this.save();
    return this.view();
  }

  // Replies on others' threads without a tag [ATT-17]. Only the live feed has them.
  async setFollowThreads(on: boolean): Promise<void> {
    this.configure(await this.port.store.saveFollowThreads(on));
    await this.refresh("live").catch(() => {});
  }

  // Only questions wait [WAI-01]. Only the live feed has threads.
  async setOnlyQuestionsWait(on: boolean): Promise<void> {
    this.configure(await this.port.store.saveOnlyQuestionsWait(on));
    await this.refresh("live").catch(() => {});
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

  // A repository group folded or unfolded, remembered like the grouping itself [NXT-14].
  async setRepoFolded(repo: string, folded: boolean): Promise<AttentionView> {
    const key = repo.toLowerCase();
    this.state.foldedRepos = [...this.state.foldedRepos.filter((other) => other !== key), ...(folded ? [key] : [])];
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
    const live = this.state.live?.attention;
    return { recent: live?.reviewers?.[repo] ?? [], login: live?.login ?? null };
  }

  // A change on GitHub from one tap [SAFE-01], answered with the list as it is after it.
  // GitHub's search takes seconds to show it, so its effect shows until a fetch can [FRESH-02]; no change (Undo) clears it.
  async act(key: string, work: () => Promise<void>, change: Change): Promise<AttentionView> {
    await work();
    const before = this.state.pending[key];
    const wasClosed = key in this.state.closedAsks;
    const at = new Date(this.port.now()).toISOString();
    if (change) this.state.pending[key] = { at, effect: change.kind === "finished" ? this.finished(key, at, change.notPlanned) : change };
    else delete this.state.pending[key];
    // History's search only finds closed issues assigned to me, so one Wrap up asked to close is kept here, its merged PRs
    // under it, for its week and its sessions' row; Undo forgets it [ATT-24, HIS-01].
    const effect = this.state.pending[key]?.effect;
    if (effect?.kind === "done" && this.state.history?.asks.some((ask) => ask.key === key)) this.state.closedAsks[key] = effect.item;
    else if (!change) delete this.state.closedAsks[key];
    await this.save();
    // Undo of a close brings back its ask once History is fetched, even after the close stopped pending [ATT-24].
    const history = change?.kind === "finished" || before?.effect.kind === "done" || (!change && wasClosed);
    this.followUp("live");
    if (history) this.followUp("history");
    return this.view();
  }

  // Into History if it's mine: a PR in my lists, or an issue assigned to me [HIS-01]. Else just off the lists.
  private finished(key: string, at: string, notPlanned?: boolean): Effect {
    const live = this.state.live?.attention;
    const source = live?.items.find((item) => item.key === key) ?? live?.assigned.find((issue) => issue.key === key);
    const ask = this.state.history?.asks.find((candidate) => candidate.key === key);
    // An issue Wrap up asked to close keeps my merged PRs under it, assigned to me or not [ATT-24, HIS-01].
    if (ask) return { kind: "done", item: { ...doneItem(source ?? this.askItem(ask), at, notPlanned), children: notPlanned ? [] : ask.prs } };
    return source ? { kind: "done", item: doneItem(source, at, notPlanned) } : { kind: "gone" };
  }

  // An issue Wrap up asked to close, not in the live feed's lists [ATT-24].
  private askItem(ask: CloseAsk): Item {
    return baseItem({ key: ask.key, section: "done", kind: "issue", repo: ask.repo, number: ask.number, title: ask.title, url: ask.url });
  }

  // A PR of mine the live feed saw merged, which History doesn't list yet, perhaps merged on GitHub: History is fetched
  // once its search has caught up, once per PR [FRESH-03]. Until then the live feed's own entry stands in (ownClosed).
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

  // One fetch once GitHub's search has caught up with the latest change, which ends what's pending.
  private followUp(id: FeedId): void {
    if (!this.port.backgroundRefreshes) return;
    this.followUps[id]?.();
    this.followUps[id] = this.port.setTimer(() => void this.refresh(id, true).catch(() => {}), SETTLE_MS);
  }

  // Concurrent callers share one refresh per feed. `fresh` won't share one that began before the call, which can't show a change just made.
  refresh(id: FeedId, fresh = false): Promise<void> {
    const feed = this.feeds[id];
    if (fresh && feed.inFlight) {
      feed.next ??= feed.inFlight.catch(() => {}).then(() => ((feed.next = null), this.refresh(id)));
      return feed.next;
    }
    // Starting and ending change what the view says is refreshing [FRESH-04].
    if (!feed.inFlight) this.changed();
    feed.inFlight ??= this.fetch(id).finally(() => ((feed.inFlight = null), this.changed()));
    return feed.inFlight;
  }

  private refreshStale(): Promise<unknown> {
    const stale = (["live", "history"] as const).filter((id) => this.isStale(id));
    return Promise.all(stale.map((id) => this.refresh(id).catch(() => {})));
  }

  private async fetch(id: FeedId): Promise<void> {
    const feed = this.feeds[id];
    feed.lastAttemptAt = this.port.now();
    // Any live refresh begun now meets what was wanted by now, scheduled, ⟳ or extra; the rest wait on.
    if (id === "live" && this.wants.some((want) => want.at <= feed.lastAttemptAt)) {
      this.wants = this.wants.filter((want) => want.at > feed.lastAttemptAt);
      this.planExtra();
    }
    try {
      await this.reloadConfig();
      const now = new Date(this.port.now());
      const fetchedAt = now.toISOString();
      if (id === "live") {
        this.state.live = { fetchedAt, attention: await this.fetchLive(now) };
        this.state.groups = rememberGroups(this.state.groups, this.state.live.attention.items, now, Math.max(this.config.mentionDays, this.config.historyWeeks * 7 + 7));
        this.followMerges();
      }
      else {
        const { open, ...history } = await this.fetchHistory(now);
        this.state.history = { fetchedAt, ...history };
        // Keep open, and an issue closed when asked, last as long as History's weeks: an ask missing from one fetch, while
        // someone's PR is open or a lookup failed, may come back. A closed one History lists itself needs no keeping [ATT-24].
        const since = historySince(now, this.config.historyWeeks, this.timeZone);
        for (const [key, mergedAt] of Object.entries(this.state.keptOpen)) if (mergedAt < since) delete this.state.keptOpen[key];
        const listed = new Set(this.state.history.items.map((item) => item.key));
        // Reopened on GitHub, it's open again: only a lookup that answered says so, so a failed one keeps it.
        for (const [key, item] of Object.entries(this.state.closedAsks)) if (listed.has(key) || open.has(key) || (item.closedAt ?? "") < since) delete this.state.closedAsks[key];
      }
      // Forget dismissals of items that are gone.
      const keys = new Set(this.items().map((item) => item.key));
      for (const key of Object.keys(this.state.dismissed)) if (!keys.has(key)) delete this.state.dismissed[key];
      // And changes GitHub now shows for itself.
      for (const [key, pending] of Object.entries(this.state.pending)) if (!isPending(pending, this.fetchedAt(), this.port.now())) delete this.state.pending[key];
      feed.error = null;
      await this.save();
    } catch (error) {
      feed.error = (error as Error).message;
      this.changed();
      console.error(`Attention Span ${id} refresh failed:`, feed.error);
      throw error;
    } finally {
      if (id === "live") this.followChecks();
    }
  }

  private async fetchLive(now: Date): Promise<Attention> {
    // Bitbucket is read alongside GitHub, and never fails the feed: its last good items stay, with what went wrong [SRC-03].
    const bitbucket = this.fetchBitbucket(now);
    // Jira the same, for Next up [SRC-04].
    const jira = this.fetchJira(now);
    // The asked issues come from History, not this refresh, so they're looked up meanwhile [ATT-24].
    const asked = this.askOff();
    const { data, details, unclaimed } = await this.fetchGitHub(now).catch(async (error: unknown) => {
      await this.keepGitHub(bitbucket, jira);
      throw error;
    });
    const own = ownClosed(data, data.viewer.login);
    const askOff = await asked;
    const found = classify({ data, details, config: this.config, now });
    const { items: bitbucketItems, error: bitbucketError, read } = await bitbucket;
    const items = bitbucketItems.length ? [...found.items, ...bitbucketItems].sort(order) : found.items;
    this.noteSeen(items, read);
    const { error: jiraError, ...fromJira } = await jira;
    // Jira's projects are somewhere to look, even with nowhere on GitHub [NXT-08, NXT-13].
    const from = unclaimed.from === "none" && jiraProjects(this.config).length ? "config" : unclaimed.from;
    return {
      ...found,
      items,
      ...withJira(found, fromJira),
      unclaimedFrom: from,
      ...(own.length ? { ownClosed: own } : {}),
      ...(askOff.length ? { askOff } : {}),
      ...(bitbucketError ? { bitbucketError } : {}),
      ...(jiraError ? { jiraError } : {}),
    };
  }

  private async fetchGitHub(now: Date) {
    const projectRepos = await this.projectRepos();
    const login = this.config.nextUp.mine ? await this.login() : null;
    const unclaimed = unclaimedSearches(this.config, projectRepos, login);
    const { data, details } = await this.searchLive(now, unclaimed.searches);
    this.state.changes = await this.port.github.changes(this.state.changes, data, now, this.config, () => this.state.changes.gotIt);
    return { data, details, unclaimed };
  }

  // GitHub failed: its last items stay, and Bitbucket's and Jira's still update, since they don't depend on it. The feed
  // keeps GitHub's error and its last fetch time [SRC-03, SRC-04].
  private async keepGitHub(bitbucket: Promise<{ items: Item[]; error?: string; read: boolean }>, jira: Promise<JiraIssues & { error?: string }>): Promise<void> {
    const [fromBitbucket, fromJira] = await Promise.all([bitbucket, jira]);
    const last = this.state.live;
    if (!last || (!this.config.bitbucket.enabled && jiraProjects(this.config).length === 0)) return;
    const isJira = (issue: NextUpIssue) => issue.forge === "jira";
    const github = {
      assigned: last.attention.assigned.filter((issue) => !isJira(issue)),
      unclaimed: last.attention.unclaimed.filter((issue) => !isJira(issue)),
      ...(last.attention.projects ? { projects: last.attention.projects.filter((project) => !project.id.startsWith("jira:")) } : {}),
    };
    const items = [...last.attention.items.filter((item) => item.target.forge !== "bitbucket"), ...fromBitbucket.items].sort(order);
    this.noteSeen(items, fromBitbucket.read);
    const { error: jiraError, ...issues } = fromJira;
    const { bitbucketError: _bitbucketError, jiraError: _jiraError, ...attention } = last.attention;
    this.state.live = {
      fetchedAt: last.fetchedAt,
      attention: { ...attention, items, ...withJira(github, issues), ...(fromBitbucket.error ? { bitbucketError: fromBitbucket.error } : {}), ...(jiraError ? { jiraError } : {}) },
    };
    await this.save();
  }

  // Jira's issues for Next up, or on failure the last good ones with the reason [SRC-04].
  private async fetchJira(now: Date): Promise<JiraIssues & { error?: string }> {
    if (jiraProjects(this.config).length === 0) return { assigned: [], unclaimed: [], projects: [] };
    try {
      return classifyJira(await this.port.jira.live(this.config, now));
    } catch (error) {
      const message = (error as Error).message;
      console.error("Attention Span Jira refresh failed:", message);
      const last = this.state.live?.attention;
      const jira = (issue: NextUpIssue) => issue.forge === "jira";
      return {
        assigned: (last?.assigned ?? []).filter(jira),
        unclaimed: (last?.unclaimed ?? []).filter(jira),
        projects: (last?.projects ?? []).filter((project) => project.id.startsWith("jira:")),
        error: message,
      };
    }
  }

  // Bitbucket's items, or on failure the last good ones with the reason [SRC-03]. `read` says the data really came from Bitbucket.
  private async fetchBitbucket(now: Date): Promise<{ items: Item[]; error?: string; read: boolean }> {
    if (!this.config.bitbucket.enabled) return { items: [], read: false };
    try {
      if (this.paseo) this.projectKeys = await this.port.paseo.projectKeys(this.paseo).catch(() => this.projectKeys);
      const data = await this.port.bitbucket.live(this.config, now, this.projectKeys);
      const items = classifyBitbucket({ data, config: this.config, now });
      this.followBitbucketMerges(items);
      return { items, read: true };
    } catch (error) {
      const message = (error as Error).message;
      console.error("Attention Span Bitbucket refresh failed:", message);
      return { items: (this.state.live?.attention.items ?? []).filter((item) => item.target.forge === "bitbucket"), error: message, read: false };
    }
  }

  // A PR of mine that left Bitbucket's open list was merged or declined there: History is fetched, so a merge reaches
  // History and Wrap up within minutes rather than at the daily fetch [BB-02, FRESH-03].
  private followBitbucketMerges(items: Item[]): void {
    const mine = (item: Item) => item.target.forge === "bitbucket" && item.kind === "pr" && !item.target.stack?.[0]?.review;
    const listed = new Set(items.filter(mine).map((item) => item.key));
    if ((this.state.live?.attention.items ?? []).some((item) => mine(item) && !listed.has(item.key))) this.followUp("history");
  }

  // Items first seen with a forge are marked seen at once, so turning Bitbucket on lights up nothing; later ones are new
  // until I look. What's gone is forgotten [ATT-25].
  private noteSeen(items: Item[], bitbucketRead: boolean): void {
    const at = new Date(this.port.now()).toISOString();
    for (const forge of ["github", "bitbucket"] as const) {
      if (this.state.seenForges.includes(forge) || (forge === "bitbucket" && !bitbucketRead)) continue;
      for (const item of items) if ((item.target.forge ?? "github") === forge) this.state.seen[item.key] ??= at;
      this.state.seenForges.push(forge);
    }
    const keys = new Set(items.map((item) => item.key));
    for (const key of Object.keys(this.state.seen)) if (!keys.has(key)) delete this.state.seen[key];
  }

  // History is fetched daily, so the issues it asks about are looked up again with each live refresh: one closed since,
  // or with anyone's PR open for it, stops asking until History says otherwise [ATT-24, GH-01]. One that can't be looked
  // up keeps asking.
  private async askOff(): Promise<string[]> {
    const asks = this.state.history?.asks ?? [];
    if (asks.length === 0) return [];
    const found = await this.port.github.issues(asks.map((ask) => ({ repo: ask.repo, number: ask.number }))).catch(() => ({}) as Record<string, ReferencedIssue>);
    return asks
      .filter((ask) => {
        const issue = Object.entries(found).find(([key]) => key.toLowerCase() === ask.key.toLowerCase())?.[1];
        return issue && (issue.state !== "OPEN" || (issue.closedByPullRequestsReferences?.nodes ?? []).some((pr) => pr.state === "OPEN"));
      })
      .map((ask) => ask.key);
  }

  // The account gh is signed in as, for My repos [NXT-04]. Asked once, unless the last fetch already says.
  private async login(): Promise<string> {
    return this.state.live?.attention.login || (await this.port.github.login());
  }

  // My Paseo projects' GitHub repos, where Next up looks when no repos are chosen [NXT-08].
  // Without a connection yet, or if listing fails, the last list is used.
  private async projectRepos(): Promise<string[]> {
    if (this.paseo) {
      try {
        this.state.projectRepos = await this.port.paseo.projectRepos(this.paseo);
      } catch (error) {
        console.error("Couldn't list Paseo projects:", error);
      }
    }
    return this.state.projectRepos;
  }

  // History, the issues to ask about closing, and which issues my merged PRs refer to were found open [ATT-24].
  private async fetchHistory(now: Date): Promise<{ items: Item[]; asks: CloseAsk[]; open: Set<string> }> {
    const bitbucket = this.fetchBitbucketHistory(now);
    const data = await this.port.github.history(this.config, now, this.timeZone);
    const open = new Set(Object.entries(data.referenced ?? {}).flatMap(([key, issue]) => (issue.state === "OPEN" ? [key] : [])));
    const fromBitbucket = await bitbucket;
    const github = classifyHistory(data);
    return { items: fromBitbucket.length ? [...github, ...fromBitbucket].sort(order) : github, asks: classifyCloseAsks(data), open };
  }

  // Bitbucket's History, read alongside GitHub's; a failure never fails History, and keeps its last good items [BB-02].
  private async fetchBitbucketHistory(now: Date): Promise<Item[]> {
    if (!this.config.bitbucket.enabled) return [];
    try {
      if (this.paseo) this.projectKeys = await this.port.paseo.projectKeys(this.paseo).catch(() => this.projectKeys);
      const since = historySince(now, this.config.historyWeeks, this.timeZone);
      return classifyBitbucketHistory(await this.port.bitbucket.history(this.config, since, now, this.projectKeys));
    } catch (error) {
      console.error("Attention Span Bitbucket History failed:", (error as Error).message);
      return (this.state.history?.items ?? []).filter((item) => item.target.forge === "bitbucket");
    }
  }

  // Whether the gh login may read projects, asked at most hourly, or now when Settings asks [NXT-12]. On only when GitHub
  // actually returns the viewer's projects, as a partial answer with errors isn't a yes. Any attempt counts toward the
  // hour, so an outage doesn't add a probe to every refresh, and it's given PROBE_TIMEOUT_MS, so a stuck gh can't hold up
  // the refresh waiting on it. Settings and a refresh asking at once share one probe [GH-01].
  // What went wrong reading projects on the last refresh, while they're on, like boards an org's SSO hides, rides along for
  // Settings; a later probe that works doesn't clear it, only a refresh that reads them cleanly.
  async projectsAccess(force = false): Promise<ProjectsAccess> {
    const access = await this.probeProjects(force);
    return this.projectsWarning ? { ...access, warning: this.projectsWarning } : access;
  }

  private async probeProjects(force: boolean): Promise<ProjectsAccess> {
    if (this.projectsProbe) return this.projectsProbe;
    if (!force && this.port.now() - this.projects.checkedAt < PROJECTS_CHECK_MS) return this.projects.access;
    this.projectsProbe = (async () => {
      const answer = probeAnswer(await this.port.github.probeProjects(), this.projects.access.state);
      if (answer.error) console.error("Couldn't read projects:", answer.error);
      this.projects = { access: { ...answer, token: tokenSource() }, checkedAt: this.port.now() };
      return this.projects.access;
    })().finally(() => (this.projectsProbe = null));
    return this.projectsProbe;
  }

  // The live searches, reading projects when they can, and what went wrong with them for Settings [NXT-12].
  private async searchLive(now: Date, unclaimed: UnclaimedSearch[]): Promise<{ data: LiveResult; details: Details }> {
    // Only Next up's searches wait for the check; the rest start now [GH-01].
    const on = this.probeProjects(false).then((access) => access.state === "on", () => false);
    // What goes wrong reading projects this refresh.
    const problems: string[] = [];
    const failed = (failure: string) => (this.projects = { access: { ...projectsFailure(failure), token: tokenSource() }, checkedAt: this.port.now() });
    try {
      const found = await this.port.github.live(this.config, now, unclaimed, { on, problems, failed });
      if (await on) this.projectsWarning = projectsWarning(problems);
      return found;
    } catch (error) {
      // Another search failing doesn't lose what went wrong with projects so far; it can't say they went well either.
      if ((await on) && problems.length) this.projectsWarning = projectsWarning(problems);
      throw error;
    }
  }

  private async reloadConfig(): Promise<void> {
    try {
      this.configure(await this.port.store.loadConfig());
      this.configError = null;
    } catch (error) {
      this.configError = (error as Error).message;
      this.changed();
      throw error;
    }
    if (this.timer && this.intervalMinutes !== this.config.refreshMinutes) this.schedule();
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
      void this.refresh("live").catch(() => {});
      if (this.isStale("history")) void this.refresh("history").catch(() => {});
    };
    next();
  }

  // Older than the feed's schedule, and not failed within the last few minutes.
  private isStale(id: FeedId): boolean {
    const maxAgeSeconds = id === "live" ? this.config.refreshMinutes * 60 : HISTORY_MAX_AGE_SECONDS;
    const fetchedAt = this.state[id]?.fetchedAt;
    const now = this.port.now();
    const old = !fetchedAt || now - new Date(fetchedAt).getTime() >= maxAgeSeconds * 1000;
    return old && now - this.feeds[id].lastAttemptAt >= RETRY_MS;
  }

  private items(): Item[] {
    return [...(this.state.live?.attention.items ?? []), ...(this.state.history?.items ?? [])];
  }

  // Feeds finish independently; saves go one at a time so an older snapshot never lands last. Every change to the state
  // saves, so it counts here.
  private save(): Promise<void> {
    this.changed();
    this.saving = this.saving.catch(() => {}).then(() => this.port.store.saveState(this.state));
    return this.saving;
  }

  private fetchedAt(): Record<FeedId, string | null> {
    return { live: this.state.live?.fetchedAt ?? null, history: this.state.history?.fetchedAt ?? null };
  }

  // The repositories the New issue sheet offers: the ones covered, from my projects and what's on screen [ISS-01].
  private newIssueRepos(attention: Attention | null): string[] {
    // New issue files on GitHub, so Bitbucket's repositories aren't offered [SRC-03].
    const shown = [...(attention?.items ?? []), ...(this.state.history?.items ?? [])].filter((item) => item.target.forge !== "bitbucket").map((item) => item.repo);
    // Jira's projects aren't repositories to file in [SRC-04].
    const issues = [...(attention?.unclaimed ?? []), ...(attention?.assigned ?? [])].filter((issue) => issue.forge !== "jira").map((issue) => issue.repo);
    return newIssueRepos(this.config, this.state.projectRepos, [...shown, ...issues], attention?.login ?? null);
  }

  // History's asks, less those kept open since their latest merge, and an issue I just closed until History shows it [ATT-24].
  private closeAsks(pending: Record<string, Pending>): CloseAsk[] {
    const off = (key: string) => ["done", "gone"].includes(pending[key]?.effect.kind ?? "");
    return (this.state.history?.asks ?? []).filter((ask) => !off(ask.key) && !((this.state.keptOpen[ask.key] ?? "") >= ask.mergedAt));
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

  // Someone else did something on it since I last looked [ATT-25].
  private unread(item: Item): boolean {
    const activity = Date.parse(item.othersActivityAt);
    if (!(activity > 0)) return false;
    const seen = this.state.seen[item.key];
    return !seen || activity > Date.parse(seen);
  }

  private view(): AttentionView {
    const status = (id: FeedId): FeedStatus => ({
      fetchedAt: this.state[id]?.fetchedAt ?? null,
      refreshing: this.feeds[id].inFlight !== null,
      error: this.feeds[id].error ?? this.configError,
    });
    // When the live feed is next refreshed by itself, so the screen reads the view soon after [FRESH-01, FRESH-04].
    const nextAt = Math.min(this.timer ? this.tickAt : Infinity, this.extra?.at ?? Infinity);
    const now = this.port.now();
    const pending = Object.fromEntries(Object.entries(this.state.pending).filter(([, entry]) => isPending(entry, this.fetchedAt(), now)));
    const live = this.state.live?.attention ?? null;
    const shown = applyPending(live && { ...live, items: live.items.map((item) => (this.unread(item) ? { ...item, unread: true as const } : item)) }, this.historyItems(), pending);
    return buildView(
      shown.attention,
      shown.history,
      this.state.dismissed,
      {
      feeds: { live: { ...status("live"), ...(Number.isFinite(nextAt) ? { nextAt: new Date(nextAt).toISOString() } : {}) }, history: status("history") },
      scopes: this.state.scopes,
      sources: this.state.sources,
      projectFilter: this.state.projectFilter,
      unclaimedByRepo: this.state.unclaimedByRepo,
      foldedRepos: this.state.foldedRepos,
      historyFilter: this.state.historyFilter,
      groups: Object.fromEntries(Object.entries(this.state.groups).map(([key, group]) => [key, group.keys])),
      config: this.config,
      pending: Object.keys(pending).length,
      ...(shown.attention?.bitbucketError ? { bitbucketError: shown.attention.bitbucketError } : {}),
      ...(shown.attention?.jiraError ? { jiraError: shown.attention.jiraError } : {}),
      newIssue: { repos: this.newIssueRepos(shown.attention), ...this.state.newIssue },
      kept: this.state.kept,
      closeAsks: this.closeAsks(pending),
      revision: this.revision,
      },
      this.state.changes,
      new Date(now),
      this.timeZone,
    );
  }
}

// GitHub's and Jira's issues in one Next up, each list in NXT-02's order: priority by its own place in its own tracker's order,
// then age [SRC-04, NXT-02]. GitHub's order within itself is kept where ranks tie.
export function withJira(github: Pick<Attention, "assigned" | "unclaimed" | "projects">, jira: JiraIssues): Pick<Attention, "assigned" | "unclaimed" | "projects"> {
  if (jira.assigned.length === 0 && jira.unclaimed.length === 0) return { assigned: github.assigned, unclaimed: github.unclaimed, ...(github.projects ? { projects: github.projects } : {}) };
  const merge = (a: NextUpIssue[], b: NextUpIssue[]) => {
    const out: NextUpIssue[] = [];
    let [i, j] = [0, 0];
    const before = (x: NextUpIssue, y: NextUpIssue) => (x.priorityRank ?? Infinity) - (y.priorityRank ?? Infinity) || x.createdAt.localeCompare(y.createdAt);
    while (i < a.length || j < b.length) out.push(j >= b.length || (i < a.length && before(a[i], b[j]) <= 0) ? a[i++] : b[j++]);
    return out;
  };
  return {
    assigned: merge(github.assigned, jira.assigned),
    unclaimed: merge(github.unclaimed, jira.unclaimed),
    projects: [...(github.projects ?? []), ...jira.projects],
  };
}
