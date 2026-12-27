import { type AgentSummary, type WrapItem, type AttentionView, type Item, isWorking, memberKeys, SECTIONS } from "./attention";
import { issueName, issueUrl, itemKey } from "./identity";
import { type StartedIssue, startedIssues } from "./in-progress";
import { providerAt } from "./systems";
import { type WrapView, wrapItems, finishedItems } from "./wrap-up";

// One of what the footer names: an issue or a pull request, by its icon and number, opening where it lives [SES-12].
export interface FooterRef {
  kind: "issue" | "pr";
  // Its number, or a Jira issue's name, without a host's sign.
  label: string;
  url: string;
}

// What the bottom of a session's chat says of the item it works on [SES-12]: a card's item, or an issue I started that In
// progress shows before it has a card, as when there's no pull request yet [SES-11].
export type ChatFooter = FooterText & ({ item: Item; started?: never } | { started: StartedIssue; item?: never });

interface FooterText {
  // Where it lives, for its words: issue or merge request, PR.
  repo: string;
  // The item, then the pull request its actions apply to where that's another.
  refs: FooterRef[];
  // The card's title: the issue's where there is one, else the PR's; to tell sessions apart.
  title: string;
  // Why it's in Doing or Waiting, in its section's words.
  status: string;
  check?: "checks" | "manual";
  // In Doing: the next move is mine.
  mine: boolean;
}

const refOf = ({ kind, repo, number, url }: { kind: "issue" | "pr"; repo: string; number: number; url: string }): FooterRef => ({
  kind,
  label: (kind === "issue" && issueName(itemKey(repo, number, "-"))) || String(number),
  url,
});

type FooterView = WrapView & Pick<AttentionView, "count" | "assigned" | "unclaimed" | "config">;

export function mergedItem(footer?: ChatFooter): WrapItem | undefined {
  const item = footer?.item;
  if (!item?.wrap || item.wrap.ask || item.closedUnmerged || item.section !== "wrap") return;
  if (item.change ? item.change.kind !== "merged" : item.kind !== "pr" && !item.children.some((child) => child.mergedAt || child.state === "MERGED")) return;
  return item as WrapItem;
}

function sessionItems(view: FooterView, agents: AgentSummary[]) {
  const wrap = wrapItems(view, agents);
  const open = new Map<string, Item>();
  for (const group of [...view.doing, ...view.waiting])
    for (const item of group.items) {
      if (item.closedAt) continue;
      for (const key of memberKeys(item)) {
        const id = key.toLowerCase();
        if (open.has(id)) continue;
        // An issue session follows the leading action. A PR session follows its own stack.
        const card = item.prCards?.find((pr) => pr.children.some((child) => child.key.toLowerCase() === id));
        open.set(id, card ?? item);
      }
    }
  // Finished work still identifies a busy conversation. Only wrapItems grants archive actions.
  const finished = new Map<string, Item>();
  for (const item of finishedItems(view)) for (const key of memberKeys(item)) if (!finished.has(key.toLowerCase())) finished.set(key.toLowerCase(), item);
  const found = new Map<string, ChatFooter>();
  for (const started of startedIssues(view, agents, wrap)) for (const agent of started.sessions) found.set(agent.id, startedFooter(started, view));
  for (const item of wrap) for (const agent of item.wrap.sessions) found.set(agent.id, itemFooter(item, agent));
  for (const agent of agents) {
    const item = open.get(agent.itemKey.toLowerCase());
    if (item) found.set(agent.id, itemFooter(item, agent));
    else if (!found.has(agent.id)) {
      const closed = finished.get(agent.itemKey.toLowerCase());
      if (closed) found.set(agent.id, itemFooter({ ...closed, actions: [] }, agent));
    }
  }
  return found;
}

// Nothing while the session works on its turn or starts up, so it doesn't distract; it's back when the turn ends. What I
// have open from it keeps it until I close it.
export function chatFooter(view: FooterView, agents: AgentSummary[], agentId: string, held = false): ChatFooter | null {
  if (!held && agents.some((agent) => agent.id === agentId && isWorking(agent))) return null;
  return sessionItems(view, agents).get(agentId) ?? null;
}

function itemFooter(item: Item, session: AgentSummary): ChatFooter {
  const { target } = item;
  const elsewhere = target.number !== item.number || target.kind !== item.kind;
  // An issue I started that waits on my question is In progress first, as the screen lists it [SES-11, NXT-06].
  const started = item.section === "wait_answer" && session?.kind === "start" && session.itemKey.toLowerCase() === item.key.toLowerCase();
  const mine = started || SECTIONS[item.section].tab === "doing";
  return {
    item,
    repo: target.repo,
    refs: [refOf(item), ...(elsewhere ? [refOf(target)] : [])],
    title: item.title,
    check: item.ciFailing ? "checks" : item.section === "ci" || item.actions.includes("start_job") ? "manual" : undefined,
    status: started ? "In progress" : item.section === "ci" && !item.ciFailing ? "Start pipeline" : SECTIONS[item.section].title,
    mine,
  };
}

// An issue I started, by Next up's card where it knows it, else by its session's title: it's In progress, mine to move on.
function startedFooter(started: StartedIssue, view: Pick<AttentionView, "hosts">): ChatFooter {
  const { repo, number, issue } = started;
  const url = issue?.url ?? issueUrl({ repo, number }, providerAt(repo, view.hosts)) ?? "";
  const label = issueName(itemKey(repo, number, "-")) || String(number);
  return { started, repo, refs: [{ kind: "issue", label, url }], title: issue?.title ?? started.sessions[0]?.title ?? `Issue ${label}`, status: "In progress", mine: true };
}
