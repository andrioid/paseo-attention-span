import { checkWorkspaces, finishArchive } from "./workspace-archive";
import { workspaceRow, recentWorkspaces, sidebarRows, matchesFilters, projectGroups, emptyFilters, type Filters } from "../shared/sidebar";
import { copyRequests, outstanding } from "../shared/follow-up";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginScreenParams } from "@getpaseo/plugin/client";
import { QueryClient } from "@tanstack/react-query";
import { type AgentSummary, type AttentionView, type Item, itemSessions, type NextUpIssue, type WrapItem } from "../shared/attention";
import { closedBranches, type PaseoAgentEntry } from "../shared/linked-sessions";
import type { SessionWorkspaceEntry } from "../shared/item-sessions";
import * as rpc from "../shared/rpc";
import { watchAttention } from "../shared/watch";
import { type SessionEntries, sessionsOf } from "../shared/session-cache";
import { unreadChanges, wrapItems, wrapSheetPlan } from "../shared/wrap-up";
import { withInProgress } from "../shared/in-progress";
import { doingCopy } from "../shared/doing-report";
import { takeCopyPick } from "./copy-picks";
import { issueOffers, sheetPlan, tabCounts } from "../shared/item-view";
import { chatFooter } from "../shared/chat-footer";
import { historyClear, isClear, nextUpClear, waitingClear } from "../shared/still";
import type { Adapter } from "../server/source";
import { mockAdapter, type MockHas, mockHost } from "../server/mock/source";
import { deferred, plugin } from "../server/test-harness";
import type { Calls } from "./calls";
import { VIEW_QUERY_KEY, viewQuery, writeView } from "./view-query";
import { screenActions } from "./item-actions";
import { findCheckout, sessionsQuery } from "./sessions";
import { paseoSource, type WorkspaceCreateOptions, type AgentCreateOptions } from "./session-source";

// The app as Paseo runs it, without drawing it: its query client, its requests to the plugin's server, which runs in the
// test as index.server.ts over a made-up GitHub (the mock), and Paseo made up for both. What a test
// reads is what the screen shows from them.

type Agent = PaseoAgentEntry & { prompt?: string; config?: AgentCreateOptions["config"] };
type Workspace = SessionWorkspaceEntry & { labels?: string[]; project?: string; source?: WorkspaceCreateOptions["source"]; archivedAt?: string };

// Paseo, as far as the app and the plugin's server reach it: projects with a remote where each repository is (GitHub's
// where it names no host), its agents and workspaces, which starts make and archiving takes away, the terminals a test opens, its
// agent profiles, and Claude ready unless `providers` says otherwise. Its stream is silent, so the app lists it again.
export function madeUpPaseo(repos: string[] = []) {
  const providers = [{ provider: "claude", label: "Claude", status: "ready", enabled: true, models: [{ id: "opus", isDefault: true }] as { id: string; isDefault?: boolean }[] }];
  const profiles: { id: string; name: string; provider: string; model?: string; modeId?: string; options?: Record<string, unknown>; systemPrompt?: string }[] = [];
  const agents: Agent[] = [];
  const workspaces: Workspace[] = [];
  const terminals: { id: string; name: string; workspaceId: string }[] = [];
  let made = 0;
  const WORKSPACES_PAGE = 3;
  const page = <E>(entries: E[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
  const workspaceHandle = (workspace: Workspace) => ({
    id: workspace.id,
    name: workspace.name,
    directory: workspace.workspaceDirectory,
    current: () => workspace,
    refresh: async () => workspace,
  });
  // A worktree's remote is its project's: the repository its checkout under /src is.
  const remoteOf = (source: WorkspaceCreateOptions["source"]) => {
    const repo = source && "cwd" in source && source.cwd ? source.cwd.replace(/^\/src\//, "") : null;
    return repo ? `https://${repo.split("/")[0].includes(".") ? "" : "github.com/"}${repo}.git` : null;
  };
  // A stream that never says anything: what changes is listed again, as the tests ask.
  const silent = () => () => {};
  const owned = (subscriptionId: string) => ({ subscriptionId, subscribe: silent, release: async () => {} });
  const events: { afterArchive?: (id: string) => void } = {};
  const api = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    projects: {
      list: async () => ({
        projects: repos.map((repo) => ({ projectId: `project-${repo}`, projectKey: `remote:${repo.split("/")[0].includes(".") ? "" : "github.com/"}${repo}`, projectRootPath: `/src/${repo}` })),
      }),
    },
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    providers: { snapshot: async () => ({ entries: providers }) },
    agents: {
      list: async (options?: { filter?: { includeArchived?: boolean }; subscribe?: object }) => ({
        ...page(agents.filter((agent) => options?.filter?.includeArchived || !agent.archivedAt).map((agent) => ({ agent }))),
        ...(options?.subscribe ? { subscription: owned("agents") } : {}),
      }),
      subscribe: silent,
      ref: (id: string) => ({
        current: () => agents.find((agent) => agent.id === id) ?? null,
        refresh: async () => ({ agent: agents.find((agent) => agent.id === id) ?? null }),
        // What it was told, as its timeline's one message.
        timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: agents.find((agent) => agent.id === id)?.prompt } }] }) },
        archive: async () => {
          const agent = agents.find((other) => other.id === id)!;
          agent.archivedAt = new Date().toISOString();
          return { archivedAt: agent.archivedAt };
        },
      }),
    },
    workspaces: {
      // A few at a time, as Paseo may answer however many it's asked for, so only every page has them all.
      list: async (options?: { subscribe?: object; page?: { cursor?: string } }) => {
        const open = workspaces.filter((workspace) => !workspace.archivedAt);
        const from = Number(options?.page?.cursor ?? 0);
        const to = from + WORKSPACES_PAGE;
        const more = to < open.length;
        return {
          entries: open.slice(from, to).map((w) => ({ ...w, projectId: w.project })),
          pageInfo: { hasMore: more, nextCursor: more ? String(to) : null },
          ...(options?.subscribe ? { subscription: owned("workspaces") } : {}),
        };
      },
      subscribe: silent,
      create: async (options: WorkspaceCreateOptions) => {
        const branch = options.source?.kind === "worktree" ? ("branchName" in options.source ? options.source.branchName : `pr-${String(made)}`) : null;
        const workspace: Workspace = {
          id: `w${++made}`,
          workspaceKind: "worktree",
          name: options.title ?? "worktree",
          title: options.title,
          source: options.source,
          gitRuntime: { currentBranch: branch, isDirty: false, aheadOfOrigin: 0, remoteUrl: remoteOf(options.source) },
        };
        workspaces.push(workspace);
        return workspaceHandle(workspace);
      },
      open: async ({ cwd }: { cwd: string }) => {
        const workspace = workspaces.find((one) => one.workspaceDirectory === cwd) ?? { id: `w${++made}`, workspaceKind: "directory" as const, name: cwd, workspaceDirectory: cwd };
        if (!workspaces.includes(workspace)) workspaces.push(workspace);
        return workspaceHandle(workspace);
      },
      ref: (workspaceId: string) => ({
        agents: {
          create: async (options: AgentCreateOptions) => {
            const agent: Agent = {
              id: `a${++made}`,
              labels: options.labels ?? {},
              status: "running",
              title: options.title ?? null,
              workspaceId,
              prompt: options.prompt,
              config: options.config,
              updatedAt: new Date().toISOString(),
            };
            agents.push(agent);
            return { id: agent.id, current: () => agent, refresh: async () => agent };
          },
        },
      }),
      archive: async (id: string) => {
        workspaces.find((workspace) => workspace.id === id)!.archivedAt = new Date().toISOString();
        for (const agent of agents) if (agent.workspaceId === id) agent.archivedAt = new Date().toISOString();
        events.afterArchive?.(id);
        return { archivedAt: "now", error: null, workspaceId: id, requestId: "r" };
      },
    },
    terminals: { list: async ({ workspaceId }: { workspaceId: string }) => ({ entries: terminals.filter((one) => one.workspaceId === workspaceId), requestId: "r" }) },
  };
  return {
    api,
    events,
    agents,
    workspaces,
    terminals,
    providers,
    profiles,
    // A session on `itemKey` that has finished its turn, in a worktree of its own, with unsaved work there when `dirty`.
    finished(itemKey: string, { dirty = false, project = "shop" } = {}) {
      const workspace: Workspace = { project, id: `w${++made}`, workspaceKind: "worktree", name: `wt-${made}`, gitRuntime: { currentBranch: `b${made}`, isDirty: dirty, aheadOfOrigin: 0 } };
      const agent: Agent = { id: `a${++made}`, labels: { "attention-span": "1", "attention-span-item": itemKey }, status: "idle", title: `On ${itemKey}`, workspaceId: workspace.id };
      workspaces.push(workspace);
      agents.push(agent);
      return agent.id;
    },
  };
}

// Every request the app makes, by its name in shared/rpc, sent as useRpc sends it: what's given checked, then the answer.
const callsOver = (invoke: (method: string, input: unknown) => Promise<unknown>) =>
  Object.fromEntries(
    Object.entries(rpc).map(([name, contract]: [string, PluginRpcContract]) => [
      name,
      async (input: unknown) => contract.output.parseAsync(await invoke(contract.name, await contract.input.parseAsync(input))),
    ]),
  ) as unknown as Calls<typeof rpc>;

export interface AppOptions {
  config?: unknown;
  // Use GitHub through its CLI fake for GitHub-specific actions.
  gitHubAdapter?: Adapter;
  // Hosts beside the made-up GitHub.
  adapters?: Adapter[];
  // Paseo's projects, by their GitHub repository.
  projects?: string[];
  // The view as another version of the plugin's server sends it, made from this one's.
  viewAs?: (view: AttentionView) => unknown;
  // What the made-up GitHub has.
  has?: Partial<MockHas>;
}

// The app, open on the screen, on a plugin with an empty settings folder but `config`. A request can be held before it
// reaches the server, to look at the screen while it runs.
export async function app({ config = {}, projects = ["acme/shop"], gitHubAdapter, adapters = [], viewAs, has = {} }: AppOptions = {}) {
  const github = mockHost("github", "github.com", Date.now, { has });
  const server = await plugin({ config, adapters: [gitHubAdapter ?? mockAdapter("github", Date.now, { hosts: [github] }), ...adapters] });
  const paseo = madeUpPaseo(projects);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holds = new Map<string, { gate: Promise<void>; when: "sent" | "answered" }>();
  const invoke = async (method: string, input: unknown) => {
    const held = holds.get(method);
    holds.delete(method);
    if (held?.when === "sent") await held.gate;
    const sent = await server.ask(method, input as object, paseo.api);
    const answer = viewAs && method === rpc.getAttention.name ? viewAs(sent as AttentionView) : sent;
    if (held?.when === "answered") await held.gate;
    return answer;
  };
  const calls = callsOver(invoke);
  const toasts: { text: string; error: boolean }[] = [];
  const opened: string[] = [];
  const env = {
    calls,
    queryClient,
    paseo: paseo.api as never,
    sessionSource: paseoSource(paseo.api as never),
    toast: { show: (text: string) => void toasts.push({ text, error: false }), error: (text: string) => void toasts.push({ text, error: true }) },
    navigation: { openAgent: ({ agentId }: { agentId: string }) => void opened.push(agentId) } as never,
  };
  const actions = screenActions(env);
  const sidebarActions = screenActions({ ...env, navigation: undefined });
  // What the screen polls, as data.ts asks for it.
  const poll = () => queryClient.fetchQuery({ ...viewQuery(() => calls.getAttention({})), staleTime: 0 });
  // Once GitHub has answered both feeds.
  const refresh = async () => {
    for (const feed of ["live", "history"] as const) await calls.getAttention({ refresh: feed });
    return poll();
  };
  await refresh();
  // What the screen follows, as data.ts subscribes to it.
  server.watch<AttentionView>(watchAttention.name, { attempt: 0 }, paseo.api, (sent) => writeView(queryClient, (viewAs?.(sent) ?? sent) as AttentionView));
  const view = () => queryClient.getQueryData<AttentionView>(VIEW_QUERY_KEY)!;
  // Paseo's sessions as the app lists them, with what actions wrote over them.
  const listSessions = () => queryClient.fetchQuery({ ...sessionsQuery(queryClient, paseoSource(paseo.api as never), () => calls.getAttention({ cached: true })), staleTime: 0 });
  const sessions = (): AgentSummary[] => {
    const entries = queryClient.getQueryData<SessionEntries>(["attention-span", "sessions"]);
    return entries ? sessionsOf(entries, closedBranches(view())) : [];
  };
  function navigation() {
    const entries = queryClient.getQueryData<SessionEntries>(["attention-span", "sessions"]);
    const tabs = sidebarRows(view(), sessions(), entries);
    return paseo.workspaces
      .filter((w) => !w.archivedAt && !w.archivingAt)
      .map((w) => ({
        ...workspaceRow(
          { ...w, branch: w.gitRuntime?.currentBranch, pr: w.githubRuntime?.pullRequest?.url },
          tabs.filter((t) => entries?.agents.get(t.id)?.entry?.workspaceId === w.id),
        ),
        project: w.project ?? "",
      }));
  }
  return {
    server,
    // The made-up GitHub, with what `has` said it has.
    github,
    paseo,
    queryClient,
    calls,
    actions,
    opened,
    poll,
    refresh,
    view,
    listSessions,
    sessions,
    // Wrap up's rows, as the screen makes them.
    wrap: () => wrapItems(view(), sessions()),
    // What the screen works out from the view and the sessions: Wrap up, In progress, the unread notes, each tab's count and
    // whether it's calm, after a failed poll of the view if said.
    screen(failed = false) {
      const shownView = view();
      const agents = sessions();
      const wrap = wrapItems(shownView, agents);
      const shown = withInProgress(shownView, agents, wrap);
      const notes = unreadChanges(
        shownView.history.filter((item) => item.section === "changed"),
        wrap,
      );
      const calm = {
        doing: isClear(shownView, failed, wrap.length + (shownView.kept ?? []).length + shown.started.length),
        waiting: waitingClear(shownView, failed),
        history: historyClear(shownView, notes.length, failed),
        next: nextUpClear(shown, failed),
      };
      // What Copy doing copies [ATT-25].
      const upTo = doingCopy(shownView, agents);
      return { wrap, started: shown.started, notes, counts: tabCounts(shown, wrap), calm, upTo };
    },
    // The actions of a session's chat footer, beside the screen's, in the same app [SES-12].
    footerActions: () => screenActions({ ...env, navigation: undefined }),
    // The sidebar owns its options, undo rows and repository picker independently of Attention [SES-14].
    sidebarActions,
    async startAnotherFromSidebar(id: string, repo: string, prompt: string, profileId: string) {
      const row = sidebarRows(view(), sessions(), queryClient.getQueryData<SessionEntries>(["attention-span", "sessions"])).find((row) => row.id === id);
      const started = row?.footer?.started;
      if (!started?.issue) throw new Error("No issue on this session");
      const offers = issueOffers(started.issue, !started.assigned, view());
      sidebarActions.issueActions.onOptions(started.issue, offers.claims, offers.start);
      const spec = sidebarActions.state().options!;
      const checkout = await findCheckout(env.paseo, spec.target, repo, async (repo) => (await calls.defaultBranch({ repo })).name);
      if (await sidebarActions.startWithChoice(spec, { checkout, prompt, profileId })) sidebarActions.closeOptions();
    },
    closeFromSession(id: string) {
      const item = chatFooter(view(), sessions(), id)?.item;
      if (item?.actions.includes("close")) actions.itemActions(view(), sessions()).confirm(item, "close");
    },
    async archiveMerged(project?: string) {
      const rows = navigation().filter((r) => r.bucket === "merged" && (!project || r.project === project));
      const review = await checkWorkspaces(
        calls.archiveWorkspaces,
        rows.map((r) => ({ ...r, projectRef: { key: r.project, hostId: "local", id: r.project } })),
        true,
      );
      return finishArchive(calls.archiveWorkspaces, review, true);
    },
    projectList(hidden: string[] = [], options: Partial<Filters> = {}) {
      const rows = navigation();
      const names = new Map(
        Array.from(new Set(rows.map((r) => r.project)))
          .sort()
          .map((key) => [key, key]),
      );
      const refs = [...names.keys()].map((key) => ({ key, hostId: "local" }));
      const filters = { ...emptyFilters, ...options };
      const filtered = rows.filter((row) => matchesFilters(row, filters, row.project, row.project, "local"));
      const { rest } = projectGroups(refs, names, rows, filtered, filters, { pins: [], hidden: Object.fromEntries(hidden.map((key) => [key, 1])) });
      return rest.map((ref) => ref.key);
    },
    sidebar(search = "", recent = false, options: Partial<Filters> = {}) {
      const rows = navigation().filter((row) => matchesFilters(row, { ...emptyFilters, text: search, ...options }, row.project, row.project, "local"));
      return (recent ? recentWorkspaces(rows) : rows).map(({ title, bucket, check, state, footer, labels, tabs }) => ({
        title,
        bucket,
        check,
        state,
        labels,
        tabs: tabs.map((t) => ({ title: t.title, state: t.state, refs: t.footer?.refs.map((r) => r.label) })),
        refs: footer?.refs.map((r) => r.label),
      }));
    },
    copyWaiting(agentId: string, login: string, omit?: string) {
      const person = chatFooter(view(), sessions(), agentId)?.item?.waitingOn?.find((w) => w.login === login);
      if (!person || person.team) return;
      return copyRequests(outstanding(view(), person).filter((r) => r.title !== omit));
    },
    // What the bottom of a session's chat shows: its item's numbers and title, and why it's there [SES-12].
    footer(agentId: string) {
      const shown = chatFooter(view(), sessions(), agentId);
      if (!shown) return null;
      const { refs, title, status, mine } = shown;
      return { refs: refs.map(({ kind, label }) => `${kind} ${label}`), title, status, muted: !mine };
    },
    // What a card's footer sheet offers, by kind: Wrap up's for finished work, the card's otherwise; no session, as a chat
    // can't switch to one [SES-12].
    footerSheet(agentId: string) {
      const item = chatFooter(view(), sessions(), agentId)?.item;
      if (!item) return null;
      const steps = item.wrap ? wrapSheetPlan(item as WrapItem, sessions(), false) : sheetPlan(item, itemSessions(sessions(), item), view()).filter((step) => step.kind !== "session");
      return steps.map((step) => step.kind);
    },
    // What a ⌘K pick copies as the screen takes it: nothing until what it copies is known, and once per pick.
    pick(params: PluginScreenParams) {
      const listed = queryClient.getQueryData<SessionEntries>(["attention-span", "sessions"]);
      return takeCopyPick(params, view(), listed ? sessions() : undefined);
    },
    // Holds the next request for `method` until the returned release: before the server has it, or its answer on the way
    // back, as a slow connection would.
    hold(method: string, when: "sent" | "answered" = "sent") {
      const gate = deferred();
      holds.set(method, { gate: gate.promise, when });
      return () => gate.resolve();
    },
    // The screen's undo rows, by what they say.
    undoRows: () => actions.state().undoable.map((row) => row.text),
    // A tap that shows a spinner: done when the spinner stops.
    async tap(tap: () => void, surface = actions) {
      tap();
      await new Promise<void>((resolve) => {
        const check = () => surface.state().busy.size === 0 && (stop(), resolve());
        const stop = surface.subscribe(check);
        check();
      });
    },
    // Errors the screen said, in its toasts.
    errors: () => toasts.filter((toast) => toast.error).map((toast) => toast.text),
    said: () => toasts.map((toast) => toast.text),
  };
}
export type App = Awaited<ReturnType<typeof app>>;

// The cards the screen shows, every tab's.
export const cards = (view: AttentionView): Item[] => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
export const card = (view: AttentionView, number: number) => cards(view).find((item) => item.number === number);
export const nextUp = (view: AttentionView): NextUpIssue[] => [...view.assigned, ...view.unclaimed];
