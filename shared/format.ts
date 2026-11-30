import { repoOf, repoPlace } from "./identity";
import { sameName } from "./names";
// "5m", "3h", "4d", "2 months": how long ago an ISO timestamp was.
export function ago(iso: string, now: Date = new Date()): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 24) return `${months} months`;
  return `${Math.floor(days / 365)} years`;
}

export function daysSince(iso: string, now: Date): number {
  return (now.getTime() - new Date(iso).getTime()) / 86_400_000;
}

// A Markdown bullet list of links, for pasting a week's work into a report, each led by what kind of work it was:
// "- 🐞 [title](url)" [HIS-03, HIS-04]; or a nudge, each led by why and how long so it skims down the left edge:
// "- Review 2h: [title](url)" [WAI-03].
export function linkList(items: { title: string; url: string; lead?: string; mark?: string }[]): string {
  return items
    .map(({ title, url, lead, mark }) => `- ${mark ? `${mark} ` : ""}${lead ? `${lead}: ` : ""}[${title.replace(/[[\]\\]/g, "\\$&")}](${url})`)
    .join("\n");
}

// Where a card's item lives: "app" for my own repos, "acme/app" for anyone else's, so same-named repos don't blur [ATT-05, NXT-10].
// Another host's repository keeps its host, so it can't be taken for GitHub's of the same name.
export function repoLabel(repo: string, login: string | null): string {
  const { host, path } = repoPlace(repo);
  const cut = path.lastIndexOf("/");
  return cut > 0 && sameName(path.slice(0, cut), login) ? repoOf({ host, path: path.slice(cut + 1) }) : repo;
}

// An issue field value for a card: "🐟 Tiny (< 4h)" -> "Tiny", "🏕P2 Medium" -> "P2 Medium" [NXT-10]. The sheet keeps the full value.
export function shortValue(value: string): string {
  return (
    value
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .replace(/\s*\([^)]*\)\s*$/, "")
      .trim() || value
  );
}
