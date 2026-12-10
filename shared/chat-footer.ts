import { type AgentSummary, type Item, isWorking, itemSessions, SECTIONS } from "./attention";
import { issueName, itemKey } from "./identity";
import { type WrapView, wrapItems } from "./wrap-up";

// One of what the footer names: an issue or a pull request, by its icon and number, opening where it lives [SES-12].
export interface FooterRef {
  kind: "issue" | "pr";
  // Its number, or a Jira issue's name, without a host's sign.
  label: string;
  url: string;
}

// What the bottom of a session's chat says of the item it works on [SES-12].
export interface ChatFooter {
  item: Item;
  // The item, then the pull request its actions apply to where that's another.
  refs: FooterRef[];
  // The card's title: the issue's where there is one, else the PR's; to tell sessions apart.
  title: string;
  // Why it's in Doing or Waiting, in its section's words.
  status: string;
  // In Doing: the next move is mine.
  mine: boolean;
}

const refOf = ({ kind, repo, number, url }: { kind: "issue" | "pr"; repo: string; number: number; url: string }): FooterRef => ({
  kind,
  label: (kind === "issue" && issueName(itemKey(repo, number, "-"))) || String(number),
  url,
});

// The card in Doing or Waiting this session works on, as the card finds its sessions [SES-03, SES-08], or null; none while
// the session is working, so it doesn't distract from the turn under way. Finished work it's on is in Wrap up, by its row's
// sessions.
export function chatFooter(view: WrapView, agents: AgentSummary[], agentId: string): ChatFooter | null {
  const session = agents.find((agent) => agent.id === agentId);
  if (session && isWorking(session)) return null;
  const items = [...view.doing, ...view.waiting].flatMap(({ items }) => items);
  const ours = (sessions: AgentSummary[]) => sessions.some((agent) => agent.id === agentId);
  const item = items.find((one) => ours(itemSessions(agents, one))) ?? wrapItems(view, agents).find((one) => ours(one.wrap.sessions));
  if (!item) return null;
  const { target } = item;
  const elsewhere = target.number !== item.number || target.kind !== item.kind;
  // An issue I started that waits on my question is In progress first, as the screen lists it [SES-11, NXT-06].
  const started = item.section === "wait_answer" && session?.kind === "start" && session.itemKey.toLowerCase() === item.key.toLowerCase();
  const mine = started || SECTIONS[item.section].tab === "doing";
  return {
    item,
    refs: [refOf(item), ...(elsewhere ? [refOf(target)] : [])],
    title: item.title,
    status: started ? "In progress" : SECTIONS[item.section].title,
    mine,
  };
}
