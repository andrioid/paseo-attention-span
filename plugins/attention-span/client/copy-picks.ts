import type { PluginScreenParams } from "@getpaseo/plugin/client";
import type { AgentSummary, AttentionView, FeedStatus, TabId } from "../shared/attention";
import { doingCopy } from "../shared/doing-report";
import { thisWeekCopy } from "../shared/history-report";

// ⌘K's Copy doing and Copy this week. ⌘K can't show a toast, so each opens the screen with when it was picked, and the
// screen copies there once what it copies is known: Doing once every host has answered and its sessions are listed, History
// once every host has answered. A host that failed doesn't hold it up. Each pick copies once, however often the screen
// opens [ATT-25, HIS-03].

type CopyWhat = "copyDoing" | "copyWeek";

let picks = 0;
export const copyParams = (what: CopyWhat): PluginScreenParams => ({ [what]: `${Date.now()}-${++picks}` });

// What to copy and what to say: the tab it's from, the text (empty when there's nothing) and the toast's words.
export interface CopyPick {
  tab: TabId;
  text: string;
  said: string;
}

const links = (n: number) => `${n} link${n === 1 ? "" : "s"}`;

// Doing's copy and what the toast says of it, for the line below Doing too.
export function copyDoingPick(view: AttentionView, sessions: AgentSummary[]): CopyPick {
  const doing = doingCopy(view, sessions);
  return { tab: "doing", text: doing.text, said: doing.links ? `Copied ${links(doing.links)} of what you're doing` : "Nothing in Doing to copy" };
}

const picked = new Set<string>();
// Every host has answered or failed at least once; until then the view shows some hosts' work only. One host alone is
// answered once it has failed, as is a server from before that doesn't say.
const answered = (feed: FeedStatus) => !!feed.fetchedAt || (feed.answered ?? !!feed.error);

// The pick in the screen's params, once what it copies is known, and only the first time. `sessions` is undefined until
// Paseo's sessions are listed.
export function takeCopyPick(params: PluginScreenParams | undefined, view: AttentionView | undefined, sessions: AgentSummary[] | undefined): CopyPick | null {
  if (!view) return null;
  const take = (what: CopyWhat) => {
    const id = `${what}:${params?.[what]}`;
    return !!params?.[what] && !picked.has(id) && !!picked.add(id);
  };
  if (sessions && answered(view.feeds.live) && take("copyDoing")) return copyDoingPick(view, sessions);
  if (answered(view.feeds.history) && take("copyWeek")) {
    const week = thisWeekCopy(view.history, view.historyFilter ?? []);
    return { tab: "history", text: week.text, said: week.links ? `Copied ${links(week.links)} from This week` : "Nothing finished this week" };
  }
  return null;
}
