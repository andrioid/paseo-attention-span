import { type Anchor, atTrigger, SidebarMenu, MenuItem, MenuDetail } from "./sidebar-menu";
import { type ProjectRef, useProject, type WorkspaceRef, type PluginSidebarViewProps, useAgents, useHosts, usePaseo, useProjects, useSettings, useWorkspaces } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, createRef, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import { previewBranch } from "../shared/fixture-data";
import type { SessionEntries } from "../shared/session-cache";
import {
  type SessionRow,
  type Bucket,
  actionTime,
  workspaceRow,
  type WorkspaceRow,
  recentWorkspaces,
  sidebarRows,
  matchesFilters,
  filtersActive,
  projectGroups,
  labelKey,
  emptyFilters,
} from "../shared/sidebar";

import { useView } from "./data";
import { SESSIONS_QUERY_KEY, useSessions } from "./sessions";
import { everyPage } from "../shared/paging";
import { agentState, indicatorLabels, type AgentState } from "../shared/attention";
import { SessionPill, SessionFeed, SessionUndo, useSessionActions } from "./chat-footer";
import { CodeRepoPicker, SessionOptions } from "./pickers";
import { FilterControls, WorkspaceArchive, WorkspaceMenu, LabelChip } from "./sidebar-controls";
import { StateIcon, REST_MS, HintArea, StylesProvider, Button, TablerIcon, mix, tint, useStyles } from "./ui";
import { layoutSettings } from "./preferences";
import { ViewPlaces } from "./places";

type Layout = z.infer<typeof layoutSettings.schema>;
type Row = WorkspaceRow & { space: WorkspaceRef; key: string; project: string; name: string; projectRef: ProjectRef };

export function Sidebar(props: PluginSidebarViewProps) {
  const settings = useSettings(layoutSettings);
  return (
    <StylesProvider theme={props.theme} compact={props.layout.compact}>
      <ViewPlaces>
        {settings.status === "ready" ? (
          <Navigation {...props} initial={settings.values} save={(values) => settings.save(values, settings.revision)} />
        ) : settings.status === "loading" ? (
          <Text style={{ color: props.theme.colors.foregroundMuted }}>Loading projects…</Text>
        ) : (
          <Button label="Reset sidebar layout" onPress={() => void settings.reset()} />
        )}
      </ViewPlaces>
    </StylesProvider>
  );
}

// A remote snapshot omits lastUserMessageAt. Subscribe once per connected host
// and update only the timestamps that actually changed [NAV-06, NAV-07].
const remoteKey = (id: string) => ["attention-span", "remote-messages", id] as const;
function RemoteActivity({ id }: { id: string }) {
  const paseo = usePaseo(),
    client = useQueryClient();
  useEffect(() => {
    let closed = false;
    let release: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const start = async () => {
      const host = await paseo.hosts.client(id);
      if (closed) return;
      const { subscription } = await host.agents.list({ page: { limit: 1 }, subscribe: {} });
      if (closed) {
        await subscription.release();
        return;
      }
      const stop = host.agents.subscribe((update) => {
        if (update.kind !== "upsert") return;
        const { agent } = update;
        const next = actionTime(agent);
        client.setQueryData<Map<string, string | null>>(remoteKey(id), (old) => {
          if (!old || old.get(agent.id) === next) return old;
          return new Map(old).set(agent.id, next);
        });
      });
      let previous = subscription.subscriptionId;
      const unwatch = subscription.subscribe({
        snapshot: (snapshot) => {
          if (previous !== snapshot.subscriptionId) {
            previous = snapshot.subscriptionId;
            void client.invalidateQueries({ queryKey: remoteKey(id) });
          }
        },
        update: () => {},
      });
      release = () => {
        stop();
        unwatch();
        void subscription.release().catch(() => {});
      };
    };
    const connect = () =>
      void start().catch(() => {
        if (!closed) retry = setTimeout(connect, 30000);
      });
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      release?.();
    };
  }, [paseo, client, id]);
  return null;
}

// Serialize rapid expansion and selection changes against Paseo's revisioned device settings.
function Navigation({ active, navigation, initial, save }: PluginSidebarViewProps & { initial: Layout; save: (v: Layout) => Promise<boolean> }) {
  const styles = useStyles(),
    { c } = styles;
  const toast = useToast();
  const [layout, setLayout] = useState(initial);
  const saved = useRef(initial);
  const saving = useRef(false);
  const [revision, retry] = useState(0);
  useEffect(() => {
    if (saved.current === layout || saving.current) return;
    saving.current = true;
    void save(layout).then((ok) => {
      saving.current = false;
      if (ok) {
        saved.current = layout;
        retry((n) => n + 1);
      } else toast.error("Couldn't save sidebar layout");
    });
  }, [layout, revision]);
  const [filters, setFilters] = useState(emptyFilters);
  const filterButton = useRef<View>(null);
  const [filtering, filter] = useState<Anchor>();

  const narrowed = filtersActive(filters);
  const [hiddenOpen, reveal] = useState(false);
  const [workspaceMenu, manage] = useState<{ row: Row; anchor: Anchor }>();
  const [archive, review] = useState<{ title: string; rows: Row[]; single?: boolean; mergedOnly?: boolean }>();
  const [hovered, hover] = useState<string>();
  const [focused, focus] = useState<string>();
  const [opened, setMenu] = useState<{ project: ProjectRef; anchor: Anchor } | null>(null);
  const menu = opened?.project;

  const view = useView();
  const sessions = useSessions(view.data);
  const [inspected, inspect] = useState<string>();
  const act = useSessionActions(view, inspected);
  const actions = view.data && sessions.data ? act.itemActions(view.data, sessions.data) : null;
  const entries = useQuery<SessionEntries>({ queryKey: SESSIONS_QUERY_KEY, enabled: false }).data;
  const hosts = useHosts();
  const paseo = usePaseo();
  const self = useQuery({ queryKey: ["attention-span", "self"], queryFn: async () => (await paseo.hosts.list()).self.serverId, staleTime: Infinity, enabled: hosts.length !== 1 });
  const local = hosts.length === 1 ? hosts[0].serverId : self.data;
  // Navigation spans hosts. Only this installation's sessions can be enriched by its Attention feed.
  const projects = useProjects({ orderBy: "displayName", groupBy: (p) => ({ key: p.ref.key, title: p.displayName }) });
  const workspaces = useWorkspaces({ where: (w) => !w.background && !w.archivingAt, orderBy: ["createdAt", "desc"], groupBy: (w) => w.project.key });
  const workspaceInfo = useWorkspaces({ where: (w) => !w.background && !w.archivingAt, groupBy: (w) => ({ key: w.ref.key, title: w.title?.trim() || w.branch || w.name }) });
  const info = new Map(workspaceInfo.map((g) => [g.key, g]));
  const previewBranches = useWorkspaces({ where: (w) => !!view.data?.fixture && w.hostId === local && !!w.branch, groupBy: (w) => w.branch! });
  const byLabel = useWorkspaces({ where: (w) => !w.background && !w.archivingAt, groupBy: (w) => w.labels.map((label) => ({ key: labelKey(label), title: label })) });
  const labelsFor = new Map<string, string[]>();
  for (const g of byLabel) for (const w of g.items) labelsFor.set(w.key, [...(labelsFor.get(w.key) ?? []), g.title ?? g.key]);
  const labels = byLabel.map((g): [string, string] => [g.key, g.title ?? g.key]).sort((a, b) => a[1].localeCompare(b[1]));
  const titles = useAgents({ orderBy: ["createdAt", "desc"], where: (a) => !a.background && !a.parentAgent, groupBy: (a) => ({ key: a.ref.key, title: a.title ?? a.provider }) });
  const byWorkspace = useAgents({ where: (a) => !a.background && !a.parentAgent, orderBy: ["createdAt", "desc"], groupBy: (a) => a.workspace.key });
  const tabNames = new Map(titles.map((g) => [g.key, g.title]));
  const agentsBySpace = new Map(byWorkspace.map((g) => [g.key, g.items]));
  const created = useWorkspaces({ groupBy: (w) => w.createdAt ?? "" });
  const prompts = useWorkspaces({ groupBy: (w) => w.lastPromptAt ?? "" });
  const lastPrompt = new Map(prompts.flatMap((g) => g.items.map((w) => [w.key, g.key || null] as const)));
  const names = new Map(projects.map((g) => [g.key, g.title ?? g.items[0].id]));
  const rows = useMemo(() => new Map(sidebarRows(view.data, sessions.data ?? [], entries).map((row) => [row.id, row])), [entries, sessions.data, view.data]);
  const recent = layout.recent;
  const statusGroups = useAgents({ where: (a) => !a.background && !a.parentAgent, groupBy: agentState });
  const signals = new Map(statusGroups.flatMap((group) => group.items.map((ref) => [ref.key, group.key as AgentState] as const)));
  // Full remote lists provide message times for both project ranking and Recent.
  const remoteHosts = hosts.filter((h) => local && h.serverId !== local);
  const remoteLists = useQueries({
    queries: remoteHosts.map(({ serverId }) => ({
      queryKey: remoteKey(serverId),
      refetchInterval: 300000,
      queryFn: async () => {
        const host = await paseo.hosts.client(serverId);
        const agents = await everyPage((page) => host.agents.list({ page }));
        return new Map(agents.map(({ agent }) => [agent.id, actionTime(agent)]));
      },
    })),
  });
  const remoteTimes = new Map(remoteHosts.map((host, i) => [host.serverId, remoteLists[i].data]));
  const refs = projects.map((p) => p.items[0]);
  const byProject = new Map(workspaces.map((g) => [g.key, g.items]));
  const preview = new Map<string, SessionRow>();
  if (view.data?.fixture) {
    const fixtureTabs = new Map(Array.from(rows.values(), (r) => [previewBranch(r.id), r]));
    for (const g of previewBranches) {
      const tab = fixtureTabs.get(g.key);
      if (tab) for (const w of g.items) preview.set(w.key, tab);
    }
  }
  const all: Row[] = refs.flatMap((projectRef) =>
    (byProject.get(projectRef.key) ?? []).map((space) => {
      const tabs = (agentsBySpace.get(space.key) ?? []).map((ref): SessionRow => {
        const row = ref.hostId === local ? rows.get(ref.id) : undefined;
        return row ?? { id: ref.id, title: tabNames.get(ref.key) ?? "Session", bucket: "active", actionAt: remoteTimes.get(ref.hostId)?.get(ref.id) ?? null, state: signals.get(ref.key) ?? "idle" };
      });
      const fixture = preview.get(space.key);
      if (fixture) tabs.push({ ...fixture, title: fixture.title.startsWith("Fixture session") ? (fixture.footer?.title ?? fixture.title) : fixture.title });
      const pr = space.hostId === local ? entries?.workspaces.get(space.id)?.entry?.githubRuntime?.pullRequest?.url : undefined;
      return {
        ...workspaceRow({ id: space.id, name: info.get(space.key)?.title ?? "Workspace", labels: labelsFor.get(space.key), pr, lastPromptAt: lastPrompt.get(space.key) }, tabs),
        space,
        key: space.key,
        projectRef,
        project: projectRef.key,
        name: names.get(projectRef.key)!,
      };
    }),
  );
  const projectFor = new Map(all.map((r) => [r.key, r.project]));
  const wake = new Set<string>();
  for (const group of created)
    for (const ref of group.items) {
      const key = projectFor.get(ref.key);
      if (key && layout.hidden[key] && Date.parse(group.key) > layout.hidden[key]) wake.add(key);
    }
  if (wake.size) {
    const hidden = { ...layout.hidden };
    for (const key of wake) delete hidden[key];
    setLayout((old) => ({ ...old, hidden }));
  }
  const filtered = all.filter((row) => matchesFilters(row, filters, row.project, row.name, row.space.hostId));
  const activeKey = active.workspace?.key ?? byWorkspace.find((g) => g.items.some((a) => a.key === active.agent?.key))?.key;
  const current = all.find((row) => row.key === activeKey);
  const merged = all.filter((r) => r.bucket === "merged");
  // Hold the group the user was reading until they leave it [NAV-11].
  const [held, hold] = useState<{ key: string; bucket: Bucket } | null>(null);
  if (current?.key !== held?.key && (!current || (view.data && sessions.data))) {
    hold(current ? { key: current.key, bucket: current.bucket } : null);
    if (current) {
      const project = current.project;
      setLayout((old) => ({ ...old, expanded: { ...old.expanded, [project]: true, [project + current.bucket]: true } }));
    }
  } else if (current && held && held.key === current.key) current.bucket = held.bucket;
  useEffect(() => {
    const project = current?.project;
    if (!project) return;
    const visit = setTimeout(() => {
      const at = Date.now();
      setLayout((old) => ({ ...old, visits: { ...old.visits, [project]: at } }));
    }, 200);
    return () => clearTimeout(visit);
  }, [current?.project]);
  const [folded, fold] = useState<string[]>([]);
  const toggle = (key: string, open: boolean) =>
    narrowed ? fold((old) => (open ? [...old, key] : old.filter((id) => id !== key))) : setLayout((old) => ({ ...old, expanded: { ...old.expanded, [key]: !open } }));
  const scroll = useRef<ScrollView>(null);
  const selected = useRef<View>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const list = scroll.current;
      const node = list?.getInnerViewNode();
      if (list && node) selected.current?.measureLayout(node, (_x, y) => list.scrollTo({ y: Math.max(0, y - 90), animated: false }));
    });
    return () => cancelAnimationFrame(frame);
  }, [current?.key, recent, filters]);
  const panel = useRef<View>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [detail, showDetail] = useState<{ top?: number; bottom?: number; host: string; project: ProjectRef }>();
  useEffect(() => () => clearTimeout(timer.current), []);
  function dismissDetail() {
    clearTimeout(timer.current);
    timer.current = undefined;
    showDetail(undefined);
    hover(undefined);
  }
  function revealDetail(target: View | null, subject: { project: ProjectRef; host: string }) {
    dismissDetail();
    if (styles.compact || !target) return;
    const pending = setTimeout(
      () =>
        target.measureInWindow((_x, y, _width, h) =>
          panel.current?.measureInWindow((_left, top, _w, height) => {
            if (timer.current !== pending) return;
            const offset = y - top;
            if (offset + h < 0 || offset > height) return;
            showDetail({ ...subject, ...(offset > height / 2 ? { bottom: height - offset + 4 } : { top: offset + h + 4 }) });
          }),
        ),
      REST_MS,
    );
    timer.current = pending;
  }
  function line(row: Row) {
    const chosen = activeKey === row.key;
    const trigger = createRef<View>();
    const showMenu = () => {
      dismissDetail();
      atTrigger(trigger.current, (anchor) => manage({ row, anchor }));
    };
    const controls = styles.compact || hovered === row.key || focused === row.key;
    const context = {
      onContextMenu: (e: { preventDefault: () => void }) => {
        e.preventDefault();
        showMenu();
      },
    };

    // Only the name and the reference share the top line. On narrow sidebars
    // the whole button wraps to the same right edge, clear of the menu gutter.
    const content = (button?: ReactNode, wait?: ReactNode) => (
      <>
        <View style={[styles.wrap, { paddingRight: styles.compact ? 42 : 24, gap: 6, rowGap: 0 }]}>
          <Pressable
            accessibilityRole="button"
            onLongPress={showMenu}
            onPress={() => {
              dismissDetail();
              navigation.openWorkspace(row.space);
            }}
            onFocus={() => focus(row.key)}
            onBlur={() => focus(undefined)}
            style={[styles.row, { flexBasis: 120, flexGrow: 1, flexShrink: 1, minHeight: styles.compact ? 40 : 24, gap: 6 }]}
          >
            <View style={{ width: 14, alignItems: "center" }}>{row.state !== "idle" ? <StateIcon state={row.state} /> : null}</View>
            <View style={{ flexShrink: 1 }}>
              <Text style={{ fontSize: 14, lineHeight: 20, color: row.bucket === "active" || chosen ? c.foreground : c.foregroundMuted }}>{row.title}</Text>
              {recent ? (
                <Text style={styles.muted}>
                  {row.name}
                  {row.bucket === "merged" ? " · Merged" : ""}
                </Text>
              ) : null}
            </View>
          </Pressable>

          {button ? (
            <View style={[styles.row, { marginLeft: "auto", gap: 4, flexShrink: 0 }]}>
              {row.check && row.footer?.check !== row.check ? <StateIcon state={row.check} /> : null}
              {button}
            </View>
          ) : null}
        </View>
        {row.labels.length || wait ? (
          <View style={[styles.wrap, { marginLeft: 20, gap: 7, rowGap: 2 }]}>
            {wait}
            {row.labels.length ? (
              <View style={[styles.row, { gap: 5, maxWidth: "100%" }]}>
                {row.labels.slice(0, 2).map((label) => (
                  <LabelChip
                    key={label}
                    label={label}
                    onPress={() => {
                      dismissDetail();
                      const key = labelKey(label);
                      setFilters({ ...filters, labels: filters.labels.includes(key) ? filters.labels.filter((k) => k !== key) : [...filters.labels, key] });
                    }}
                  />
                ))}
                {row.labels.length > 2 ? (
                  <Pressable accessibilityRole="button" accessibilityLabel="All workspace labels" onPress={showMenu}>
                    <Text style={styles.muted}>+{row.labels.length - 2}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </>
    );
    return (
      <View
        key={row.key}
        {...context}
        onPointerEnter={() => hover(row.key)}
        onPointerLeave={dismissDetail}
        ref={chosen ? selected : undefined}
        style={{
          paddingHorizontal: 7,
          paddingVertical: 4,
          marginVertical: 1,
          borderRadius: 7,
          backgroundColor: chosen ? tint(c.foreground, 0.09) : hovered === row.key ? tint(c.foreground, 0.055) : undefined,
        }}
      >
        <View ref={trigger} collapsable={false}>
          {row.footer && actions && view.data ? (
            <SessionPill footer={row.footer} view={view.data} act={act} actions={actions} onInspect={() => inspect(row.primary?.id)}>
              {content}
            </SessionPill>
          ) : (
            content()
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={"Manage workspace " + row.title}
            onFocus={() => focus(row.key)}
            onBlur={() => focus(undefined)}
            onPress={showMenu}
            style={{
              position: "absolute",
              right: 0,
              top: 0,
              opacity: controls ? 1 : 0,
              width: styles.compact ? 40 : 20,
              alignItems: "center",
              justifyContent: "center",
              minHeight: styles.compact ? 40 : 26,
            }}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: 19 }}>⋮</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const groupRows = (p: string) => all.filter((r) => r.project === p);
  function projectGroup(project: ProjectRef) {
    const key = project.key;
    const name = names.get(key)!;
    const items = filtered.filter((r) => r.project === key);

    const expanded = narrowed ? !folded.includes(key) : (layout.expanded[key] ?? (current ? current.project === key : projects.length <= 3));
    const hidden = (bucket: Bucket) => {
      const group = items.filter((r) => r.bucket === bucket);
      if (!group.length) return null;
      const id = key + bucket,
        shown = narrowed ? !folded.includes(id) : !!layout.expanded[id];
      const overdue = group.filter((r) => r.tabs.some((t) => t.footer?.item?.wait?.tooLong)).length;
      return (
        <View>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: shown }} onPress={() => toggle(id, shown)} style={{ marginLeft: 26, paddingVertical: 5 }}>
            <Text style={styles.muted}>
              {shown ? "Hide" : "Show"} {group.length} {bucket}
              {!shown && overdue ? <Text style={{ color: c.statusWarning }}> · {overdue} overdue</Text> : null}
            </Text>
          </Pressable>
          {shown ? group.map((r) => line(r)) : null}
          {!narrowed && shown && bucket === "merged" && merged.some((r) => r.project === key) ? (
            <Button icon="archive" variant="ghost" label="Archive all merged" onPress={() => archiveMerged(project)} />
          ) : null}
        </View>
      );
    };
    return (
      <View key={key}>
        <ProjectHeader
          active={current?.project === key}
          pinned={layout.pins.includes(key)}
          enter={(target) => revealDetail(target, { project, host: hostName(project.hostId) })}
          leave={dismissDetail}
          name={name}
          detail={hostName(project.hostId)}
          visited={layout.visits[key]}
          items={items}
          expanded={expanded}
          toggle={() => toggle(key, expanded)}
          // Paseo carries the project into New workspace [NAV-04].
          create={() => navigation.openProject(project)}
          menu={(anchor) => setMenu({ project, anchor })}
        />
        {expanded ? (
          <>
            {items.filter((r) => r.bucket === "active").map((r) => line(r))}
            {hidden("waiting")}
            {hidden("merged")}
          </>
        ) : null}
      </View>
    );
  }
  const { visible, pinned, buried, rest } = projectGroups(refs, names, all, filtered, filters, layout);
  const concealed = filtered.filter((r) => buried.some((p) => p.key === r.project));

  const archiveMerged = (project?: ProjectRef) =>
    review({ mergedOnly: true, title: project ? "Merged in " + names.get(project.key) : "Merged across projects", rows: merged.filter((r) => !project || r.project === project.key) });
  const recentRows = recentWorkspaces(filtered);
  const hostName = (id: string) => hosts.find((h) => h.serverId === id)?.label ?? id;
  const openNow = current && (!filtered.includes(current) || (recent && !current.actionAt) || (!recent && !hiddenOpen && concealed.includes(current)));
  const menuRows = menu ? groupRows(menu.key) : [];

  return (
    <View ref={panel} style={{ flex: 1, paddingHorizontal: 8 }}>
      <SessionFeed />
      {remoteHosts.map((h) => (
        <RemoteActivity key={h.serverId} id={h.serverId} />
      ))}
      <View style={[styles.row, { gap: 3, marginVertical: 6 }]}>
        {["Projects", "Recent"].map((label, i) => (
          <Pressable
            key={label}
            accessibilityRole="tab"
            accessibilityState={{ selected: layout.recent === !!i }}
            onPress={() => {
              setLayout({ ...layout, recent: !!i, ...(current ? { expanded: { ...layout.expanded, [current.project]: true, [current.project + current.bucket]: true } } : {}) });
            }}
            style={{ flex: 1, alignItems: "center", paddingVertical: 7, borderRadius: 7, backgroundColor: layout.recent === !!i ? tint(c.foreground, 0.09) : undefined }}
          >
            <Text style={{ color: layout.recent === !!i ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{label}</Text>
          </Pressable>
        ))}
        <View ref={filterButton} collapsable={false}>
          <Button icon="filter" variant={narrowed ? "calm" : "ghost"} accessibilityLabel="Filter workspaces" onPress={() => atTrigger(filterButton.current, filter)} />
        </View>
      </View>
      <FilterControls
        open={filtering}
        close={() => filter(undefined)}
        filters={filters}
        set={(next) => {
          fold([]);
          setFilters(next);
        }}
        labels={labels}
        projects={refs.map((p) => [p.key, names.get(p.key)! + (hosts.length > 1 ? " · " + hostName(p.hostId) : "")])}
        hosts={hosts.map((h) => [h.serverId, h.label])}
      />
      <ScrollView onScroll={() => showDetail(undefined)} ref={scroll} keyboardShouldPersistTaps="handled">
        <HintArea>
          {openNow ? (
            <>
              <Text style={styles.muted}>Open now</Text>
              {line(current)}
            </>
          ) : null}
          {recent ? (
            <>
              {recentRows.map((r) => line(r))}
              {!recentRows.length && !openNow ? <Text style={styles.muted}>No recent workspaces</Text> : null}
            </>
          ) : (
            <>
              {pinned.map(projectGroup)}
              {pinned.length && rest.length ? <View style={[styles.divider, { marginVertical: 4 }]} /> : null}
              {rest.map(projectGroup)}
              {filtered.filter((r) => !names.has(r.project)).map((r) => line(r))}
              {buried.length ? (
                <>
                  <Pressable accessibilityRole="button" accessibilityState={{ expanded: hiddenOpen }} onPress={() => reveal(!hiddenOpen)} style={[styles.row, { padding: 9 }]}>
                    <Text style={[styles.muted, { flex: 1 }]}>
                      {hiddenOpen ? "Hide" : "Show"} {buried.length} hidden {buried.length === 1 ? "project" : "projects"}
                    </Text>
                    {!hiddenOpen ? <Signals rows={concealed} /> : null}
                  </Pressable>
                  {hiddenOpen ? buried.map(projectGroup) : null}
                </>
              ) : null}
              {!openNow && !visible.length && !filtered.length && narrowed ? <Text style={styles.muted}>No matches</Text> : null}
            </>
          )}
          {!recent && !narrowed && new Set(merged.map((r) => r.project)).size > 1 ? <Button label="Archive all merged" icon="archive" variant="ghost" onPress={() => archiveMerged()} /> : null}
        </HintArea>
      </ScrollView>
      {detail && !opened && !workspaceMenu && !filtering ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 10,
            right: 10,
            top: detail.top,
            bottom: detail.bottom,
            backgroundColor: c.surface1,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 9,
            padding: 12,
            gap: 6,
            zIndex: 10,
          }}
        >
          <ProjectPath project={detail.project} />
          <View style={styles.row}>
            <TablerIcon name="server" size={14} />
            <Text style={[styles.muted, { flex: 1 }]}>{detail.host}</Text>
          </View>
        </View>
      ) : null}
      {workspaceMenu ? (
        <WorkspaceMenu
          host={hostName(workspaceMenu.row.space.hostId)}
          anchor={workspaceMenu.anchor}
          title={workspaceMenu.row.title}
          tabs={workspaceMenu.row.tabs}
          archive={() => {
            review({ title: "Archive workspace?", rows: [workspaceMenu.row], single: true });
            manage(undefined);
          }}
          space={workspaceMenu.row.space}
          labels={labels.filter(([key]) => byLabel.find((g) => g.key === key)?.items.some((w) => w.hostId === workspaceMenu.row.space.hostId))}
          close={() => manage(undefined)}
        />
      ) : null}

      <SessionUndo act={act} />
      {menu && opened ? (
        <ProjectMenu
          anchor={opened.anchor}
          title={names.get(menu.key) ?? "Project"}
          pins={layout.pins}
          project={menu}
          host={hostName(menu.hostId)}
          hidden={!!layout.hidden[menu.key]}
          hide={() => {
            const hidden = { ...layout.hidden };
            if (hidden[menu.key]) delete hidden[menu.key];
            else hidden[menu.key] = Date.now();
            setLayout({ ...layout, hidden, pins: layout.pins.filter((k) => k !== menu.key) });
            setMenu(null);
          }}
          archiveMerged={
            merged.some((r) => r.project === menu.key)
              ? () => {
                  archiveMerged(menu);
                  setMenu(null);
                }
              : undefined
          }
          archiveAll={
            menuRows.length
              ? () => {
                  review({ title: "Archive workspaces in " + names.get(menu.key), rows: menuRows });
                  setMenu(null);
                }
              : undefined
          }
          close={() => setMenu(null)}
          update={(pins) => {
            setLayout({ ...layout, pins });
            setMenu(null);
          }}
        />
      ) : null}
      {archive ? <WorkspaceArchive {...archive} close={() => review(undefined)} /> : null}
      {act.options && view.data ? <SessionOptions spec={act.options} config={view.data.config} onStart={act.startWithChoice} onClose={act.closeOptions} /> : null}
      {act.placing ? <CodeRepoPicker placing={act.placing} onPick={act.place} onClose={act.cancelPlacing} /> : null}
    </View>
  );
}

function Signals({ rows }: { rows: Row[] }) {
  const alerts = (["input", "failed", "running", "unread"] as const).filter((state) => rows.some((r) => r.tabs.some((t) => t.state === state)));
  const check = rows.some((r) => r.check === "checks") ? "checks" : rows.some((r) => r.check === "manual") ? "manual" : undefined;
  return (
    <>
      {alerts.length ? <StateIcon state={alerts[0]} hint={alerts.map((a) => indicatorLabels[a]).join(" · ")} /> : null}
      {check ? <StateIcon state={check} /> : null}
    </>
  );
}

function ProjectPath({ project }: { project: ProjectRef }) {
  const data = useProject(project);
  const styles = useStyles();
  return data ? (
    <Text style={styles.text} numberOfLines={2}>
      {data.rootPath}
    </Text>
  ) : null;
}

function ProjectHeader({
  active,
  pinned,
  enter,
  leave,
  name,
  visited,
  detail,
  items,
  expanded,
  toggle,
  create,
  menu,
}: {
  active: boolean;
  pinned: boolean;
  enter: (target: View | null) => void;
  leave: () => void;
  name: string;
  visited?: number;
  detail: string;
  items: Row[];
  expanded: boolean;
  toggle: () => void;
  create: () => void;
  menu: (anchor: Anchor) => void;
}) {
  const styles = useStyles();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [now] = useState(Date.now);
  const trigger = useRef<View>(null);
  const header = useRef<View>(null);
  const showMenu = () => {
    leave();
    atTrigger(trigger.current, menu);
  };
  const context = {
    onContextMenu: (e: { preventDefault: () => void }) => {
      e.preventDefault();
      showMenu();
    },
  };
  const days = visited ? Math.floor((now - visited) / 86400000) : 0;
  return (
    <View
      ref={header}
      {...context}
      style={[
        styles.row,
        {
          borderRadius: 7,
          backgroundColor: hover ? tint(styles.c.foreground, 0.055) : undefined,
          gap: 4,
          minHeight: styles.compact ? 44 : 36,
          marginBottom: 4,
          paddingHorizontal: 7,
        },
      ]}
      onPointerEnter={() => {
        setHover(true);
        enter(header.current);
      }}
      onPointerLeave={() => {
        setHover(false);
        leave();
      }}
    >
      <Pressable
        style={[styles.row, { flex: 1, minHeight: styles.compact ? 44 : 36 }]}
        accessibilityRole="button"
        accessibilityLabel={name + (active ? " · Current project" : "") + " · " + detail}
        accessibilityState={{ expanded }}
        onPress={() => {
          leave();
          toggle();
        }}
        onLongPress={showMenu}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
      >
        <TablerIcon name={active ? "folderOpen" : pinned ? "folderStar" : "folder"} size={19} color={active ? mix(styles.c.accent, styles.c.foreground, 0.65) : styles.c.foregroundMuted} />
        <View style={{ flexShrink: 1 }}>
          <Text
            style={{ fontWeight: "500", color: active ? mix(styles.c.foreground, styles.c.accent, 0.72) : days >= 7 ? styles.c.foregroundMuted : styles.c.foreground, fontSize: 14, flexShrink: 1 }}
          >
            {name}
          </Text>
        </View>
        {days >= 7 ? <Text style={styles.muted}>{days}d</Text> : null}
        <View style={{ flex: 1 }} />
        {!expanded ? <Signals rows={items} /> : null}
      </Pressable>
      <View style={[styles.row, { opacity: hover || focus || styles.compact ? 1 : 0, gap: 1 }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"New workspace in " + name}
          onPress={create}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          style={{ padding: styles.compact ? 12 : 5 }}
        >
          <TablerIcon name="plus" color={styles.c.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Manage " + name}
          ref={trigger}
          onPress={showMenu}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          style={{ width: styles.compact ? 40 : 24, minHeight: styles.compact ? 44 : 28, justifyContent: "center", alignItems: "center" }}
        >
          <Text style={{ color: styles.c.foregroundMuted, fontSize: 20 }}>⋮</Text>
        </Pressable>
      </View>
    </View>
  );
}

function ProjectMenu({
  anchor,
  title,
  pins,
  project,
  host,
  hidden,
  hide,
  archiveAll,
  archiveMerged,
  close,
  update,
}: {
  title: string;
  anchor: Anchor;
  pins: string[];
  project: ProjectRef;
  host: string;
  hidden: boolean;
  hide: () => void;
  archiveAll?: () => void;
  archiveMerged?: () => void;
  close: () => void;
  update: (pins: string[]) => void;
}) {
  const details = useProject(project);
  const id = project.key;
  const at = pins.indexOf(id);
  const others = pins.filter((key) => key !== id);
  const move = (delta: number) => {
    others.splice(at + delta, 0, id);
    update(others);
  };
  return (
    <SidebarMenu anchor={anchor} title={title} onClose={close}>
      <MenuDetail>
        {host} · {details?.rootPath}
      </MenuDetail>
      {at > 0 ? <MenuItem icon="arrowUp" label="Move up" onPress={() => move(-1)} /> : null}
      {at >= 0 && at < pins.length - 1 ? <MenuItem icon="arrowDown" label="Move down" onPress={() => move(1)} /> : null}
      {!hidden ? <MenuItem icon={at < 0 ? "pin" : "pinOff"} label={at < 0 ? "Pin project" : "Unpin project"} onPress={() => update(at < 0 ? [...pins, id] : others)} /> : null}
      {archiveMerged ? <MenuItem icon="merge" label="Archive merged workspaces" onPress={archiveMerged} /> : null}
      {archiveAll ? <MenuItem icon="archive" label="Archive all workspaces" onPress={archiveAll} /> : null}
      <MenuItem icon={hidden ? "eye" : "eyeOff"} label={hidden ? "Unhide project" : "Hide project"} onPress={hide} />
    </SidebarMenu>
  );
}
