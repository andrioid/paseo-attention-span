import { openExternalUrl, type PluginScreenProps, usePaseo } from "@getpaseo/plugin/client";
import { type ToastApi, useToast } from "@getpaseo/plugin/client/ui";
import { hashKey, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  type ActionId,
  type AgentSummary,
  type AttentionView,
  can,
  type DismissTab,
  type FailingChecks,
  type HistoryFilter,
  type IssueCloseReason,
  type Item,
  type NextUpIssue,
  type Target,
  type Viewer,
  type WrapItem,
} from "../shared/attention";
import { type AttentionConfig, savedCodeRepos, type SessionKind } from "../shared/config";
import { summarizeRerun } from "../shared/checks";
import { ALL_NOTES, ALL_WRAP } from "../shared/got-it";
import { type ArchiveOutcome, archiveTarget, type KeptRow, keptText } from "../shared/archive";
import { parseKey, repoPlace } from "../shared/identity";
import { actionUrl } from "../shared/item-view";
import type { FilterChange } from "../shared/next-up-filter";
import { ACTION_SESSION, renderPrompt } from "../shared/prompts";
import { asReason, closeReasons, numberOf } from "../shared/words";
import { wordsAt } from "../shared/systems";
import * as rpc from "../shared/rpc";
import { VIEW_QUERY_KEY, writeView } from "./data";
import { type FetchDetails, fetchTarget, itemDetailsQueries } from "./details";
import { type Calls, useCalls } from "./calls";
import { type Checkout, codeRepoOf, type Created, createdResult, findCheckout, SESSIONS_QUERY_KEY, stamp, startSession, usableCodeRepos, writeSessions } from "./sessions";
import { type SessionSource, useSessionSource } from "./session-source";
import { type SessionEntries, type SessionResult, sessionsOf } from "../shared/session-cache";
import { closedBranches } from "../shared/linked-sessions";

// A start held back until I say where the issue's code lives [SES-07]: none or several saved for its source, or `missing`,
// one no Paseo project has.
export interface Placing {
  itemKey: string;
  kind: SessionKind;
  target: Target;
  saved: string[];
  missing?: string;
  restart?: { prompt?: string; profileId?: string | null };
  before?: () => Promise<AttentionView>;
}

// Session options, before it starts [SES-02].
export interface OptionsSpec {
  itemKey: string;
  title: string;
  kind: SessionKind;
  target: Target;
  // Claims an issue first [NXT-05].
  before?: () => Promise<AttentionView>;
}

// What the options sheet starts with [SES-02].
export interface OptionsChoice {
  prompt: string;
  // Regenerate the default prompt for a different checkout. Keep a prompt the user wrote.
  generatedPrompt?: boolean;
  checkout: Checkout;
  // Null for Paseo's default; left out, config.json's.
  profileId?: string | null;
  workspaceId?: string;
}

// Something I just did, offered for undo until the tab changes [ATT-08, ATT-14].
export interface Undoable {
  id: number;
  text: string;
  dismissal?: boolean;
  undo: () => Promise<AttentionView>;
  // What its button says, where it isn't Undo.
  label?: string;
}

// What an action's work learned, written as it arrives: the view after it, and what Paseo confirmed it did [FRESH-04].
export interface Answer {
  cleanup?: boolean;
  view?: AttentionView;
  sessions?: SessionResult;
}
export type Write = (answer: Answer) => void;
// An action, run the one way [FRESH-04]: undefined when it failed, as a toast has said.
export type Settle = <T>(key: string | null, label: string, work: (write: Write) => Promise<T>) => Promise<T | undefined>;
// A start with no card for it, from a sheet of its own: true once started.
export type StartElsewhere = (make: (source: SessionSource, write: Write) => Promise<Created>) => Promise<boolean>;

// What a card and its sheet can do.
export interface Actions {
  agents: AgentSummary[];
  startWithOptions: (spec: OptionsSpec) => void;
  busy: ReadonlySet<string>;
  config: AttentionConfig;
  viewer: Viewer | null;
  fetchDetails: FetchDetails;
  act: (item: Item, action: ActionId) => void;
  requestReviewers: (item: Item, reviewers: string[]) => void;
  // Without the failing checks, it finds them first: Rerun pressed before the sheet had the failing checks.
  rerun: (item: Item, failing?: FailingChecks[]) => void;
  acknowledge: (item: Item, commentIds: string[]) => void;
  // `issue`: Close's tick box, closing the issue leading the card too [PRS-16].
  confirm: (item: Item, action: "merge" | "mergeStack" | "close", comment?: string, issue?: boolean, askStack?: () => void) => void;
  dismiss: (item: Item) => void;
  gotItAll: (items: Item[]) => void;
  openAgent: (agentId: string) => void;
}

function issueTarget(issue: NextUpIssue): Target {
  return { kind: "issue", repo: issue.repo, number: issue.number, title: issue.title, url: issue.url, defaultBranch: issue.defaultBranch };
}

// The plugin's requests the screen's actions make.
const SCREEN_RPCS = {
  dismissItem: rpc.dismissItem,
  undismissItem: rpc.undismissItem,
  restoreDismissed: rpc.restoreDismissed,
  gotIt: rpc.gotIt,
  gotItHost: rpc.gotItHost,
  setHistoryFilter: rpc.setHistoryFilter,
  archiveSessions: rpc.archiveSessions,
  archiveWorktree: rpc.archiveWorktree,
  dismissKept: rpc.dismissKept,
  setScopes: rpc.setScopes,
  setSources: rpc.setSources,
  setProjectFilter: rpc.setProjectFilter,
  setUnclaimedByRepo: rpc.setUnclaimedByRepo,
  closeIssue: rpc.closeIssue,
  reopenIssue: rpc.reopenIssue,
  keepOpen: rpc.keepOpen,
  updateBranch: rpc.updateBranch,
  mergePullRequest: rpc.mergePullRequest,
  closePullRequest: rpc.closePullRequest,
  reopenPullRequest: rpc.reopenPullRequest,
  claimIssue: rpc.claimIssue,
  unclaimIssue: rpc.unclaimIssue,
  setReady: rpc.setReady,
  setAutoMerge: rpc.setAutoMerge,
  react: rpc.react,
  requestReviewers: rpc.requestReviewers,
  rerunFailed: rpc.rerunFailed,
  itemDetails: rpc.itemDetails,
  setCodeRepo: rpc.setCodeRepo,
  takeBackStart: rpc.takeBackStart,
  checkoutRound: rpc.checkoutRound,
  sessionContext: rpc.sessionContext,
  defaultBranch: rpc.defaultBranch,
  readyProviders: rpc.readyProviders,
};

// What the screen's actions reach: the plugin's server, the app's query client the screen and the sidebar read, Paseo and
// its sessions, the toasts and the navigation. Read anew for each action, as the screen renders with the latest.
export interface ScreenEnv {
  onChange?: () => void;
  calls: Calls<typeof SCREEN_RPCS>;
  queryClient: QueryClient;
  paseo: ReturnType<typeof usePaseo>;
  sessionSource: SessionSource | null;
  toast: ToastApi;
  navigation?: PluginScreenProps["navigation"];
}

// What the screen shows of its actions: the cards still busy, the Undo rows, and the sheets a start asks with.
export interface ScreenActionsState {
  busy: ReadonlySet<string>;
  undoable: Undoable[];
  placing: Placing | null;
  options: OptionsSpec | null;
}

// Everything the screen does on GitHub and in Paseo: each card's change runs on its own, with Undo where it can be taken
// back; sessions start here, and Wrap up archives here.
export function useItemActions(attention: { data?: AttentionView }, navigation?: PluginScreenProps["navigation"], onChange?: () => void) {
  const env: ScreenEnv = { onChange, calls: useCalls(SCREEN_RPCS), queryClient: useQueryClient(), paseo: usePaseo(), sessionSource: useSessionSource(attention.data), toast: useToast(), navigation };
  // One per screen, reading what the screen rendered last.
  const [actions] = useState(() => screenActions(env));
  useEffect(() => actions.rendered(env));
  const state = useSyncExternalStore(actions.subscribe, actions.state);
  return { ...actions, ...state };
}

const BUSY_QUERY_KEY = ["attention-span", "busy"];
const BUSY_HASH = hashKey(BUSY_QUERY_KEY);

// The same, outside React: what the screen's taps do, and what it shows of them, kept here until it changes.
export function screenActions(first: ScreenEnv) {
  let env = first;
  const envNow = () => env;
  const { queryClient } = envNow();
  // What's busy is the app's, not one screen's: a chat's footer and the screen wait for each other's changes [SES-12].
  // Nothing observes it as a query, so it's kept for as long as the app runs, not dropped from the cache mid-change.
  queryClient.setQueryDefaults(BUSY_QUERY_KEY, { gcTime: Infinity });
  const busyNow = () => queryClient.getQueryData<ReadonlySet<string>>(BUSY_QUERY_KEY) ?? new Set<string>();
  let state: ScreenActionsState = { busy: busyNow(), undoable: [], placing: null, options: null };
  const listeners = new Set<() => void>();
  const set = (change: (state: ScreenActionsState) => Partial<ScreenActionsState>) => {
    state = { ...state, ...change(state) };
    for (const listener of listeners) listener();
  };
  const setBusy = (next: (busy: ReadonlySet<string>) => ReadonlySet<string>) => {
    const busy = next(busyNow());
    queryClient.setQueryData(BUSY_QUERY_KEY, busy);
    set(() => ({ busy }));
  };
  const setUndoable = (next: Undoable[] | ((rows: Undoable[]) => Undoable[])) => set(({ undoable }) => ({ undoable: typeof next === "function" ? next(undoable) : next }));
  const setPlacing = (placing: Placing | null) => set(() => ({ placing }));
  const setOptions = (options: OptionsSpec | null) => set(() => ({ options }));
  const calls = () => envNow().calls;
  const toast: ToastApi = { show: (...args) => envNow().toast.show(...args), error: (message) => envNow().toast.error(message) };
  const fetchDetails: FetchDetails = (input) => calls().itemDetails(input);
  const fetchContext = (input: Parameters<ScreenEnv["calls"]["sessionContext"]>[0]) => calls().sessionContext(input);
  const defaultBranch = async (repo: string) => (await calls().defaultBranch({ repo })).name;
  const fetchProviders = () =>
    calls()
      .readyProviders({})
      .then((result) => result.providers);
  // Bumped when the tab changes and its Undo rows go, so a change still running then adds none to the next tab [ATT-08].
  const undoTab = { current: 0 };
  const viewNow = () => queryClient.getQueryData<AttentionView>(VIEW_QUERY_KEY);
  const hostsNow = () => viewNow()?.hosts;
  const prOf = (item: Item) => wordsAt(item.target.repo, hostsNow()).pr;

  // Every action runs here, so that when it finishes, everything that shows what it changed already does: the screen, the
  // sidebar's count, every tab [FRESH-04]. Busy while it runs (the card's spinner), and nothing changes before its answer:
  // no guess to take back. Views asked for before it are cancelled; each answer is written as it arrives, the view keeping
  // whichever the server answered last and Paseo's entries stamped then, so nothing fetched before can undo it.
  const write: Write = ({ view, sessions }) => {
    if (view) writeView(queryClient, view);
    if (sessions) {
      writeSessions(queryClient, sessions, stamp());
      envNow().sessionSource?.learn?.(sessions);
    }
  };
  const settle: Settle = async (key, label, work) => {
    if (key) setBusy((keys) => new Set(keys).add(key));
    try {
      await queryClient.cancelQueries({ queryKey: VIEW_QUERY_KEY });
      const changed = envNow().onChange;
      let advanced = false;
      const result = await work((update) => {
        write(update);
        if (!update.cleanup) advanced = true;
      });
      if (key && advanced) changed?.();
      return result;
    } catch (error) {
      toast.error(`${label} failed: ${(error as Error).message}`);
      return undefined;
    } finally {
      if (key) setBusy((keys) => new Set([...keys].filter((other) => other !== key)));
    }
  };

  // A change from one tap, without confirming: Undo instead, where it can be taken back [SAFE-01, ATT-08, ATT-14].
  // The server answers each with the list after it, so nothing needs a refresh.
  function change(key: string, label: string, work: () => Promise<AttentionView>, done: string, undo?: () => Promise<AttentionView>, dismissal?: boolean) {
    const tab = undoTab.current;
    void settle(key, label, async (write) => {
      write({ view: await work() });
      if (!undo) return toast.show(done, { variant: "success" });
      if (tab !== undoTab.current) return;
      const id = Date.now() + Math.random();
      setUndoable((rows) => [...rows, { id, text: done, undo, dismissal }]);
    });
  }

  function openAgent(agentId: string) {
    const { navigation } = envNow();
    if (navigation?.openAgent) navigation.openAgent({ agentId });
    else toast.show("Session started. Open it from the sidebar.", { variant: "success" });
  }

  // A session started on an item leaves me here, so I can start several in a row; the item's card offers Open session
  // [SES-10]. Paseo's own entries for the agent and its worktree are written before the spinner stops, so the card offers
  // it at once and Next up's issue is in In progress, without waiting for Paseo's stream [FRESH-04, SES-11].
  async function startOn(write: Write, itemKey: string, kind: SessionKind, target: Target, config: AttentionConfig, choice: OptionsChoice): Promise<Created> {
    const created = await startSession(envNow().paseo, envNow().sessionSource!, {
      itemKey,
      kind,
      target,
      config,
      hosts: hostsNow(),
      fetchProviders,
      checkoutRound: (input) => calls().checkoutRound(input),
      ...choice,
    });
    write({ sessions: createdResult(created) });
    toast.show(`Session started on ${numberOf(target, hostsNow())}`, { variant: "success" });
    return created;
  }

  // The item's open sessions now, for the prompt to name and Options to mark [SES-02, SES-15].
  function sessionsOn(itemKey: string): AgentSummary[] {
    const entries = queryClient.getQueryData<SessionEntries>(SESSIONS_QUERY_KEY);
    return entries ? sessionsOf(entries, closedBranches(viewNow() ?? {})).filter((agent) => agent.itemKey === itemKey) : [];
  }

  // One tap: start a session with defaults [SES-01]. An open one is offered first, by the card [SES-03].
  async function startWithDefaults(itemKey: string, kind: SessionKind, target: Target, before?: () => Promise<AttentionView>) {
    const view = viewNow();
    if (!view) return;
    await settle(itemKey, "Starting the session", (write) => startNow(write, itemKey, kind, target, view.config, before));
  }

  // Straight to the one repository its code is known to live in, else it asks; `repo` is one just picked [SES-07]. Gone
  // there on its own, the start can be moved to another one right after [SES-14].
  async function startNow(
    write: Write,
    itemKey: string,
    kind: SessionKind,
    target: Target,
    config: AttentionConfig,
    before?: () => Promise<AttentionView>,
    repo?: string,
    restart?: Placing["restart"],
  ) {
    const saved = target.kind === "issue" ? savedCodeRepos(config, target.repo) : [];
    // With saved ones but none on a host that's on, it asks.
    const usable = usableCodeRepos(saved, hostsNow());
    const goes = repo ?? (saved.length && !usable.length ? null : codeRepoOf(target, usable));
    // Ask where an issue's code lives before claiming it, so a failed start doesn't leave it taken [SES-07].
    if (!goes) return setPlacing({ itemKey, kind, target, saved, before });
    const checkout = await findCheckout(envNow().paseo, target, goes, defaultBranch);
    if (!checkout.project && target.kind === "issue") return setPlacing({ itemKey, kind, target, saved, missing: checkout.repo, before, restart });
    const tab = undoTab.current;
    if (before) write({ view: await before() });
    const prompt = restart?.prompt ?? renderPrompt(kind, target, (await fetchContext({ kind, target })).context, config, hostsNow(), sessionsOn(itemKey), checkout.repo);
    const created = await startOn(write, itemKey, kind, target, config, { prompt, checkout, profileId: restart?.profileId });
    if (!repo && saved.length && tab === undoTab.current) offerChangeRepo(created, checkout.repo, { itemKey, kind, target, saved });
  }

  // The same correction for a one-tap start and Start another session in a new worktree [SES-14].
  function offerChangeRepo(created: Created, repo: string, placing: Placing) {
    const { itemKey, target } = placing;
    const changeRepo = async () => {
      const item = { itemKey, title: target.title, repo: target.repo, number: target.number, kind: target.kind };
      const outcome = await calls().takeBackStart({ agentId: created.agent.id, item });
      write(archived(outcome));
      if (!outcome.ok) throw new Error(outcome.reason === "working" ? outcome.message : "it couldn't be stopped");
      // Whatever it wrote keeps its worktree, to look at or archive from Wrap up [ATT-22].
      for (const kept of outcome.kept) toast.show(`Kept ${kept.name} in Wrap up: ${keptText(kept)}`);
      setPlacing(placing);
      return outcome.view;
    };
    setUndoable((rows) => [...rows, { id: Date.now() + Math.random(), text: `Started in ${repoPlace(repo).path}`, label: "Change repo", undo: changeRepo }]);
  }

  // A repository picked for an issue's code: saved for its source, then started there [SES-07].
  function place(codeRepo: string) {
    if (!state.placing) return;
    const { itemKey, kind, target, before, restart } = state.placing;
    setPlacing(null);
    void settle(itemKey, "Starting the session", async (write) => {
      const next = await calls().setCodeRepo({ issueRepo: target.repo, codeRepo });
      write({ view: next });
      await startNow(write, itemKey, kind, target, next.config, before, codeRepo, restart);
    });
  }

  // A start with no card for it (a new issue, feedback), written like any other, then opened, or it'd be hard to find
  // [FRESH-04, ISS-01, FB-01].
  const startElsewhere: StartElsewhere = async (make) => {
    const created = await settle(null, "Starting the session", async (write) => {
      const created = await make(envNow().sessionSource!, write);
      write({ sessions: createdResult(created) });
      return created;
    });
    if (created) openAgent(created.agent.id);
    return !!created;
  };

  // The options sheet's Start, which stays open with its spinner until the session is written, or the start failed
  // [SES-02, FRESH-04]. True once started.
  async function startWithChoice(spec: OptionsSpec, choice: OptionsChoice): Promise<boolean> {
    const view = viewNow();
    if (!view) return false;
    const { itemKey, kind, target, before } = spec;
    const tab = undoTab.current;
    const started = await settle(itemKey, "Starting the session", async (write) => {
      if (before) write({ view: await before() });
      const created = await startOn(write, itemKey, kind, target, view.config, choice);
      if (target.kind === "issue" && !choice.workspaceId && tab === undoTab.current) {
        const saved = savedCodeRepos(view.config, target.repo);
        if (saved.length)
          offerChangeRepo(created, choice.checkout.repo, { itemKey, kind, target, saved, restart: { prompt: choice.generatedPrompt ? undefined : choice.prompt, profileId: choice.profileId } });
      }
      return true;
    });
    return !!started;
  }

  // What an archive archived, written as gone with the view after it, so its Wrap up row is gone when the spinner stops
  // [ATT-22, FRESH-04].
  const archived = (outcome: ArchiveOutcome): Answer => ({
    cleanup: true,
    view: outcome.view,
    ...(outcome.ok ? { sessions: { archivedAgents: outcome.archivedAgents, archivedWorkspaces: outcome.archivedWorkspaces } } : {}),
  });

  // Archive sessions, with the busy key that makes it wait for Archive all clean and the other way round [ATT-22].
  // No Undo: Paseo's SDK can't restore a workspace and its agents, so the sheet is the safeguard instead.
  // `terminals` are the ones the confirm sheet named; archiving closes no other.

  async function archiveRows(items: WrapItem[], confirm: boolean, key = ALL_WRAP, terminals: string[] = []): Promise<ArchiveOutcome | null> {
    if (items.length === 0) return null;
    const outcome = await settle(key, "Archive", async (write) => {
      const outcome = await calls().archiveSessions({ targets: items.map(archiveTarget), confirm, terminals });
      write(archived(outcome));
      if (outcome.ok) {
        const sessions = new Set(items.flatMap((item) => item.wrap.sessions.map((session) => session.id))).size;
        // A worktree that stayed lingers as a row saying why; the toast only confirms [ATT-22].
        const kept = outcome.kept.length ? ` · ${outcome.kept.length === 1 ? "worktree" : "worktrees"} kept` : "";
        toast.show(`${sessions === 1 ? `Archived the session on ${numberOf(items[0], hostsNow())}` : `Archived ${sessions} sessions`}${kept}`, { variant: "success" });
      } else if (outcome.reason === "working") {
        toast.error(`Couldn't archive: ${outcome.message}`);
      }
      return outcome;
    });
    return outcome ?? null;
  }

  // A kept worktree tried again on its own: Archive worktree, or Try again [ATT-22].
  async function archiveWorktree(row: KeptRow, confirm: boolean, terminals: string[] = []): Promise<ArchiveOutcome | null> {
    const outcome = await settle(`kept:${row.workspaceId}`, "Archive", async (write) => {
      const outcome = await calls().archiveWorktree({ workspaceId: row.workspaceId, confirm, terminals });
      write(archived(outcome));
      if (outcome.ok && !outcome.kept.length) toast.show(`Archived ${row.name}`, { variant: "success" });
      else if (!outcome.ok && outcome.reason === "working") toast.error(`Couldn't archive: ${outcome.message}`);
      return outcome;
    });
    return outcome ?? null;
  }

  function itemActions(view: AttentionView, agents: AgentSummary[]): Actions {
    // Close a PR of mine, the stack's top where it's in one, and the issue leading its card too where I ticked that, as not
    // planned, both with my comment. Done by the PR's key, so the card keeps the rest of its PRs. Each that closed is said and
    // undone on its own, so a PR closed before its issue failed keeps its Undo, and an Undo tried again reopens only what's
    // still closed [PRS-16, ATT-14].
    function closing(item: Item, comment?: string, also?: boolean) {
      const target = item.closes ?? item.target;
      const key = target.key ?? item.key;
      const issue: Target | null = also && item.kind === "issue" ? { kind: "issue", repo: item.repo, number: item.number, title: item.title, url: item.url } : null;
      const reason = issue && closeReasons(issue.repo, hostsNow()).includes("not_planned") ? ("not_planned" as const) : undefined;
      const reopens = can(view, target.repo, "reopen");
      const tab = undoTab.current;
      const closed = { pr: false, issue: false };
      // Said, with its Undo where there's one, for whatever closed, before the card stops being busy.
      const said = () => {
        if (!closed.pr) return;
        const names = [`${wordsAt(target.repo, hostsNow()).pr} ${target.number}`, ...(closed.issue ? [numberOf(issue!, hostsNow())] : [])];
        const done = `${names.join(" and ")} closed`;
        if ((!reopens && !closed.issue) || tab !== undoTab.current) {
          toast.show(done, { variant: "success" });
          return;
        }
        const undo = async () => {
          let shown: AttentionView | undefined;
          if (reopens && closed.pr) {
            shown = await calls().reopenPullRequest({ key, target });
            closed.pr = false;
          }
          if (closed.issue) {
            shown = await calls().reopenIssue({ key: item.key, target: issue! });
            closed.issue = false;
          }
          return shown ?? view;
        };
        setUndoable((rows) => [...rows, { id: Date.now() + Math.random(), text: done, undo }]);
      };
      void settle(item.key, "Close", async (write) => {
        try {
          write({ view: await calls().closePullRequest({ key, target, comment }) });
          closed.pr = true;
          if (!issue) return;
          write({ view: await calls().closeIssue({ key: item.key, target: issue, reason, comment }) });
          closed.issue = true;
        } finally {
          said();
        }
      });
    }

    return {
      agents,
      startWithOptions: setOptions,
      busy: state.busy,
      config: view.config,
      viewer: view,
      fetchDetails,
      openAgent,
      act: (item, action) => {
        const session = ACTION_SESSION[action];
        const { target } = item;
        const pr = prOf(item);
        const url = actionUrl(action, item);
        if (url) return void openExternalUrl(url);
        // [HIS-07]
        if (action === "got_it" && item.change) {
          const { id } = item.change;
          return change(
            item.key,
            "Got it",
            () => calls().gotIt({ ids: [id], on: true }),
            `Cleared the note on “${item.title}”`,
            () => calls().gotIt({ ids: [id], on: false }),
          );
        }
        if (session) return void startWithDefaults(item.key, session, target);
        // Failed, what the provider says of it is on the card by then.
        const updating = () =>
          calls()
            .updateBranch({ key: item.key, target })
            .catch((error) => (void queryClient.invalidateQueries({ queryKey: VIEW_QUERY_KEY }), Promise.reject(error)));
        if (action === "update") change(item.key, "Update", updating, `Updating ${pr} ${target.number} with ${target.baseRefName}`);
        // [PRS-11]
        if (action === "ready")
          change(
            item.key,
            "Ready for review",
            () => calls().setReady({ key: item.key, target, ready: true }),
            `${pr} ${target.number} is ready for review`,
            () => calls().setReady({ key: item.key, target, ready: false }),
          );
        // [PRS-10]
        if (action === "automerge")
          change(
            item.key,
            "Auto-merge",
            () => calls().setAutoMerge({ key: item.key, target, on: true }),
            `${pr} ${target.number} merges once checks pass`,
            () => calls().setAutoMerge({ key: item.key, target, on: false }),
          );
      },
      // [PRS-09]
      rerun: (item, known) => {
        if (!known) toast.show("Finding the failed jobs to rerun…");
        change(
          item.key,
          "Rerun",
          async () => {
            const failing = known ?? (await fetchTarget(queryClient, itemDetailsQueries(item, fetchDetails))).failing;
            if (summarizeRerun(failing).runIds.length === 0) throw new Error(`no failed ${wordsAt(item.target.repo, hostsNow()).ci.name} jobs to rerun`);
            return calls().rerunFailed({ key: item.key, target: item.target, failing });
          },
          `Rerunning the failed jobs of ${prOf(item)} ${item.target.number}`,
        );
      },
      // [PRS-12]
      requestReviewers: (item, reviewers) => {
        const { target } = item;
        const names = reviewers.length === 1 ? reviewers[0] : `${reviewers.length} reviewers`;
        change(
          item.key,
          "Request review",
          () => calls().requestReviewers({ key: item.key, target, reviewers, on: true }),
          `Asked ${names} to review ${prOf(item)} ${target.number}`,
          () => calls().requestReviewers({ key: item.key, target, reviewers, on: false }),
        );
      },
      // [MEN-07]
      acknowledge: (item, ids) => {
        const { key = item.key } = item.person ?? {};
        const set = (on: boolean) => calls().react({ key: item.key, target: { key, repo: parseKey(key)?.repo ?? item.repo }, subjectIds: ids, on });
        change(
          item.key,
          "Acknowledge",
          () => set(true),
          `Acknowledged ${ids.length === 1 ? "a comment" : `${ids.length} comments`} on ${numberOf(item, hostsNow())}`,
          () => set(false),
        );
      },
      confirm: (item, action, comment, issue, askStack) => {
        if (action === "close") return closing(item, comment, issue);
        void settle(item.key, "Merge", async (write) => {
          const result = await calls().mergePullRequest({ key: item.key, target: item.target, includeDownstack: action === "mergeStack" });
          if (result === "confirmStack") return askStack?.();
          const pr = `${prOf(item)} ${item.target.number}`;
          if (result === "pending") return toast.show(`GitHub is still merging ${pr}. Refresh to check its status.`);
          if (result === "enqueued") return toast.show(`${pr} is in GitHub’s merge queue.`);
          write({ view: result });
          toast.show(`${pr} merged`, { variant: "success" });
        });
      },
      // Got it on every Changed by others note at once; one Undo brings them all back [HIS-07].
      gotItAll: (items) => {
        const ids = items.flatMap((item) => (item.change ? [item.change.id] : []));
        const notes = `${ids.length} note${ids.length === 1 ? "" : "s"}`;
        change(
          ALL_NOTES,
          "Mark all as read",
          () => calls().gotIt({ ids, on: true }),
          `Cleared ${notes} on changes by others`,
          () => calls().gotIt({ ids, on: false }),
        );
      },
      dismiss: (item) =>
        change(
          item.key,
          "Dismiss",
          () => calls().dismissItem({ key: item.key }),
          `Dismissed “${item.title}”`,
          () => calls().undismissItem({ key: item.key }),
          true,
        ),
    };
  }

  // Next up's issues: start, with options, claim or give back, close [NXT-05, NXT-07, NXT-11].
  const claimFirst = (issue: NextUpIssue, target: Target) => () => calls().claimIssue({ key: issue.key, target });
  const issueActions = {
    onStart: (issue: NextUpIssue, claiming: boolean) => {
      const target = issueTarget(issue);
      void startWithDefaults(issue.key, "start", target, claiming ? claimFirst(issue, target) : undefined);
    },
    onOptions: (issue: NextUpIssue, claiming: boolean, label: string) => {
      const target = issueTarget(issue);
      setOptions({ itemKey: issue.key, title: `${label}: ${issue.title}`, kind: "start", target, before: claiming ? claimFirst(issue, target) : undefined });
    },
    // Claim without starting, or give it back; each undoes the other [NXT-07].
    onClaim: (issue: NextUpIssue, on: boolean) => {
      const target = issueTarget(issue);
      const [take, giveBack] = [() => calls().claimIssue({ key: issue.key, target }), () => calls().unclaimIssue({ key: issue.key, target })];
      change(issue.key, on ? "Claim" : "Unclaim", on ? take : giveBack, `${on ? "Claimed" : "Unclaimed"} ${numberOf(issueTarget(issue), hostsNow())}`, on ? giveBack : take);
    },
    // Undo reopens; a comment already posted stays [NXT-11].
    onCloseIssue: (issue: NextUpIssue, reason: IssueCloseReason | undefined, comment: string) => {
      const target = issueTarget(issue);
      const done = `Closed ${numberOf(target, hostsNow())}${asReason(reason)}`;
      change(
        issue.key,
        "Close",
        () => calls().closeIssue({ key: issue.key, target, reason, comment: comment || undefined }),
        done,
        () => calls().reopenIssue({ key: issue.key, target }),
      );
    },
  };

  // Wrap up's "Close #12?": closes as completed, or keeps it open until another PR merges under it; each with Undo [ATT-24].
  const askActions = {
    onStartSession: (item: WrapItem) => {
      const target: Target = { kind: "issue", repo: item.repo, number: item.number, title: item.title, url: item.url };
      setOptions({ itemKey: item.wrap.itemKey, title: `Start session: ${item.title}`, kind: "start", target });
    },
    onCloseIssue: (item: WrapItem) => {
      const key = item.wrap.itemKey;
      const target: Target = { kind: "issue", repo: item.repo, number: item.number, title: item.title, url: item.url };
      const [reason] = closeReasons(target.repo, hostsNow());
      change(
        item.key,
        "Close",
        () => calls().closeIssue({ key, target, reason }),
        `Closed ${numberOf(target, hostsNow())}${asReason(reason)}`,
        () => calls().reopenIssue({ key, target }),
      );
    },
    onKeepOpen: (item: WrapItem) => {
      const key = item.wrap.itemKey;
      change(
        item.key,
        "Keep open",
        () => calls().keepOpen({ key, on: true }),
        `Kept ${numberOf(item, hostsNow())} open`,
        () => calls().keepOpen({ key, on: false }),
      );
    },
  };

  // Filter ticks and Next up's grouping are my own choice of what to see, not a change anywhere else: each shows at once,
  // with nothing to take back, so quick ticks build on each other. Saving runs as an action [FRESH-04]: views asked for
  // before it are cancelled, and only the last save's answer is written, so an earlier one can't drop a later tick.
  const choosing = { current: 0 };
  function choose(view: AttentionView, choice: Partial<AttentionView>, label: string, save: () => Promise<AttentionView[]>) {
    const mine = ++choosing.current;
    // On whatever view is held, which may be newer than the one ticked on.
    queryClient.setQueryData<AttentionView>(VIEW_QUERY_KEY, (held) => ({ ...(held ?? view), ...choice }));
    void settle(null, label, async (write) => {
      const saved = await save();
      if (mine === choosing.current) for (const answer of saved) write({ view: answer });
    });
  }
  // [HIS-07]
  function filterHistory(view: AttentionView, next: HistoryFilter[]) {
    choose(view, { historyFilter: next }, "Saving the filter", async () => [await calls().setHistoryFilter({ filter: next })]);
  }
  // All of it at once, so clearing them together can't put any back [NXT-03, NXT-09].
  function filterNextUp(view: AttentionView, change: FilterChange) {
    choose(view, change, "Saving the filter", () =>
      Promise.all([
        ...(change.scopes ? [calls().setScopes({ scopes: change.scopes })] : []),
        ...(change.sources ? [calls().setSources({ sources: change.sources })] : []),
        ...(change.projectFilter ? [calls().setProjectFilter({ projects: change.projectFilter })] : []),
      ]),
    );
  }
  // [NXT-14]
  function groupNextUp(view: AttentionView, on: boolean) {
    choose(view, { unclaimedByRepo: on }, "Saving the grouping", async () => [await calls().setUnclaimedByRepo({ on })]);
  }

  return {
    // What the screen rendered last, for the actions after.
    rendered: (next: ScreenEnv) => void (env = next),
    // For useSyncExternalStore: what the screen shows of its actions, and when that changes.
    state: () => state,
    // Another's busy items show here too, as they change.
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      const stop = queryClient.getQueryCache().subscribe(({ query }) => {
        if (query.queryHash === BUSY_HASH && busyNow() !== state.busy) set(() => ({ busy: busyNow() }));
      });
      return () => (stop(), void listeners.delete(listener));
    },
    clearUndo: () => ((undoTab.current += 1), setUndoable([])),
    // [ATT-08, ATT-14]
    undo: (row: Undoable) =>
      void settle(String(row.id), "Undo", async (write) => {
        write({ view: await row.undo() });
        setUndoable((rows) => rows.filter((other) => other.id !== row.id));
      }),
    restoreDismissed: (tab: DismissTab) =>
      void settle("restore", "Restore", async (write) => {
        write({ view: await calls().restoreDismissed({ tab }) });
        setUndoable([]);
      }),
    place,
    cancelPlacing: () => setPlacing(null),
    closeOptions: () => setOptions(null),
    startWithChoice,
    settle,
    startElsewhere,
    fetchDetails,
    openAgent,
    archiveRows,
    archiveWorktree,
    dismissKept: (row: KeptRow) => void settle(`kept:${row.workspaceId}`, "Dismiss", async (write) => write({ view: await calls().dismissKept({ workspaceId: row.workspaceId }) })),
    gotItHost: (host: string) => void settle("host", "Got it", async (write) => write({ view: await calls().gotItHost({ host }) })),
    itemActions,
    issueActions,
    askActions,
    filterHistory,
    filterNextUp,
    groupNextUp,
  };
}
