import { type ProjectRef, type WorkspaceRef, type PluginSidebarViewProps, useAgents, useHosts, usePaseo, useProjects, useSettings, useWorkspace, useWorkspaces } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import type { SessionEntries } from "../shared/session-cache";
import { type SessionRow, type Bucket, actionTime, mergedForCleanup, recentSessions, sidebarRows, matchesSession, mergedItem } from "../shared/sidebar";
import { archiveAllClean, cleanSingle, sessionCleanliness } from "../shared/wrap-up";
import { useView } from "./data";
import { SESSIONS_QUERY_KEY, useSessions } from "./sessions";
import { everyPage } from "../shared/paging";
import { isWorking } from "../shared/attention";
import { SessionPill, SessionFeed, SessionUndo, useSessionActions } from "./chat-footer";
import { CodeRepoPicker, SessionOptions } from "./pickers";
import { StylesProvider, Button, TablerIcon, tint, useStyles } from "./ui";
import { layoutSettings } from "./preferences";
import { ViewPlaces } from "./places";
import { Dialog } from "./sheet";

type Layout = z.infer<typeof layoutSettings.schema>;
type Row = SessionRow & { key: string; open: () => void; project: string; name: string };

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

// Serialize rapid expansion and selection changes against Paseo's revisioned device settings.
function Navigation({ active, navigation, initial, save }: PluginSidebarViewProps & { initial: Layout; save: (v: Layout) => Promise<boolean> }) {
  const styles = useStyles(),
    { c } = styles;
  const toast = useToast();
  const [layout, setLayout] = useState(initial);
  // Sort on the visits at launch so navigating never moves a project under the pointer [NAV-06].
  const [startup] = useState(initial.visits);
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
  const [query, search] = useState("");
  const term = query.trim().toLowerCase();
  const [menu, setMenu] = useState<ProjectRef | null>(null);
  const [archive, setArchive] = useState<ProjectRef | "all" | null>(null);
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
  const workspaces = useWorkspaces({ where: (w) => !w.background && !w.archivingAt, groupBy: (w) => w.project.key });
  const titles = useAgents({ orderBy: ["createdAt", "desc"], where: (a) => !a.background && !a.parentAgent, groupBy: (a) => ({ key: a.ref.key, title: a.title ?? a.provider }) });
  const byWorkspace = useAgents({ where: (a) => !a.background && !a.parentAgent, orderBy: ["createdAt", "desc"], groupBy: (a) => a.workspace.key });
  const position = useMemo(() => {
    const projectFor = new Map<string, string>();
    for (const group of workspaces) for (const w of group.items) projectFor.set(w.key, group.key);
    const result = new Map<string, string>();
    for (const group of byWorkspace) for (const ref of group.items) result.set(ref.key, projectFor.get(group.key) ?? "");
    return result;
  }, [byWorkspace, workspaces]);
  const names = new Map(projects.map((g) => [g.key, g.title ?? g.items[0].id]));
  const rows = useMemo(() => new Map(sidebarRows(view.data, sessions.data ?? [], entries).map((row) => [row.id, row])), [entries, sessions.data, view.data]);
  const recent = layout.recent && !term;
  // Snapshot signals work across connected hosts. Message timestamps require the full agent list,
  // fetched per remote host only while Recent is visible [NAV-07, NAV-09].
  const statusGroups = useAgents({
    where: (a) => a.hostId !== local && !a.background && !a.parentAgent,
    groupBy: (a) => (a.requiresAttention ? (a.attentionReason === "finished" ? "unread" : "input") : isWorking(a) ? "running" : "idle"),
  });
  const signals = new Map(statusGroups.flatMap((group) => group.items.map((ref) => [ref.key, group.key] as const)));
  const remoteHosts = hosts.filter((h) => local && h.serverId !== local);
  const remoteLists = useQueries({
    queries: remoteHosts.map(({ serverId }) => ({
      queryKey: ["attention-span", "remote-messages", serverId],
      enabled: recent,
      refetchInterval: recent ? 30000 : (false as const),
      queryFn: async () => {
        const host = await paseo.hosts.client(serverId);
        const agents = await everyPage((page) => host.agents.list({ page }));
        return new Map(agents.map(({ agent }) => [agent.id, actionTime(agent)]));
      },
    })),
  });
  const remoteTimes = new Map(remoteHosts.map((host, i) => [host.serverId, remoteLists[i].data]));
  const [previewId, setPreviewId] = useState<string>();
  const all: Row[] = titles.map((group) => {
    const ref = group.items[0];
    const project = position.get(ref.key) ?? "";
    const row = ref.hostId === local ? rows.get(ref.id) : undefined;
    const signal = signals.get(ref.key);
    return {
      ...(row ?? {
        id: ref.id,
        title: group.title ?? "Session",
        bucket: "active" as const,
        actionAt: remoteTimes.get(ref.hostId)?.get(ref.id) ?? null,
        ci: false,
        input: signal === "input",
        unread: signal === "unread",
        running: signal === "running",
      }),
      key: ref.key,
      open: () => navigation.openAgent(ref),
      project,
      name: names.get(project) ?? "Other sessions",
    };
  });
  // The isolated preview daemon has no agent provider. Its sessions come from the preview source.
  if (view.data?.fixture && projects.length) {
    const project = projects[0].key;
    for (const row of rows.values())
      all.push({
        ...row,
        title: row.title.startsWith("Fixture session") ? (row.footer?.title ?? row.title) : row.title,
        key: row.id,
        project,
        name: names.get(project)!,
        open: () => setPreviewId(row.id),
      });
  }
  const activeKey = view.data?.fixture ? previewId : active.agent?.key;
  const current = all.find((row) => row.key === activeKey);
  // Hold the group the user was reading until they leave it [NAV-11].
  const [held, hold] = useState<{ key: string; bucket: Bucket } | null>(null);
  if (current?.key !== held?.key && (!current || (view.data && sessions.data))) {
    hold(current ? { key: current.key, bucket: current.bucket } : null);
    if (current) {
      const project = current.project;
      setLayout({ ...layout, expanded: { ...layout.expanded, [project]: true, [project + current.bucket]: true } });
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
  const toggle = (key: string, open: boolean) => setLayout((old) => ({ ...old, expanded: { ...old.expanded, [key]: !open } }));
  const scroll = useRef<ScrollView>(null);
  const selected = useRef<View>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const list = scroll.current;
      const node = list?.getInnerViewNode();
      if (list && node) selected.current?.measureLayout(node, (_x, y) => list.scrollTo({ y: Math.max(0, y - 90), animated: false }));
    });
    return () => cancelAnimationFrame(frame);
  }, [current?.key, recent, term]);
  function line(row: Row) {
    const chosen = activeKey === row.key;
    return (
      <View
        key={row.key}
        ref={chosen ? selected : undefined}
        style={{ paddingHorizontal: 7, paddingVertical: 4, marginVertical: 1, borderRadius: 7, backgroundColor: chosen ? tint(c.foreground, 0.09) : undefined }}
      >
        <View style={[styles.row, { gap: 5, rowGap: 1, flexWrap: "wrap" }]}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              search("");
              row.open();
            }}
            style={[styles.row, { flex: 1, minHeight: 24, gap: 5 }]}
          >
            <View style={{ width: 14, alignItems: "center" }}>
              <Signals rows={[row]} agent />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 12.5, lineHeight: 17, color: row.bucket === "active" || chosen ? c.foreground : c.foregroundMuted }}>{row.title}</Text>
              {recent ? (
                <Text style={styles.muted}>
                  {row.name}
                  {row.bucket === "merged" ? " · Merged" : ""}
                </Text>
              ) : null}
            </View>
          </Pressable>
          {row.ci ? <TablerIcon name="ci" size={14} color={c.statusDanger} /> : null}
          {row.footer && actions && view.data ? <SessionPill footer={row.footer} view={view.data} act={act} actions={actions} onInspect={() => inspect(row.id)} /> : null}
        </View>
      </View>
    );
  }
  const groupRows = (p: string) => all.filter((r) => r.project === p);
  function projectGroup(project: ProjectRef) {
    const key = project.key;
    const name = names.get(key)!;
    const matches = name.toLowerCase().includes(term);
    const items = groupRows(key).filter((r) => matches || matchesSession(r, term));
    const spaces = workspaces.find((g) => g.key === key)?.items ?? [];
    const empty = spaces.filter((w) => !byWorkspace.some((g) => g.key === w.key));
    if (!matches && !items.length) return null;
    const expanded = !!term || (layout.expanded[key] ?? (current ? current.project === key : projects.length <= 3));
    const hidden = (bucket: Bucket) => {
      const group = items.filter((r) => r.bucket === bucket);
      if (!group.length) return null;
      const id = key + bucket,
        shown = !!term || !!layout.expanded[id];
      const overdue = group.filter((r) => r.footer?.item?.wait?.tooLong).length;
      return (
        <View>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: shown }} onPress={() => toggle(id, shown)} style={{ marginLeft: 26, paddingVertical: 5 }}>
            <Text style={styles.muted}>
              {shown ? "Hide" : "Show"} {group.length} {bucket}
              {!shown && overdue ? <Text style={{ color: c.statusWarning }}> · {overdue} overdue</Text> : null}
            </Text>
          </Pressable>
          {shown ? group.map(line) : null}
          {!term && shown && bucket === "merged" ? <Button icon="archive" variant="ghost" label="Archive all merged" onPress={() => setArchive(project)} /> : null}
        </View>
      );
    };
    const host = hosts.length > 1 ? hosts.find((h) => h.serverId === project.hostId)?.label : undefined;
    return (
      <View key={key}>
        <ProjectHeader
          project={project}
          name={name}
          host={host}
          visited={layout.visits[key]}
          items={items}
          expanded={expanded}
          toggle={() => toggle(key, expanded)}
          // Paseo carries the project into New workspace [NAV-04].
          create={() => navigation.openProject(project)}
          menu={() => setMenu(project)}
        />
        {expanded ? (
          <>
            {items.filter((r) => r.bucket === "active").map(line)}
            {empty.map((space) => (
              <Workspace key={space.key} space={space} open={() => navigation.openWorkspace(space)} />
            ))}
            {hidden("waiting")}
            {hidden("merged")}
          </>
        ) : null}
      </View>
    );
  }
  const refs = projects.map((p) => p.items[0]);
  const pinned = layout.pins.flatMap((key) => refs.find((p) => p.key === key) ?? []);
  const rest = refs.filter((p) => !layout.pins.includes(p.key)).sort((a, b) => (startup[b.key] ?? 0) - (startup[a.key] ?? 0));
  const merged = all.filter((r) => r.bucket === "merged" && mergedItem(r.footer));
  const mergeRows = archive ? mergedForCleanup(merged, archive === "all" ? undefined : archive.key) : [];
  const clean = mergeRows.filter(cleanSingle);
  // An open chat with no action appears separately, without joining the history [NAV-02].
  const recentRows = recentSessions(all);
  return (
    <View style={{ flex: 1, paddingHorizontal: 8 }}>
      <SessionFeed />
      <View style={[styles.row, { gap: 3, marginVertical: 6 }]}>
        {["Projects", "Recent"].map((label, i) => (
          <Pressable
            key={label}
            accessibilityRole="tab"
            accessibilityState={{ selected: layout.recent === !!i }}
            onPress={() => {
              search("");
              setLayout({ ...layout, recent: !!i, ...(current ? { expanded: { ...layout.expanded, [current.project]: true, [current.project + current.bucket]: true } } : {}) });
            }}
            style={{ flex: 1, alignItems: "center", paddingVertical: 7, borderRadius: 7, backgroundColor: layout.recent === !!i ? tint(c.foreground, 0.09) : undefined }}
          >
            <Text style={{ color: layout.recent === !!i ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <TextInput
        value={query}
        onChangeText={search}
        placeholder="Find project, session or PR"
        accessibilityLabel="Find project, session or PR"
        placeholderTextColor={c.foregroundMuted}
        style={{ color: c.foreground, backgroundColor: tint(c.foreground, 0.055), paddingHorizontal: 9, paddingVertical: 7, borderRadius: 7, fontSize: 12, marginBottom: 6 }}
      />
      <ScrollView ref={scroll} keyboardShouldPersistTaps="handled">
        {recent ? (
          <>
            {current && !current.actionAt ? (
              <>
                <Text style={styles.muted}>Open now</Text>
                {line(current)}
              </>
            ) : null}
            {recentRows.map(line)}
            {!current && !recentRows.length ? <Text style={styles.muted}>No recent sessions</Text> : null}
          </>
        ) : (
          <>
            {pinned.map(projectGroup)}
            {pinned.length && rest.length ? <View style={[styles.divider, { marginVertical: 4 }]} /> : null}
            {rest.map(projectGroup)}
            {all.filter((r) => !names.has(r.project) && matchesSession(r, term)).map(line)}
          </>
        )}
        {merged.length && !term && (recent || new Set(merged.map((r) => r.project)).size > 1) ? (
          <Button label="Archive all merged" icon="archive" variant="ghost" onPress={() => setArchive("all")} />
        ) : null}
      </ScrollView>
      <SessionUndo act={act} />
      {menu ? (
        <ProjectMenu
          title={names.get(menu.key) ?? "Project"}
          pins={layout.pins}
          id={menu.key}
          close={() => setMenu(null)}
          update={(pins) => {
            setLayout({ ...layout, pins });
            setMenu(null);
          }}
        />
      ) : null}
      {archive ? (
        <Dialog title={archive === "all" ? "Merged across projects" : "Merged in " + names.get(archive.key)} onClose={() => setArchive(null)}>
          <Text style={styles.text}>
            {clean.length} ready to archive. {mergeRows.length - clean.length} left for individual review in Wrap up.
          </Text>
          {mergeRows
            .filter((item) => !cleanSingle(item))
            .map((item) => (
              <Text key={item.key} style={{ color: c.statusWarning }}>
                {item.title} · {item.wrap.sessions.some((s) => sessionCleanliness(s) === "dirty") ? "Uncommitted changes or unpushed commits" : "Check in Wrap up"}
              </Text>
            ))}
          {clean.map((item) => (
            <Text key={item.key} style={styles.muted}>
              {item.title}
            </Text>
          ))}
          <Button
            icon="archive"
            label={"Archive " + clean.length + " clean sessions"}
            disabled={!clean.length || act.busy.size > 0}
            onPress={() => {
              setArchive(null);
              void archiveAllClean(clean, (items) => act.archiveRows(items, false)).then((note) => {
                if (note) toast.error(note);
              });
            }}
          />
        </Dialog>
      ) : null}
      {act.options && view.data ? <SessionOptions spec={act.options} config={view.data.config} onStart={act.startWithChoice} onClose={act.closeOptions} /> : null}
      {act.placing ? <CodeRepoPicker placing={act.placing} onPick={act.place} onClose={act.cancelPlacing} /> : null}
    </View>
  );
}

function Signals({ rows, agent = false }: { rows: Row[]; agent?: boolean }) {
  const { c } = useStyles();
  return (
    <>
      {rows.some((r) => r.input) ? <View accessible accessibilityLabel="Needs input" style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.statusWarning }} /> : null}
      {rows.some((r) => r.unread) ? <View accessible accessibilityLabel="Unread result" style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.foreground }} /> : null}
      {!agent && rows.some((r) => r.ci) ? <TablerIcon name="ci" color={c.statusDanger} size={14} /> : null}
      {agent && rows.some((r) => r.running && !r.input) ? (
        <View accessible accessibilityLabel="Running" style={{ width: 10, height: 10, borderRadius: 6, borderColor: c.foregroundMuted, borderWidth: 1.5 }} />
      ) : null}
    </>
  );
}

function Workspace({ space, open }: { space: WorkspaceRef; open: () => void }) {
  const workspace = useWorkspace(space);
  const styles = useStyles();
  return workspace ? (
    <Pressable onPress={open} accessibilityRole="button" style={{ paddingLeft: 26, paddingVertical: 6 }}>
      <Text style={styles.muted}>{workspace.title ?? workspace.name}</Text>
    </Pressable>
  ) : null;
}

// Match Paseo's project placeholder palette and placement key. The plugin API exposes
// an icon revision but no image, so use the generated initial for every project.
const projectColors = ["#7a6aa8", "#3d7ea6", "#388068", "#a4673a", "#b05c80", "#6a70b8", "#368080", "#b06260", "#8f7838", "#5179b0"];

function ProjectInitial({ project, name }: { project: ProjectRef; name: string }) {
  let hash = 0;
  for (const char of JSON.stringify([project.hostId, project.id])) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const label = name.trim().split("/").filter(Boolean).at(-1) ?? name;
  return (
    <View aria-hidden style={{ width: 16, height: 16, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: projectColors[hash % projectColors.length] }}>
      <Text style={{ color: "#ffffff", fontSize: 9 }}>{Array.from(label)[0]?.toUpperCase()}</Text>
    </View>
  );
}

function ProjectHeader({
  project,
  name,
  visited,
  items,
  expanded,
  toggle,
  create,
  menu,
  host,
}: {
  project: ProjectRef;
  name: string;
  host?: string;
  visited?: number;
  items: Row[];
  expanded: boolean;
  toggle: () => void;
  create: () => void;
  menu: () => void;
}) {
  const styles = useStyles();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [now] = useState(Date.now);
  const days = visited ? Math.floor((now - visited) / 86400000) : 0;
  return (
    <View style={[styles.row, { gap: 4, minHeight: 34 }]} onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}>
      <Pressable
        style={[styles.row, { flex: 1, minHeight: 32 }]}
        accessibilityRole="button"
        accessibilityLabel={host ? name + " · " + host : name}
        accessibilityState={{ expanded }}
        onPress={toggle}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
      >
        {hover || focus ? <TablerIcon name={expanded ? "chevronDown" : "chevronRight"} size={16} color={styles.c.foregroundMuted} /> : <ProjectInitial project={project} name={name} />}
        <Text style={{ fontWeight: "600", color: days >= 7 ? styles.c.foregroundMuted : styles.c.foreground, fontSize: 13, flexShrink: 1 }}>
          {name}
          {host ? " · " + host : ""}
        </Text>
        {days >= 7 ? <Text style={styles.muted}>{days}d</Text> : null}
        <View style={{ flex: 1 }} />
        {!expanded ? <Signals rows={items} /> : null}
      </Pressable>
      <View style={[styles.row, { opacity: hover || focus || styles.compact ? 1 : 0, gap: 1 }]}>
        <Pressable accessibilityRole="button" accessibilityLabel={"New workspace in " + name} onPress={create} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} style={{ padding: 5 }}>
          <TablerIcon name="plus" color={styles.c.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Manage " + name}
          onPress={menu}
          onFocus={() => setFocus(true)}
          onBlur={() => setFocus(false)}
          style={{ width: 24, alignItems: "center" }}
        >
          <Text style={{ color: styles.c.foregroundMuted, fontSize: 20 }}>⋮</Text>
        </Pressable>
      </View>
    </View>
  );
}

function ProjectMenu({ title, pins, id, close, update }: { title: string; pins: string[]; id: string; close: () => void; update: (pins: string[]) => void }) {
  const at = pins.indexOf(id);
  const others = pins.filter((key) => key !== id);
  const move = (delta: number) => {
    others.splice(at + delta, 0, id);
    update(others);
  };
  return (
    <Dialog title={title} onClose={close}>
      {at > 0 ? <Button label="Move up" onPress={() => move(-1)} /> : null}
      {at >= 0 && at < pins.length - 1 ? <Button label="Move down" onPress={() => move(1)} /> : null}
      <Button label={at < 0 ? "Pin project" : "Unpin project"} onPress={() => update(at < 0 ? [...pins, id] : others)} />
    </Dialog>
  );
}
