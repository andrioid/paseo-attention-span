// What an item's card and sheet say and offer, as plain data: client/attention-screen.tsx draws it and wires the presses
// [ATT-05, ATT-06].
import {
  type ActionId,
  type AgentSummary,
  type AttentionView,
  can,
  type Chip,
  type FailingChecks,
  agentState,
  type Item,
  looseSessions,
  type NextUpIssue,
  ownStack,
  reviewAgain,
  SECTIONS,
  type SubRow,
  type TabId,
  type Viewer,
  waitingKey,
  type WaitingOn,
  type WrapItem,
} from "./attention";
import { summarizeRerun } from "./checks";
import { nextUpSources, type SessionKind } from "./config";
import { ago, linkList } from "./format";
import { nextUpFilter } from "./next-up-filter";
import { ACTION_SESSION } from "./prompts";
import { isProject } from "./identity";
import { shownName } from "./names";
import { asksTeams, numberOf, rowOf } from "./words";
import { SYSTEMS, type Words, wordsAt } from "./systems";
import { doingCount, finishText } from "./wrap-up";

// A session's state, as a chip on its card: needing me beats working [ATT-07].
export function sessionSignal(agent: AgentSummary): Chip {
  const indicator = agentState(agent);
  if (indicator === "input") return { text: "agent needs you", tone: "warn", indicator };
  if (indicator === "failed") return { text: "agent failed", tone: "bad", indicator };
  if (indicator === "running") return { text: "agent working", tone: "neutral", indicator };
  if (indicator === "unread") return { text: "unread result", tone: "neutral", indicator };
  return { text: "agent idle", tone: "neutral" };
}

// The same state as a badge on the session's line in a sheet, where the line already says it's a session [SES-03, ATT-07].
export function sessionBadge(agent: AgentSummary): Chip {
  const signal = sessionSignal(agent);
  return { ...signal, text: signal.text.replace(/^agent /, "") };
}

export function actionLabel(action: ActionId, item: Item): string {
  // Review takes the whole stack; Rebase, my PRs in it [ATT-04].
  const stacked = ownStack(item.target).length > 1;
  return {
    reply: "Reply ↗",
    acknowledge: "Acknowledge",
    review: `${(item.target.stack?.length ?? 0) > 1 ? "Review stack" : "Review"}${reviewAgain(item.target).length ? " again" : ""}`,
    fix: "Fix CI",
    rerun: "Rerun failed jobs",
    start_job: item.target.pipelineMissing ? "Open pipelines ↗" : "Open pipeline ↗",
    address: "Address comments",
    update: "Update branch",
    rebase: stacked ? "Rebase stack" : "Rebase",
    refresh: "Refresh draft",
    ready: "Ready for review",
    request_review: "Request review",
    automerge: "Auto-merge",
    merge: "Merge",
    // Named where it isn't the card's own draft, as it may be a stack's top, or under an issue [PRS-16].
    close: item.draft && !item.closes ? "Close draft" : `Close ${numberOf(item.closes ?? item.target)}`,
    start: "Investigate",
    got_it: "Got it",
  }[action];
}

// How it'd be merged: what's chosen per merge, or the project's own way, with whether that squashes it [PRS-04].
export function byMethod({ mergeMethod, merging }: Item["target"]): string {
  if (mergeMethod) return ` (${mergeMethod})`;
  if (!merging) return "";
  const { squash, fixed } = merging;
  return ` (the project's method${squash === undefined ? "" : `, ${squash ? "commits squashed" : "no squash"}${fixed ? " as the project requires" : ""}`})`;
}

// What Merge asks before it does [PRS-04].
export const mergeQuestion = ({ target }: Item, hosts?: Viewer["hosts"]) =>
  `Merge ${wordsAt(target.repo, hosts).pr} ${target.number} into ${target.baseRefName}${byMethod(target)}?${wordsAt(target.repo, hosts).mergeWarning ? " " + wordsAt(target.repo, hosts).mergeWarning : ""}`;

// What Close asks before it does: which PR, whether it can be undone, and, under an issue I may close, a tick box to close it
// too (as not planned, where that's told apart), naming its other PRs that stay open [PRS-16, ATT-14].
export function closeQuestion(item: Item, viewer: Viewer | null): { text: string; option?: { label: string; note?: string } } {
  const closing = item.closes ?? item.target;
  const name = `${wordsAt(closing.repo, viewer?.hosts).pr} ${closing.number}`;
  const text = `Close ${name}? A comment is only posted if you write one.${can(viewer, closing.repo, "reopen") ? "" : " This can't be undone."}`;
  if (item.kind !== "issue" || !can(viewer, item.repo, "closeIssue")) return { text };
  const open = item.children.filter((row) => !row.issue && row.key !== closing.key && (row.state ? row.state === "OPEN" || row.state === "DRAFT" : !row.mergedAt));
  const names = open.map((row) => numberOf(rowOf(row), viewer?.hosts));
  const note = names.length ? `${names.join(", ")} ${names.length === 1 ? "stays" : "stay"} open` : undefined;
  return { text, option: { label: `Also close ${numberOf(item, viewer?.hosts)}`, ...(note ? { note } : {}) } };
}

// A draft made ready goes on to who should review it, where they can be asked [PRS-11].
export const asksReviewers = (item: Item, viewer: Viewer | null) => can(viewer, item.target.repo, "requestReviewers");

// What Next up offers of an issue besides opening it and its sessions: Claim, with Investigate claiming it first, or Unclaim for one
// that's mine, and closing it [NXT-05, NXT-07, NXT-11].
export function issueOffers({ repo }: Pick<NextUpIssue, "repo">, unclaimed: boolean, viewer: Viewer | null) {
  const claim = can(viewer, repo, "claim");
  return { claims: unclaimed && claim, start: unclaimed && claim ? "Claim & investigate" : "Investigate", unclaims: !unclaimed && claim, closes: can(viewer, repo, "closeIssue") };
}

// What an action will do, in the sheet, so pressing it makes sense [ATT-06]. Rerun's comes from the fetched checks.
function actionDetail(action: Exclude<ActionId, "rerun">, item: Item, viewer: Viewer | null = null): string {
  const { target } = item;
  const words = wordsAt(target.repo, viewer?.hosts);
  const { provider } = words;
  const pr = numberOf(target, viewer?.hosts);
  const base = target.baseRefName ?? target.defaultBranch ?? "its base";
  const stacked = ownStack(target).length > 1;
  const asking = (target.stack ?? []).filter((p) => p.review);
  const comments = item.person?.comments ?? [];
  return {
    reply: item.person ? `Opens ${shownName(item.person)}'s comment on ${wordsAt(item.repo, viewer?.hosts).provider}` : `Opens it on ${wordsAt(item.repo, viewer?.hosts).provider}`,
    acknowledge: comments.length === 1 ? `Reacts to ${comments[0].author}'s comment, which clears it` : `Pick which of the ${comments.length} waiting comments to react to`,
    review: reviewAgain(target).length
      ? "An agent reviews what changed since your last review and checks your earlier comments. Nothing is posted"
      : (target.stack?.length ?? 0) > 1
        ? `An agent reviews ${asking.map((p) => `${words.sigil.pr}${p.number}`).join(", ") || "the stack"} in a checkout of the stack's top and reports back. Nothing is posted`
        : `An agent reviews the ${words.pr} in a checkout and reports back. Nothing is posted`,
    start_job: target.pipelineMissing ? `Opens ${pr}'s pipelines on ${provider}, where one is run` : `Opens ${pr}'s pipeline on ${provider}, where its job is started`,
    fix: "An agent reads the failing logs and commits a fix, without pushing",
    address: "An agent works through the unresolved comments and applies the trivial ones, without pushing",
    update: `${provider} rebases ${pr} onto ${base}`,
    rebase: `An agent rebases ${stacked ? "the stack" : pr} onto ${base}. It pushes only if there were no conflicts`,
    refresh: `An agent rebases the draft onto ${base} and says what it still needs`,
    ready: `Takes ${pr} out of draft${asksReviewers(item, viewer) ? ", then asks who should review it" : ""}`,
    request_review: `Pick people${asksTeams(target.repo, viewer?.hosts) ? " or teams" : ""} to review ${pr}`,
    automerge: `${provider} merges ${pr} into ${base}${byMethod(target)} once checks pass`,
    merge: `Merges ${pr} into ${base}${byMethod(target)} now`,
    close: `Closes ${numberOf(item.closes ?? target, viewer?.hosts)}. A comment is posted only if you write one`,
    start: "An agent reads the issue and proposes a plan",
    got_it: `Clears this note. Nothing changes on ${provider}`,
  }[action];
}

// Where an action opens its item, for one that only does that.
export const actionUrl = (action: ActionId, { person, url, target }: Item): string | undefined => (action === "reply" ? (person?.url ?? url) : action === "start_job" ? target.pipelineUrl : undefined);

// A session is named for what started it; one of no kind, an Investigate's or a Fix my PR's just continues.
export const sessionLabel = (kind: SessionKind | undefined, item: Item) => (kind && kind !== "start" && kind !== "fixPr" ? actionLabel(kind, item) : "Continue session");

// What a session started without an action is [SES-01]: an issue investigated, my own PR investigated and fixed, and anyone
// else's reviewed, as their branch is never pushed [ATT-04]. A PR only a reply or mention brought has no stack to say whose
// it is, so it's reviewed.
export function startKind(target: Item["target"]): SessionKind {
  if (target.kind === "issue") return "start";
  const own = target.stack?.find((pr) => pr.number === target.number);
  return own && !own.review ? "fixPr" : "review";
}

// An issue's change, beside it in the sheet: a card's target, or a row under it. It may be at another host.
export type BesideIssue = { number: number; url: string; repo?: string; key?: string; stack?: { number: number }[] };

// What the line that opens an item where it is says, with its link to share: "Open PR on GitHub", or "Open issue" with the
// issue's change beside it [ATT-12, ATT-15].
export function openLabels(item: Pick<Item, "kind" | "repo" | "number">, pr?: BesideIssue, hosts?: Viewer["hosts"]) {
  const name = numberOf(item, hosts);
  const words = wordsAt(item.repo, hosts);
  const of = (name: string) => ({ label: `Copy link to ${name}`, done: `Copied link to ${name}` });
  if (!pr || item.kind !== "issue")
    return {
      label: `Open ${item.kind === "issue" ? "issue" : words.pr}`,
      detail: isProject(item.repo) ? name : `${item.repo}${name}`,
      accessibilityLabel: `Open ${item.kind === "issue" ? "issue" : words.pr} ${name} on ${words.provider}`,
      copy: of(name),
    };
  const { number, repo = pr.key ? rowOf({ key: pr.key, number: pr.number }).repo : item.repo } = pr;
  const [prName, prWords] = [numberOf({ kind: "pr", repo, number }, hosts), wordsAt(repo, hosts)];
  // The repo is on the sheet's top line already, so each half says only its number; one in a stack, where it sits.
  const place = pr.stack && pr.stack.length > 1 ? pr.stack.findIndex((p) => p.number === pr.number) : -1;
  return {
    label: "Open issue",
    detail: name,
    accessibilityLabel: `Open issue ${name} on ${words.provider}`,
    copy: of(name),
    beside: {
      repo,
      label: `Open ${prWords.pr}`,
      detail: place >= 0 ? `${prName} · ${place + 1} of ${pr.stack!.length}` : prName,
      accessibilityLabel: `Open ${prWords.pr} ${prName} on ${prWords.provider}${place >= 0 ? `, ${place + 1} of ${pr.stack!.length} in its stack` : ""}`,
      copy: of(prName),
    },
  };
}

// One line of an item's sheet, top to bottom; the client draws each and wires its press [ATT-06].
export type SheetStep =
  // A running session, in the line of what started it: it opens it [SES-03, ATT-07].
  | { kind: "session"; agent: AgentSummary; label: string }
  // A session action that asks first, with "…": the card's button is the one-tap start [SES-01, SES-02].
  | { kind: "ask"; action: ActionId; session: SessionKind; label: string; detail: string }
  // Rerun failed jobs, whose line comes from the fetched checks [PRS-09].
  | { kind: "rerun"; label: string }
  // A change on GitHub; closing it sits apart, below the work [ATT-06].
  | { kind: "action"; action: Exclude<ActionId, "rerun">; label: string; detail: string; housekeeping: boolean }
  // Open where it is, with an issue's PR beside it [ATT-12].
  | { kind: "github"; pr?: BesideIssue }
  // Another session only on purpose: quiet, near the end [SES-02, SES-03].
  | { kind: "start"; any: boolean; session: SessionKind }
  | { kind: "dismiss" };

// Everything an item's sheet offers [ATT-06].
export function sheetPlan(item: Item, sessions: AgentSummary[], viewer: Viewer | null = null): SheetStep[] {
  // Sessions none of its actions would start lead, needs me first [SES-03].
  const kinds = item.actions.flatMap((action) => ACTION_SESSION[action] ?? []);
  const steps: SheetStep[] = looseSessions(sessions, kinds).map((agent) => ({ kind: "session", agent, label: sessionLabel(agent.kind, item) }));
  for (const action of item.actions) {
    const session = ACTION_SESSION[action];
    const label = actionLabel(action, item);
    if (session) {
      // An action's session takes its line once it runs, so work on it stays in one place [SES-03].
      const running = sessions.filter((agent) => agent.kind === session);
      if (running.length) steps.push(...running.map((agent) => ({ kind: "session" as const, agent, label: sessionLabel(session, item) })));
      else steps.push({ kind: "ask", action, session, label, detail: actionDetail(action as Exclude<ActionId, "rerun">, item, viewer) });
    } else if (action === "rerun") {
      steps.push({ kind: "rerun", label });
    } else {
      steps.push({ kind: "action", action, label, detail: actionDetail(action, item, viewer), housekeeping: action === "close" });
    }
  }
  // Anything Attention Span doesn't cover [ATT-12], with an issue's PR beside it: the one its actions apply to, or in
  // History, where an issue is its own target, the first of the PRs that closed it.
  const pr = targetUrl(item) && item.target.kind === "pr" ? item.target : item.kind === "issue" && item.children[0] ? item.children[0] : undefined;
  steps.push({ kind: "github", ...(pr ? { pr } : {}) });
  // Nothing's left to start on once it's merged or closed, or out of my hands; a note is cleared with Got it, not dismissed [HIS-07].
  if (!item.closedAt && !item.change) steps.push({ kind: "start", any: sessions.length > 0, session: startKind(item.target) });
  // Doing and Waiting can be dismissed, apart at the bottom; History and Next up can't [ATT-08].
  if ((SECTIONS[item.section].tab === "doing" || SECTIONS[item.section].tab === "waiting") && !item.change) steps.push({ kind: "dismiss" });
  return steps;
}

// The card's main action: its first, though Request review leads only where a review is required. Elsewhere it's in the sheet [PRS-12].
// Close is only ever the sheet's, after the rest, but on a stale draft, where it's the likely next step [PRS-07, PRS-16].
export const mainAction = (item: Item): ActionId | undefined =>
  (item.actions[0] === "request_review" && item.section !== "needs_reviewer") || (item.actions[0] === "close" && item.section !== "drafts") ? undefined : item.actions[0];

// A sheet with one action is a wasted tap: the card shows that action instead of ›. Starting another session is quiet, so
// it doesn't count [ATT-06].
export function soleStep(steps: SheetStep[]): SheetStep | undefined {
  const loud = steps.filter((step) => step.kind !== "start");
  return loud.length === 1 ? loud[0] : undefined;
}

// Rerun's line before it's pressed: still checking, nothing it can rerun and why, or the failing checks to rerun [PRS-09].
// Checking can be pressed: the sheet closes, and the rerun goes ahead once the checks are in.
export type RerunState =
  | { state: "checking" | "unknown" | "none"; detail: string; note?: string }
  | { state: "elsewhere"; detail: string; failing: FailingChecks[] }
  // With what else is restarted.
  | { state: "ready"; failing: FailingChecks[]; note?: string };

export function rerunState(details: { data?: { failing: FailingChecks[] }; isLoading: boolean } | undefined, { ci }: Words = SYSTEMS.github): RerunState {
  if (!details || details.isLoading) return { state: "checking", detail: "Checking which checks failed…", note: ci.note };
  const failing = details.data?.failing;
  if (!failing) return { state: "unknown", detail: "Couldn't find the failing checks" };
  const summary = summarizeRerun(failing);
  if (summary.failed === 0) return { state: "none", detail: "No failed checks on the latest commit" };
  if (summary.runIds.length === 0) return { state: "elsewhere", detail: `${summary.failed} failed, ${ci.none}, so none can be rerun here`, failing };
  return { state: "ready", failing, note: ci.note };
}

// What a wait counts from, in words: my question, my tag, or my last push or reply [WAI-01].
export function waitedSince(reason: string | undefined): string {
  return reason === "question" ? "you asked" : reason === "tagged" ? "you tagged them" : "your last push or reply";
}

// Why it waits and how long, in Waiting only; Doing says what's mine to do. Once it has waited too long, where nudging is
// fair, the age itself turns amber with ⌛ and says so in words [WAI-01, ATT-11].
export function waitChips(item: Item, inWaiting: boolean, tooLongDays: number, now = new Date()): Chip[] {
  const { wait } = item;
  if (!wait || !inWaiting) return [];
  const age = ago(wait.since, now);
  const reason: Chip[] = wait.reason ? [{ text: wait.reason, tone: "neutral" }] : [];
  if (!wait.tooLong) return [...reason, { text: age, tone: "neutral" }];
  const since = waitedSince(wait.reason);
  const limit = `${tooLongDays} day${tooLongDays === 1 ? "" : "s"}`;
  return [...reason, { text: age, tone: "warn", icon: "hourglass", hint: `Waited too long: ${age} since ${since}, more than ${limit}` }];
}

// On an issue in Next up or In progress, that a question or tag of mine on it still waits on an answer, from whom and for
// how long, amber once too long, as its card in Waiting says [NXT-06, WAI-01, ATT-11].
export function issueWaitSignal(issue: Pick<NextUpIssue, "wait" | "waitingOn">, now = new Date()): Chip[] {
  const { wait, waitingOn = [] } = issue;
  if (!wait) return [];
  const age = ago(wait.since, now);
  const on = waitingOn.length ? `waiting on ${waitingOn.map(shownName).join(", ")}` : "waiting on an answer";
  const hint = `${on[0].toUpperCase()}${on.slice(1)}: ${age} since ${waitedSince(wait.reason)}${wait.tooLong ? ", too long" : ""}`;
  return [{ text: `${on} ${age}`, tone: wait.tooLong ? "warn" : "neutral", icon: "hourglass", hint }];
}

// "Review 2h", "Question 3d": why and how long, to lead a line in a nudge [WAI-03].
function nudgeLead(item: Item, now = new Date()): string | undefined {
  if (!item.wait) return undefined;
  const { reason, since } = item.wait;
  return reason ? `${reason[0].toUpperCase()}${reason.slice(1)} ${ago(since, now)}` : ago(since, now);
}

// A nudge's list: each line led by why and how long, linking what the person is asked to do. A review is of the PR, even
// on a card its issue leads [WAI-03].
export function nudgeList(items: Item[], now = new Date()): string {
  const linked = (item: Item) => (item.wait?.reason?.endsWith("review") && item.target.kind === "pr" ? item.target : item);
  return linkList(items.map((item) => ({ title: linked(item).title, url: linked(item).url, lead: nudgeLead(item, now) })));
}

// In a Waiting group, the card names whom else it waits on; the group names one [WAI-02].
export function alsoWaitingOn(item: Item, groupWho: WaitingOn | undefined): string[] {
  if (!groupWho) return [];
  return (item.waitingOn ?? []).filter((who) => waitingKey(who) !== waitingKey(groupWho)).map(shownName);
}

// The card's "when": a note's change, or how it finished, in the words Wrap up uses [HIS-05, HIS-07].
export function cardWhen(item: Item, now = new Date()): string | undefined {
  return item.change || item.closedAt ? finishText(item, now) : undefined;
}

// History is where I report from, so its cards copy their link in one tap; unread notes are not report rows [ATT-15].
export const copiesLink = (item: Item) => SECTIONS[item.section].tab === "history" && item.section !== "changed";

// The PR an item's actions apply to, where that isn't the item itself, like an issue's PR.
export const targetUrl = (item: Item) => (item.target.number !== item.number || item.target.kind !== item.kind ? item.target.url : undefined);

const isRed = (chips: Chip[]) => chips.some((chip) => chip.tone === "bad");

// The full stack is in the sheet; the card shows the PRs that need attention [ATT-04]. Once it shows any, it shows the PR an
// issue's actions apply to as well, tinted, and says that PR's facts there rather than in its meta, as the sheet does [ATT-06].
export function cardStack(item: Item): { rows: SubRow[]; target?: SubRow } {
  const target = targetUrl(item);
  const needing = item.children.some((child) => child.attention || isRed(child.chips));
  const rows = needing ? item.children.filter((child) => child.attention || isRed(child.chips) || child.url === target) : [];
  return { rows, target: rows.find((child) => child.url === target) };
}

// An issue's chips are about the PR its actions apply to. Where its stack line shows that PR, each is said once, on that PR's
// row, and the meta keeps only what the row doesn't say; "PR #103" and "stack of 2" are the stack line itself. The sheet always
// shows the row; a card only when a PR in the stack needs attention [ATT-04, ATT-06].
export function stackMetaChips(item: Item, targetRow: SubRow | undefined): Chip[] {
  if (!targetRow) return item.chips;
  const onRow = new Set(targetRow.chips.map((chip) => chip.text));
  return item.chips.filter((chip) => !/^(PR #|MR !)\d+$/.test(chip.text) && !/^stack of \d+$/.test(chip.text) && !onRow.has(chip.text));
}

// Each tab's count: History's finished work in the weeks it shows [HIS-01], Doing with Wrap up's rows [ATT-09, ATT-22], work
// waiting on several people once, and every issue in Next up.
function nextUpUnclaimed(view: Pick<AttentionView, "unclaimed" | "scopes" | "config" | "sources" | "projects" | "projectFilter" | "hosts">) {
  return nextUpFilter({
    unclaimed: view.unclaimed,
    selected: view.scopes,
    sources: nextUpSources(view.config, view.hosts),
    selectedSources: view.sources,
    projects: view.projects,
    selectedProjects: view.projectFilter,
  }).shown;
}

export function tabCounts(
  view: Pick<AttentionView, "history" | "count" | "waiting" | "assigned" | "unclaimed" | "scopes" | "config" | "sources" | "projects" | "projectFilter" | "hosts">,
  wrap: WrapItem[],
): Record<TabId, number> {
  return {
    history: view.history.filter((item) => item.section === "done" && !!item.closedAt).length,
    doing: doingCount(view, wrap),
    waiting: new Set(view.waiting.flatMap((group) => group.items.map((item) => item.key))).size,
    // Unclaimed as its filter leaves it, so the tab says what the list shows [NXT-03, NXT-09].
    next: view.assigned.length + nextUpUnclaimed(view).length,
  };
}
