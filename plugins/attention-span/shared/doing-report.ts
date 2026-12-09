import { type AgentSummary, type AttentionView, type Item, itemSessions, type SectionId } from "./attention";
import { linkList } from "./format";
import { withInProgress } from "./in-progress";
import { wrapItems } from "./wrap-up";
import { copyRank, type Work, workEmoji } from "./work";

// What Copy doing copies: what I'm up to, as one Markdown list [ATT-25]. Pure, so the report's rules are testable;
// client/attention-screen.tsx offers it below Doing, and ⌘K opens the screen to copy it.

// My own work: In progress and my PRs, wherever they need me. Not a review asked of me, a reply, an answer or Wrap up, whatever
// is under them, since the section is the card's most urgent reason [ATT-02].
const MINE: ReadonlySet<SectionId> = new Set<SectionId>(["ready", "ci", "changes", "upstream", "needs_reviewer", "drafts"]);

interface Line {
  kind: "pr" | "issue";
  work?: Work;
  title: string;
  url: string;
  // When I or its sessions last touched it.
  at: string;
  // An issue's open PRs, or a stack's PRs above its bottom one.
  under: { title: string; url: string }[];
}

const latest = (...times: (string | null | undefined)[]) => times.reduce<string>((a, b) => (b && b > a ? b : a), "");

// Each line led by its kind, sorted by it like History's, the latest touched first within a kind; under each, its open PRs as
// plain links. Started issues count only once assigned to me.
export function doingCopy(view: AttentionView, agents: AgentSummary[]): { text: string; links: number } {
  const { started } = withInProgress(view, agents, wrapItems(view, agents));
  const cards = view.doing.filter((section) => MINE.has(section.id)).flatMap((section) => section.items);
  const lines: Line[] = [
    ...cards.map((item: Item) => ({
      kind: item.kind,
      work: item.work,
      title: item.title,
      url: item.url,
      at: latest(item.mineAt, ...itemSessions(agents, item).map((agent) => agent.lastActivityAt)),
      under: item.children.filter((row) => !row.issue && row.state !== "MERGED" && row.state !== "CLOSED"),
    })),
    ...started.flatMap(({ issue, assigned, at }) => (issue && assigned ? [{ kind: "issue" as const, work: issue.work, title: issue.title, url: issue.url, at, under: [] }] : [])),
  ];
  const sorted = lines.sort((a, b) => copyRank(a) - copyRank(b) || b.at.localeCompare(a.at));
  const text = sorted.map((line) => [linkList([{ ...line, mark: workEmoji(line) }]), ...line.under.map((pr) => `  ${linkList([pr])}`)].join("\n")).join("\n");
  return { text, links: sorted.reduce((sum, line) => sum + 1 + line.under.length, 0) };
}
