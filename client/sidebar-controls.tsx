import { type Anchor, SidebarMenu, MenuItem, MenuField, MenuDetail } from "./sidebar-menu";
import { type WorkspaceRef, type ProjectRef, useWorkspace, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View, Text, Pressable } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { archiveWorkspaces } from "../shared/rpc";
import { type Filters, emptyFilters, labelKey, type WorkspaceRow, type SessionRow } from "../shared/sidebar";

import { indicatorLabels } from "../shared/attention";
import { Dialog } from "./sheet";
import { Button, useStyles, mix, tint, useCopy } from "./ui";

// Paseo snapshots expose names only. Keep the same hue for a label in both themes.
const hues = ["#946de1", "#398bc4", "#289265", "#c27b3e", "#c05899", "#6579ce", "#238d90", "#be5959"];
export function LabelChip({ label, onPress, removable }: { label: string; onPress?: () => void; removable?: boolean }) {
  const { c } = useStyles();
  let hash = 0;
  for (const ch of labelKey(label)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = hues[hash % hues.length];
  const chip = (
    <View style={{ maxWidth: "100%", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, backgroundColor: tint(hue, 0.16) }}>
      <Text numberOfLines={1} style={{ fontWeight: "500", fontSize: 11, lineHeight: 15, color: mix(c.foreground, hue, 0.62) }}>
        {label}
        {removable ? " ×" : ""}
      </Text>
    </View>
  );
  return onPress ? (
    <Pressable style={{ maxWidth: "100%", flexShrink: 1, paddingVertical: 2 }} accessibilityRole="button" accessibilityLabel={"Filter by " + label} onPress={onPress}>
      {chip}
    </Pressable>
  ) : (
    chip
  );
}

type Category = Exclude<keyof Filters, "attention" | "text">;
type Options = [string, string][];
const categories: Record<Category, string> = { agents: "Agent status", checks: "Checks", labels: "Labels", projects: "Projects", hosts: "Hosts" };
export function FilterControls({
  filters,
  set,
  projects,
  hosts,
  labels,
  open,
  close,
}: {
  filters: Filters;
  set: (value: Filters) => void;
  projects: Options;
  hosts: Options;
  labels: Options;
  open?: Anchor;
  close: () => void;
}) {
  const styles = useStyles();
  const [page, show] = useState<Category>();
  const [find, search] = useState("");
  const options: Record<Category, Options> = {
    projects,
    hosts,
    labels: [["", "Unlabelled"], ...labels],
    agents: [
      ["input", indicatorLabels.input],
      ["failed", indicatorLabels.failed],
      ["running", indicatorLabels.running],
      ["unread", indicatorLabels.unread],
      ["idle", "Idle"],
    ],
    checks: [
      ["checks", indicatorLabels.checks],
      ["manual", indicatorLabels.manual],
    ],
  };
  function toggle(key: Category, id: string) {
    const values = filters[key];
    set({ ...filters, [key]: values.includes(id) ? values.filter((v) => v !== id) : [...values, id] });
  }
  const keys = Object.keys(categories) as Category[];
  const chips = keys.flatMap((key) => filters[key].map((id) => ({ isLabel: key === "labels" && !!id, title: options[key].find(([v]) => v === id)?.[1] ?? id, remove: () => toggle(key, id) })));
  if (filters.attention) chips.unshift({ isLabel: false, title: "Attention only", remove: () => set({ ...filters, attention: false }) });
  if (filters.text.trim()) chips.push({ isLabel: false, title: filters.text, remove: () => set({ ...filters, text: "" }) });
  const done = () => {
    show(undefined);
    search("");
    close();
  };
  return (
    <>
      {chips.length ? (
        <View style={[styles.wrap, { marginBottom: 6 }]}>
          {chips.map(({ title, remove, isLabel }, i) => (
            <Pressable
              key={i}
              accessibilityRole="button"
              accessibilityLabel={"Remove filter " + title}
              onPress={remove}
              style={{ padding: 6, borderRadius: 8, backgroundColor: styles.c.surface2, maxWidth: "100%" }}
            >
              {isLabel ? (
                <LabelChip label={title} removable />
              ) : (
                <Text style={styles.muted} numberOfLines={1}>
                  {title} ×
                </Text>
              )}
            </Pressable>
          ))}
          <Button label="Clear" variant="ghost" onPress={() => set(emptyFilters)} />
        </View>
      ) : null}
      {open ? (
        <SidebarMenu
          anchor={open}
          title={page ? categories[page] : "Filter workspaces"}
          back={
            page
              ? () => {
                  show(undefined);
                  search("");
                }
              : undefined
          }
          onClose={done}
        >
          {page ? (
            <>
              {options[page].length > 5 ? <MenuField value={find} onChangeText={search} placeholder={"Find " + categories[page].toLowerCase()} /> : null}
              {options[page]
                .filter(([, label]) => label.toLowerCase().includes(find.trim().toLowerCase()))
                .map(([id, label]) => (
                  <MenuItem key={id} label={label} checked={filters[page].includes(id)} onPress={() => toggle(page, id)}>
                    {page === "labels" && id ? <LabelChip label={label} /> : null}
                  </MenuItem>
                ))}
              {!options[page].some(([, label]) => label.toLowerCase().includes(find.trim().toLowerCase())) ? <MenuDetail>No matches</MenuDetail> : null}
            </>
          ) : (
            <>
              <MenuField value={filters.text} onChangeText={(text) => set({ ...filters, text })} placeholder="Find project, workspace, issue or PR" />
              <MenuItem label="Attention only" checked={filters.attention} onPress={() => set({ ...filters, attention: !filters.attention })} />
              {keys
                .filter((key) => key !== "hosts" || hosts.length > 1)
                .map((key) => (
                  <MenuItem
                    key={key}
                    label={categories[key]}
                    icon={({ agents: "bot", checks: "checks", labels: "tag", projects: "folder", hosts: "server" } as const)[key]}
                    count={filters[key].length}
                    more
                    onPress={() => show(key)}
                  />
                ))}
            </>
          )}
          <View style={[styles.row, { paddingHorizontal: 5, marginTop: 5, justifyContent: "space-between" }]}>
            <Button label="Clear" variant="ghost" disabled={!chips.length} onPress={() => set(emptyFilters)} />
            <Button label="Done" variant="solid" onPress={done} />
          </View>
        </SidebarMenu>
      ) : null}
    </>
  );
}

// Workspace actions apply to every tab [NAV-15, NAV-16].
export function WorkspaceMenu({
  anchor,
  archive,
  tabs,
  space,
  title,
  labels,
  host,
  close,
}: {
  anchor: Anchor;
  host: string;
  archive: () => void;
  tabs: SessionRow[];
  space: WorkspaceRef;
  title: string;
  labels: Options;
  close: () => void;
}) {
  const styles = useStyles(),
    toast = useToast(),
    paseo = usePaseo();
  const workspace = useWorkspace(space);
  const copy = useCopy();
  const [page, show] = useState<"rename" | "labels">();
  const [value, set] = useState("");
  const [busy, working] = useState(false);
  const handle = paseo.workspaces.ref(space);
  const run = async (work: () => Promise<unknown>, stay = false) => {
    working(true);
    try {
      await work();
      if (!stay) close();
      else set("");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Workspace action failed");
    } finally {
      working(false);
    }
  };
  const assigned = workspace?.labels ?? [];
  const name = workspace?.title ?? workspace?.branch ?? workspace?.name ?? "Workspace";
  return (
    <SidebarMenu
      anchor={anchor}
      title={page === "rename" ? "Rename workspace" : page === "labels" ? "Workspace labels" : title}
      back={
        page
          ? () => {
              show(undefined);
              set("");
            }
          : undefined
      }
      onClose={close}
    >
      {page === "rename" ? (
        <>
          <MenuDetail>Applies to all sessions in {name}.</MenuDetail>
          <MenuField value={value} onChangeText={set} placeholder="Workspace name" />
          <View style={[styles.row, { justifyContent: "flex-end", padding: 5 }]}>
            <Button label="Save" variant="solid" busy={busy} disabled={!value.trim()} onPress={() => void run(() => handle.setTitle(value.trim()))} />
          </View>
        </>
      ) : page === "labels" ? (
        <>
          <MenuDetail>Shared by all sessions in {name}</MenuDetail>
          {labels.map(([key, label]) => {
            const on = assigned.some((l) => labelKey(l) === key);
            return (
              <MenuItem key={key} label={label} checked={on} disabled={busy} onPress={() => void run(() => handle.setLabel(label, { assigned: !on }), true)}>
                <LabelChip label={label} />
              </MenuItem>
            );
          })}
          <MenuField value={value} onChangeText={set} placeholder="Label name" />
          <View style={[styles.row, { justifyContent: "space-between", padding: 5 }]}>
            <Button label="Assign label" variant="ghost" disabled={!value.trim() || busy} onPress={() => void run(() => handle.setLabel(value.trim(), { assigned: true }), true)} />
            <Button label="Done" variant="solid" onPress={close} />
          </View>
        </>
      ) : (
        <>
          <MenuDetail>
            {workspace ? workspace.projectDisplayName + " · " : ""}
            {title !== name ? name + " · " : ""}
            {host}
          </MenuDetail>
          {workspace?.branch && workspace.branch !== name ? <MenuDetail>{workspace.branch}</MenuDetail> : null}
          {assigned.length ? (
            <View style={styles.wrap}>
              {assigned.map((label) => (
                <LabelChip key={label} label={label} />
              ))}
            </View>
          ) : null}
          <MenuItem
            icon="pencil"
            label="Rename workspace"
            disabled={!workspace}
            onPress={() => {
              set(name);
              show("rename");
            }}
          />
          <MenuItem
            icon="copy"
            label="Copy workspace link"
            onPress={() => {
              copy("paseo://h/" + encodeURIComponent(space.hostId) + "/workspace/" + encodeURIComponent(space.id), "Workspace link copied");
              close();
            }}
          />
          <MenuItem icon="tag" label="Workspace labels" more disabled={!workspace} onPress={() => show("labels")} />
          <MenuItem icon="archive" label="Archive workspace" disabled={busy} onPress={archive} />
          {tabs.map((tab) => (
            <MenuDetail key={tab.id}>
              {tab.title} · {tab.state === "idle" ? "Idle" : indicatorLabels[tab.state]}
              {tab.check ? " · " + indicatorLabels[tab.check] : ""}
              {tab.footer ? " · " + tab.footer.repo + " " + tab.footer.refs.map((r) => "#" + r.label).join(" ") : ""}
            </MenuDetail>
          ))}
        </>
      )}
    </SidebarMenu>
  );
}

type ArchiveRow = WorkspaceRow & { projectRef: ProjectRef; key: string; name: string };
export function WorkspaceArchive({ title, rows, single, close }: { title: string; rows: ArchiveRow[]; single?: boolean; close: () => void }) {
  const styles = useStyles(),
    toast = useToast(),
    submit = useRpc(archiveWorkspaces);
  const [busy, working] = useState(false);
  const groups = Array.from(new Map(rows.map((r) => [r.projectRef.key, r.projectRef])).values());
  async function run(selected: ArchiveRow[], archive: boolean, stop?: string[]) {
    const results = [];
    for (const group of groups) {
      const members = selected.filter((r) => r.projectRef.key === group.key);
      if (!members.length) continue;
      const checked = await submit({ host: group.hostId, project: group.id, ids: members.map((r) => r.id), archive, stop });
      for (const row of members) {
        const result = checked.find((r) => r.id === row.id);
        if (result) results.push({ ...result, row });
      }
    }
    return results;
  }
  const review = useQuery({ queryKey: ["attention-span", "workspace-archive", rows.map((r) => r.key)], queryFn: () => run(rows, false), gcTime: 0, retry: false });
  const stop = single && review.data?.[0]?.canStop ? review.data[0].busy : undefined;
  const ready = review.data?.filter((r) => !r.reason || stop).map((r) => r.row) ?? [];
  async function archive() {
    working(true);
    try {
      const result = await run(ready, true, stop);
      const count = result.filter((r) => r.archived).length;
      const failure = result.find((r) => !r.archived);
      if (failure) {
        toast.error(failure.reason ?? "Archive failed");
        await review.refetch();
      } else {
        toast.show(count + " archived · " + (rows.length - count) + " kept");
        close();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Archive failed");
    } finally {
      working(false);
    }
  }
  return (
    <Dialog title={title} onClose={close}>
      <Text style={styles.text}>
        {review.error ? "Couldn’t check workspaces" : review.isFetching ? "Checking workspaces…" : "Paseo archives all tabs in each workspace and removes its managed worktree."}
      </Text>
      {review.data?.map(({ row, reason }) => (
        <Text key={row.key} style={reason ? { color: styles.c.statusWarning } : styles.text}>
          {groups.length > 1 ? row.name + " · " : ""}
          {row.title} · {reason ?? "Ready"}
        </Text>
      ))}
      {stop ? <Text style={styles.text}>This stops work in the workspace.</Text> : null}
      <Button
        label={stop ? "Stop and archive" : single ? "Archive workspace" : "Archive " + ready.length + " safe " + (ready.length === 1 ? "workspace" : "workspaces")}
        variant={single ? "danger" : "solid"}
        busy={busy}
        disabled={!ready.length || review.isFetching || !!review.error}
        onPress={() => void archive()}
      />
    </Dialog>
  );
}
