import { type ActionId, type AgentSummary, type AttentionView, type Item, itemSessions, SECTIONS } from "./attention";
import { ACTION_SESSION } from "./prompts";
import { issueName, itemKey } from "./identity";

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
  // Why it's in Doing or Waiting, in its section's words.
  status: string;
  // In Doing: the next move is mine.
  mine: boolean;
  // Its main action, where it's mine and isn't a session: I'm in one already.
  action?: ActionId;
}

// Actions that need a sheet of their own to choose from, which the footer doesn't have.
const SHEETED: ActionId[] = ["acknowledge", "request_review", "got_it"];

const refOf = ({ kind, repo, number, url }: { kind: "issue" | "pr"; repo: string; number: number; url: string }): FooterRef => ({
  kind,
  label: (kind === "issue" && issueName(itemKey(repo, number, "-"))) || String(number),
  url,
});

// The card in Doing or Waiting this session works on, as the card finds its sessions [SES-03, SES-08], or null.
export function chatFooter(view: Pick<AttentionView, "doing" | "waiting">, agents: AgentSummary[], agentId: string): ChatFooter | null {
  const items = [...view.doing, ...view.waiting].flatMap(({ items }) => items);
  const item = items.find((one) => itemSessions(agents, one).some((agent) => agent.id === agentId));
  if (!item) return null;
  const { target } = item;
  const elsewhere = target.number !== item.number || target.kind !== item.kind;
  const mine = SECTIONS[item.section].tab === "doing";
  const main = item.actions[0];
  const action = mine && main && !ACTION_SESSION[main] && !SHEETED.includes(main) ? main : undefined;
  return {
    item,
    refs: [refOf(item), ...(elsewhere ? [refOf(target)] : [])],
    status: SECTIONS[item.section].title,
    mine,
    action,
  };
}
