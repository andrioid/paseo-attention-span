import type { Calls } from "./calls";
import type { archiveWorkspaces } from "../shared/rpc";
import { mergedItem, type WorkspaceRow } from "../shared/sidebar";

type Submit = Calls<{ archiveWorkspaces: typeof archiveWorkspaces }>["archiveWorkspaces"];
type Row = WorkspaceRow & { projectRef: { key: string; hostId: string; id: string } };

export async function checkWorkspaces<T extends Row>(submit: Submit, rows: T[], mergedOnly = false, archive = false, stop?: string[]) {
  const results = [];
  const groups = new Map(rows.map((r) => [r.projectRef.key, r.projectRef]));
  for (const group of groups.values()) {
    const members = rows.filter((r) => r.projectRef.key === group.key);
    const merged = mergedOnly
      ? members.map((row) => ({
          id: row.id,
          tabs: row.tabs.map((t) => t.id),
          keys: [...new Set(row.tabs.flatMap((t) => mergedItem(t.footer)?.wrap.keys ?? []))],
        }))
      : undefined;
    let checked: Awaited<ReturnType<Submit>>;
    try {
      checked = await submit({ host: group.hostId, project: group.id, ids: members.map((r) => r.id), merged, archive, stop });
    } catch {
      checked = [];
    }
    for (const row of members) {
      const result = checked.find((r) => r.id === row.id);
      results.push({ row, ...(result ?? { id: row.id, archived: false, reason: archive ? "Couldn’t confirm archive" : "Couldn’t check workspace", busy: [], canStop: false, unknown: true }) });
    }
  }
  return results;
}

export async function finishArchive<T extends Row>(submit: Submit, review: Awaited<ReturnType<typeof checkWorkspaces<T>>>, mergedOnly = false, stop?: string[]) {
  const ready = review.filter((r) => !r.reason || stop).map((r) => r.row);
  const result = await checkWorkspaces(submit, ready, mergedOnly, true, stop);
  const archived = result.filter((r) => r.archived).length;
  const kept = [...review.filter((r) => r.reason && !stop), ...result.filter((r) => !r.archived)];
  const unknown = kept.filter((r) => "unknown" in r).length;
  return { summary: archived + " archived · " + (kept.length - unknown) + " kept" + (unknown ? " · " + unknown + " unconfirmed" : ""), kept, partial: archived !== ready.length };
}
