import {
  ACTION_NEEDS,
  type ActionId,
  baseItem,
  type Attention,
  type CardChange,
  changesOn,
  type Chip,
  type CloseAsk,
  type Item,
  type LastReview,
  type NextUpIssue,
  type Person as ShownPerson,
  type ProjectInfo,
  type Reviewer,
  SECTION_ORDER,
  SECTIONS,
  type SectionId,
  type SubRow,
  type Target,
  type WaitingOn,
} from "../shared/attention";
import { type AttentionConfig, FIELD_ROLES, type MergeMethod, nextUpField } from "../shared/config";
import { ago, daysSince } from "../shared/format";
import { GITHUB_HOST, issueName, issueNames } from "../shared/identity";
import { type Work, workChip, workOf } from "../shared/work";
import { excerpt, plainText } from "./markdown";
import { type Change, type Conversation, type HistoryData, type Issue, type ItemRef, type LiveData, type Message, type Person, samePerson } from "./model";
import { issueFor } from "./references";
import { ISSUE_RULES, type IssueState, nudgeable, pick, PR_RULES, type PrState, replyActions, rulesBlock } from "./rules";
import { sameName, shownName } from "../shared/names";
import { wordsOfKey } from "../shared/systems";

// Turns one refresh worth of facts, in our own models, into what needs me. Pure, so every rule is testable.

export interface ClassifyInput {
  data: LiveData;
  config: AttentionConfig;
  now: Date;
  // Hears each change Merge isn't known of, which nothing else has said [PRS-04].
  untold?: (key: string) => void;
}

// How long a pipeline may take to show up after the last that happened there.
const PIPELINE_MS = 10 * 60_000;

// My PRs in a stack, or others' asking for my review: what each says about the stack's item [ATT-04].
interface Part {
  section: SectionId;
  actions: ActionId[];
  chips: Chip[];
  person?: ShownPerson;
  waitingOn?: WaitingOn[];
  wait?: Item["wait"];
  othersActivityAt: string;
  mineAt?: string;
  problem?: string;
}

const EPOCH = "1970-01-01T00:00:00Z";
const rank = (section: SectionId) => SECTION_ORDER.indexOf(section);
// Section order, then newest first.
export const compareItems = (a: Item, b: Item) => rank(a.section) - rank(b.section) || (b.closedAt ?? b.othersActivityAt).localeCompare(a.closedAt ?? a.othersActivityAt);
const latest = (...dates: (string | null | undefined)[]) => dates.reduce<string>((max, date) => (date && date > max ? date : max), EPOCH);
const chip = (text: string, tone: Chip["tone"] = "neutral"): Chip => ({ text, tone });
// Behind is shown on rows that appear anyway, neutral and never a reason by itself; conflicts are what's flagged [UPS-07].
const behindChip = (count: number | true, base: string) => chip(count === true ? `behind ${base}` : `${count} behind ${base}`);
const asCalled = ({ login, name }: Person) => ({ login, ...(name ? { name } : {}) });
const person = (who: Person | null, since: string): ShownPerson | undefined => (who ? { ...asCalled(who), avatarUrl: who.avatarUrl, bot: who.kind === "bot", since } : undefined);

// Who opened it, which their line says with an icon rather than a quote [ATT-19].
const author = (who: Person | null, since: string): ShownPerson | undefined => {
  const shown = person(who, since);
  return shown ? { ...shown, role: "author" } : undefined;
};

// Stacks, followed through base/head branch names, among my PRs and those asking for my review, whoever opened them; each
// from its bottom PR up [ATT-04]. A fork's branch isn't the repo's, so a PR from a fork is never a parent.
function buildStacks(prs: Change[]) {
  // Submitted rounds have fixed heads. A branch name alone cannot establish their ancestry.
  const byHead = new Map(prs.filter((pr) => !pr.fromFork && !pr.round).map((pr) => [`${pr.repo}\0${pr.head}`, pr]));
  const parentOf = (pr: Change) => {
    const parent = byHead.get(`${pr.repo}\0${pr.base}`);
    return parent === pr ? undefined : parent;
  };
  const stacks: Change[][] = [];
  const seen = new Set<Change>();
  const walk = (pr: Change, stack: Change[]) => {
    if (seen.has(pr)) return;
    seen.add(pr);
    stack.push(pr);
    for (const child of prs.filter((candidate) => parentOf(candidate) === pr)) walk(child, stack);
  };
  const byNumber = [...prs].sort((a, b) => a.number - b.number);
  for (const pr of byNumber) {
    if (parentOf(pr)) continue;
    const stack: Change[] = [];
    stacks.push(stack);
    walk(pr, stack);
  }
  for (const pr of byNumber) if (!seen.has(pr)) stacks.push([pr]); // cycles, in theory
  return { stacks, parentOf };
}

// What each PR's checks, reviews and branches say, worked out once per PR.
function prState(
  pr: Change,
  {
    config,
    now,
    isMe,
    isOther,
    parentOf,
  }: { config: AttentionConfig; now: Date; isMe: (who: Person | null | undefined) => boolean; isOther: (who: Person | null | undefined) => boolean; parentOf: (pr: Change) => Change | undefined },
) {
  const anyFailing = pr.checks === "failing";
  const anyPending = pr.checks === "pending";
  const mergeBlocked = !!pr.mergeBlocked;
  const behindBy = pr.behindBy ?? 0;
  const approved = pr.decision === "approved";
  // Where the repo requires checks, only those count; one that hasn't reported yet shows as blocking the merge while CI runs.
  // Where it requires none, every check counts [PRS-14].
  const required = pr.requiredChecks;
  const ciFailing = required?.required ? required.failing > 0 : anyFailing;
  const ciPending = !ciFailing && (required?.required ? required.pending > 0 || (anyPending && mergeBlocked) : anyPending);
  const missing = now.getTime() - Date.parse(pr.updatedAt) >= PIPELINE_MS ? pr.pipelineMissing : undefined;
  const unresolved = pr.threads.filter((thread) => !thread.resolved);
  const last = (thread: (typeof unresolved)[number]) => thread.messages.at(-1);
  const onMe = unresolved.filter((thread) => !isMe(last(thread)?.author));
  const pushedAt = pr.pushedAt ?? pr.lastCommitAt ?? pr.createdAt;
  const changesRequestedAt = latest(...pr.reviews.filter((r) => r.state === "changes_requested").map((r) => r.at));
  return {
    ciFailing,
    ciPending,
    manualJob: !!pr.manualJob || !!missing,
    missing,
    optionalFailing: !ciFailing && anyFailing,
    optionalPending: !ciFailing && !ciPending && anyPending,
    // Any check still to report, required or not, failing ones besides, or whether it may merge: the live feed is fetched
    // again until none is [FRESH-01].
    checksRunning: pr.checking || anyPending || (required?.pending ?? 0) > 0,
    conflicts: !!pr.conflicts,
    unknown: pr.checking || !!pr.unread || [pr.checks, pr.conflicts, pr.mergeBlocked, pr.behindBy, pr.decision].includes(undefined),
    mergeBlocked,
    approved,
    // Only what's recorded as owed: a pending request, even one whose reviewer I can't see, or a decision. Who has
    // reviewed doesn't count; a reviewer's request goes once they review, so a comment leaves the next move to
    // me. The repo decides what counts as a review, not us [PRS-12].
    asked: pr.requested.length > 0 || approved || pr.decision === "changes_requested",
    // Only where its provider says so; nothing is made of not knowing [PRS-12].
    reviewRequired: pr.reviewRequired === true,
    autoMerge: pr.autoMerge,
    threadsOnMe: onMe.length,
    botThreadsOnly: onMe.length > 0 && onMe.every((thread) => thread.openedBy?.kind === "bot"),
    // Requested changes stay mine until I push after them.
    changes: onMe.length > 0 || (pr.decision === "changes_requested" && !(pushedAt > changesRequestedAt)),
    repliedAt: latest(...unresolved.filter((thread) => isMe(last(thread)?.author)).map((thread) => last(thread)?.createdAt)),
    // My last conversation comment, like a nudge: it brings a dismissed PR back, but doesn't restart its wait [ATT-08].
    commentedAt: latest(...pr.comments.filter((c) => isMe(c.author)).map((c) => c.createdAt)),
    pushedAt,
    behindBy,
    updateFirst: !!behindBy && !pr.mergesBehind,
    // A stacked PR no longer builds on its parent's latest version [UPS-02].
    outOfSync: !!parentOf(pr) && !!behindBy,
    stale: daysSince(pr.updatedAt, now) >= config.staleDraftDays,
    othersActivityAt: latest(
      ...pr.comments.filter((c) => isOther(c.author)).map((c) => c.createdAt),
      ...pr.threads
        .flatMap((t) => t.messages)
        .filter((c) => isOther(c.author))
        .map((c) => c.createdAt),
      ...pr.reviews.filter((r) => isOther(r.by)).map((r) => r.at),
    ),
  };
}

type PrFacts = ReturnType<typeof prState>;

// A PR's chips in order, as [when, chip]: the item's from my stack's bottom PR, and each sub-row's [ATT-04, UPS-07].
type ChipFacts = { pr: Change; s: PrFacts; base: string; now: Date; section?: SectionId; rulesBlocked?: boolean; own?: boolean };
type ChipRule = [when: (c: ChipFacts) => boolean, chip: Chip | ((c: ChipFacts) => Chip)];
const CI_FAILING: ChipRule = [({ s }) => s.ciFailing, { ...chip("CI failing", "bad"), indicator: "checks" as const }];
const MANUAL_JOB: ChipRule = [
  ({ s }) => s.manualJob && !s.ciFailing,
  ({ s }) => ({ ...chip(s.missing ? "required pipeline hasn't run" : "manual job to start", "warn"), indicator: "manual" as const }),
];
const CONFLICTS: ChipRule = [({ s }) => s.conflicts, chip("conflicts", "bad")];
const BEHIND: ChipRule = [({ s }) => !!s.behindBy, ({ s, base }) => behindChip(s.behindBy, base)];
const REBASING: ChipRule = [({ pr }) => !!pr.rebasing, chip("rebasing")];
// What its provider last tried itself and couldn't, in its words, until it tries again.
const problemOf = (pr: Change) => (pr.rebasing ? undefined : pr.mergeError);
const PROBLEM: ChipRule = [({ pr }) => !!problemOf(pr), ({ pr }) => ({ ...chip("couldn't merge or rebase", "bad"), hint: problemOf(pr) })];
const PR_CHIPS: ChipRule[] = [
  [({ pr, s }) => pr.draft && s.stale, ({ pr, now }) => chip(`untouched ${ago(pr.updatedAt, now)}`, "warn")],
  [({ pr, s }) => s.approved && !pr.draft, chip("approved", "good")],
  [({ rulesBlocked }) => !!rulesBlocked, chip("blocked by repo rules", "warn")],
  [({ s }) => s.autoMerge, chip("auto-merge on", "good")],
  [({ pr }) => pr.decision === "changes_requested", chip("changes requested", "warn")],
  [({ s }) => s.threadsOnMe > 0, ({ s }) => chip(`${s.threadsOnMe} unresolved`, "warn")],
  REBASING,
  PROBLEM,
  // Why it has no Merge, where nothing else says; what isn't known is said above the lists [PRS-04].
  [({ pr, section }) => !pr.rebasing && (section === "ready" || section === "needs_reviewer") && pr.checking && !pr.unread, chip("checking if it can merge")],
  // One CI chip at most: failing, a job to start by hand, running, optional checks failing, or passed once it may merge, where something ran [PRS-14].
  CI_FAILING,
  MANUAL_JOB,
  [({ s }) => s.ciPending, chip("CI running")],
  [({ s }) => s.optionalFailing && !s.ciPending, chip("optional checks failing", "warn")],
  [
    ({ pr, s, section }) => section === "ready" && !s.unknown && !s.updateFirst && !s.ciFailing && !s.ciPending && !s.optionalFailing && !pr.nothingRan,
    ({ s }) => chip(s.optionalPending ? "required checks passed" : "CI passed", "good"),
  ],
  CONFLICTS,
  BEHIND,
];
const SUB_CHIPS: ChipRule[] = [
  [({ s }) => s.approved, chip("approved", "good")],
  // Only mine are mine to ask someone on, where a review is required [PRS-12].
  [({ pr, s, own }) => !!own && !pr.draft && !s.asked && s.reviewRequired, chip("no reviewer", "warn")],
  REBASING,
  PROBLEM,
  CI_FAILING,
  MANUAL_JOB,
  CONFLICTS,
  BEHIND,
];
const chipsFor = (rules: ChipRule[], facts: ChipFacts) => rules.filter(([when]) => when(facts)).map(([, made]) => (typeof made === "function" ? made(facts) : made));

export function classify({ data, config, now, untold }: ClassifyInput): Attention {
  const isMe = (who: Person | null | undefined) => samePerson(who, data.viewer);
  const isOther = (who: Person | null | undefined) => !!who && !isMe(who);

  const mentions = new Map<string, ShownPerson>();
  for (const node of data.mentions) {
    const waiting = waitingMention(node, data.viewer);
    if (waiting) mentions.set(node.key, waiting);
  }

  // What each thread I'm in is waiting for: an answer, or me [ATT-16]. It may be listed more than once; it's the same thread.
  const threads = new Map(data.involved.map((node) => [node.key, node]));
  const answers = new Map<string, NonNullable<ReturnType<typeof threadState>>>();
  for (const [key, node] of threads) {
    const found = threadState(node, data.viewer, now, config);
    if (found) answers.set(key, found);
  }
  // Who answered, when the rule says that's on me [ATT-16, ATT-17].
  const answerOn = (key: string) => {
    const found = answers.get(key);
    return found && ISSUE_RULES.answered?.when(found.flags) ? found.person : undefined;
  };

  // My PRs, minus those handed over to someone else [PRS-08].
  const mine = data.mine.filter((pr) => pr.assignees.length === 0 || pr.assignees.some(isMe));

  // Others' PRs asking for my review [REV-01]. A PR of mine is mine, even if it asks me too.
  const ownKeys = new Set(mine.map((pr) => pr.key));
  const requests = data.reviews.filter((pr) => !ownKeys.has(pr.key));
  const isOwn = (pr: Change) => ownKeys.has(pr.key);

  const prs = [...mine, ...requests];
  const { stacks, parentOf } = buildStacks(prs);

  const states = new Map(prs.map((pr) => [pr, prState(pr, { config, now, isMe, isOther, parentOf })]));
  const state = (pr: Change) => states.get(pr)!;

  const items: Item[] = [];
  const listed = new Set<string>();

  // My PRs in a stack, decided by their bottom PR [ATT-04].
  const ownPart = (stack: Change[]): Part => {
    const bottom = stack[0];
    const s = state(bottom);
    const outOfSync = stack.slice(1).some((pr) => state(pr).outOfSync || state(pr).conflicts);
    const waiting = stack.map((pr) => mentions.get(pr.key)).find(Boolean);
    // A conversation comment after mine on any PR in the stack [ATT-16].
    const answer = stack.map((pr) => answerOn(pr.key)).find(Boolean);
    const base = bottom.base;
    const waitingSince = latest(s.pushedAt, s.repliedAt);
    const replied = s.repliedAt > EPOCH || bottom.decision === "changes_requested";
    const flags: PrState = {
      draft: bottom.draft,
      waiting,
      answer,
      ciFailing: s.ciFailing,
      ciPending: s.ciPending,
      manualJob: s.manualJob,
      changes: s.changes,
      approved: s.approved,
      conflicts: s.conflicts,
      mergeBlocked: s.mergeBlocked,
      unknown: s.unknown,
      blocked: s.conflicts || outOfSync,
      autoMerge: s.autoMerge,
      autoMergeAllowed: bottom.autoMergeAllowed,
      updateFirst: s.updateFirst,
      stacked: stack.length > 1,
      stale: s.stale,
      asked: s.asked,
      reviewRequired: s.reviewRequired,
      replied,
    };
    // Every PR of mine has a section; the tests check that a rule always holds.
    const section = bottom.inProgressOnly && !waiting && !answer ? "drafts" : (pick(PR_RULES, flags) ?? "wait_review");
    // What's being rebased isn't rebased again meanwhile.
    const allowed = (action: ActionId) => !bottom.cannot?.some((not) => not === ACTION_NEEDS[action]) && !(bottom.rebasing && (action === "update" || action === "rebase"));
    if ((section === "ready" || section === "needs_reviewer") && s.unknown && !bottom.unread && !bottom.checking && !bottom.rebasing) untold?.(bottom.key);
    const actions = bottom.inProgressOnly && section === "drafts" ? [] : (PR_RULES[section]?.actions?.(flags) ?? []).filter(allowed);
    const rulesBlocked = rulesBlock(flags);
    // Who it waits on, only from what's recorded: who I asked, and while it waits for the reviewer after my reply, who
    // asked for changes; while CI runs, only who I asked. Someone who reviewed and wasn't asked again owes nothing. A rule,
    // not a person, holds up a PR the rules block [WAI-02, PRS-13].
    const waits = !rulesBlocked && SECTIONS[section].tab === "waiting";
    const changers = replied && !flags.ciPending ? bottom.reviews.filter((review) => review.state === "changes_requested").map((review) => review.by) : [];
    // In Doing, approved or not, whoever I asked that hasn't reviewed yet: people and teams, not bots. An approved PR stays
    // mine to merge, but I see who meant to read it still hasn't, and it waits on them in Waiting too, for a nudge. A PR the
    // repo's rules block waits on nobody [PRS-15, PRS-13].
    const outstanding = SECTIONS[section].tab === "doing" && !rulesBlocked ? reviewers(bottom.requested.filter(isOther), waitingSince).filter((who) => !who.bot) : [];
    const waitingOn = waits ? reviewers([...changers, ...bottom.requested].filter(isOther), waitingSince) : outstanding;
    const oldest = waitingOn.map((w) => w.since).sort()[0] ?? waitingSince;
    const tooLong = daysSince(oldest, now) >= config.waitingTooLongDays;
    // Why it waits, where the chips don't already say: approved ones say so, so do the rules that block them, and so does CI
    // running when nobody's on it [WAI-01].
    const reason = waitingOn.length > 0 ? (replied ? "re-review" : "review") : rulesBlocked || s.approved || s.ciPending ? undefined : "review";

    const chips = chipsFor(PR_CHIPS, { pr: bottom, s, base, now, section, rulesBlocked });

    return {
      section,
      actions,
      chips,
      // In Waiting, and from Doing while it waits on whom I asked; too long once nudging them is fair [WAI-01, PRS-15, ATT-11].
      wait:
        SECTIONS[section].tab === "waiting" || outstanding.length > 0
          ? {
              reason,
              since: oldest,
              ...(!nudgeable({ ...flags, waiting: undefined, answer: undefined }) || rulesBlocked ? { blocked: true } : {}),
              ...(tooLong && nudgeable(flags) && !rulesBlocked ? { tooLong } : {}),
            }
          : undefined,
      person:
        waiting ??
        (section === "answered" ? answer : undefined) ??
        (section === "changes" && s.botThreadsOnly ? { login: "review bot", bot: true, since: s.pushedAt, role: "changes" as const } : undefined),
      waitingOn: waitingOn.length > 0 ? waitingOn : undefined,
      othersActivityAt: latest(...stack.map((pr) => state(pr).othersActivityAt), waiting?.since, answer?.since),
      mineAt: latest(waitingSince, ...stack.map((pr) => state(pr).commentedAt)),
      problem: problemOf(bottom),
    };
  };

  // My last review of a PR asking for it again; a push since then that doesn't ask doesn't list it at all [REV-02].
  const lastReview = (pr: Change): LastReview | undefined => {
    const review = pr.askedAgain && pr.reviews.find((r) => isMe(r.by));
    if (!review) return undefined;
    return { at: review.at ?? EPOCH, ...(review.commit ? { oid: review.commit } : {}) };
  };

  // Others' PRs in a stack that ask for my review: one Review for them all [REV-01, ATT-04], marked when it's asked again [REV-02].
  const reviewPart = (stack: Change[]): Part => {
    const waiting = stack.map((pr) => mentions.get(pr.key)).find(Boolean);
    const pushedAt = latest(...stack.map((pr) => state(pr).pushedAt));
    return {
      section: waiting ? "reply" : stack[0].assignedForReview ? "assigned_pr" : "review",
      actions: waiting ? [...replyActions(waiting), "review"] : ["review"],
      chips: [
        ...(stack.some((pr) => pr.askedAgain) ? [chip("review again")] : []),
        ...(stack.some((pr) => state(pr).ciFailing) ? [{ ...chip("CI failing", "bad"), indicator: "checks" as const }] : []),
      ],
      person: waiting ?? author(stack[0].author, pushedAt),
      othersActivityAt: latest(...stack.map((pr) => state(pr).othersActivityAt), ...stack.map((pr) => pr.askedAgain?.since), pushedAt, waiting?.since),
    };
  };

  // What a PR says for itself, with its unit's section where that's decided by it [ATT-08].
  const changeOf = (pr: Change, bottom: Change, section?: SectionId): CardChange => {
    const { othersActivityAt, pushedAt, repliedAt, commentedAt } = state(pr);
    const others = latest(othersActivityAt, mentions.get(pr.key)?.since, ...(isOwn(pr) ? [answerOn(pr.key)?.since] : [pr.askedAgain?.since, pushedAt]));
    const mine = pr === bottom ? { mineAt: latest(pushedAt, repliedAt, commentedAt) } : { mineAt: commentedAt, mineAbove: latest(pushedAt, repliedAt) };
    return { key: pr.key, section, othersActivityAt: others, ...(isOwn(pr) ? mine : {}) };
  };

  // One unit per stack (or single PR), whoever opened it. Where it has both, its section is the more urgent of my PRs' and
  // the review's, and it offers both, the winner's actions first [ATT-04].
  const units = stacks.map((stack) => {
    const own = stack.filter(isOwn);
    const asking = stack.filter((pr) => !isOwn(pr));
    const parts = [own.length ? ownPart(own) : undefined, asking.length ? reviewPart(asking) : undefined].filter((part) => !!part);
    const [lead, other] = parts.sort((a, b) => rank(a.section) - rank(b.section));
    // Any PR of mine can be closed, last and from its sheet; in a stack only its top, so nothing is left building on a closed
    // PR, and only where that's mine [PRS-16].
    const top = stack.at(-1)!;
    const closes = own.length > 0 && isOwn(top) && !top.cannot?.includes("close");
    const actions = [...new Set([...lead.actions, ...(other?.actions ?? []), ...(closes ? ["close" as const] : [])])];
    return {
      ...lead,
      stack,
      own,
      actions: closes ? actions : actions.filter((action) => action !== "close"),
      // Whom my PRs wait on stays, even where reviewing the rest of the stack leads, so they're in Waiting too [PRS-15].
      waitingOn: lead.waitingOn ?? other?.waitingOn,
      wait: lead.wait ?? other?.wait,
      problem: lead.problem ?? other?.problem,
      chips: [...lead.chips, ...(stack.length > 1 ? [chip(`stack of ${stack.length}`)] : [])],
      othersActivityAt: latest(lead.othersActivityAt, other?.othersActivityAt),
      mineAt: latest(lead.mineAt, other?.mineAt),
      changes: stack.map((pr) => changeOf(pr, own[0], pr === (lead.mineAt ? own : asking)[0] ? lead.section : undefined)),
    };
  });
  type Unit = (typeof units)[number];

  const subRow = (pr: Change, index: number, stack: Change[]): SubRow => {
    const s = state(pr);
    const parent = parentOf(pr);
    const facts = { pr, s, base: parent ? `${wordsOfKey(parent.key).sigil.pr}${parent.number}` : pr.base, now, own: isOwn(pr) };
    const chips = [...(stack.length > 1 ? [chip(`${index + 1}/${stack.length}`)] : []), ...chipsFor(SUB_CHIPS, facts)];
    return {
      key: pr.key,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      draft: pr.draft,
      state: pr.draft ? "DRAFT" : "OPEN",
      chips,
      attention: s.outOfSync || s.conflicts || s.ciFailing || s.manualJob,
    };
  };

  const target = (pr: Change, stack: Change[]): Target => ({
    kind: "pr",
    key: pr.key,
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    id: pr.id,
    headRefName: pr.head,
    baseRefName: pr.base,
    headRefOid: pr.headCommit,
    ...(pr.round ? { round: pr.round } : {}),
    defaultBranch: pr.defaultBranch,
    ...(pr.manualJob ? { pipelineUrl: pr.manualJob.url } : state(pr).missing ? { pipelineUrl: state(pr).missing!.url, pipelineMissing: true as const } : {}),
    mergeMethod: mergeMethodFor(pr, config),
    ...(pr.merging ? { merging: pr.merging } : {}),
    stack: stack.map((p) => {
      const reviewed = isOwn(p) ? undefined : lastReview(p);
      return { number: p.number, head: p.head, base: p.base, ...(isOwn(p) ? {} : { review: true as const }), ...(reviewed ? { reviewed } : {}) };
    }),
  });

  // One item per issue: my PRs grouped under the issue they work on [ATT-03]. Otherwise one per unit, led by its bottom PR.
  const issues = new Map<string, ItemRef & { work?: Work }>(Object.entries(data.issues));
  for (const pr of mine) for (const issue of pr.linkedIssues) issues.set(issue.key, issue);
  // An issue assigned to me knows its kind as Next up tells it; PRs know only their title [ATT-25].
  for (const issue of data.assigned) {
    const work = workOf(issue);
    if (issues.has(issue.key) && work) issues.set(issue.key, { ...issues.get(issue.key)!, work });
  }
  const groups = new Map<string, { lead?: ItemRef; units: Unit[] }>();
  for (const unit of units) {
    const prs = unit.stack.map((pr) => ({ linked: pr.linkedIssues.map((issue) => issue.key), closing: pr.closing }));
    // Only my work goes under an issue; a stack only asking for my review stays a pull request [REV-01].
    const issue = unit.own.length > 0 ? issueFor(prs, (key) => issues.has(key)) : undefined;
    const key = issue ?? unit.stack[0].key;
    groups.set(key, { lead: issue ? issues.get(issue) : undefined, units: [...(groups.get(key)?.units ?? []), unit] });
  }
  // A unit as a card, led by its bottom PR. Issues its PRs of mine name may lead it from elsewhere (group.ts): what they're
  // called, and the bottom PR as it's listed beneath them.
  const unitCard = ({ stack, own, ...unit }: Unit): Item => {
    const [bottom] = stack;
    // Branches first, then titles, then descriptions.
    const names = [...new Set([...[...own.map((pr) => pr.head), ...own.map((pr) => pr.title)].flatMap(issueNames), ...own.flatMap((pr) => pr.describes ?? [])])];
    const work = workOf({ title: bottom.title });
    return {
      ...led(bottom, "pr", unit.section, bottom.draft),
      ...(work ? { work } : {}),
      chips: unit.chips,
      ciFailing: stack.some((pr) => state(pr).ciFailing),
      person: unit.person,
      waitingOn: unit.waitingOn,
      wait: unit.wait,
      ...(unit.problem ? { problem: unit.problem } : {}),
      actions: unit.actions,
      children: stack.slice(1).map((pr, i) => subRow(pr, i + 1, stack)),
      // Actions on GitHub act on my PRs, from my bottom one; Review checks out the top of the stack [ATT-04].
      target: target(own[0] ?? bottom, stack),
      ...(unit.actions.includes("close") && stack.at(-1) !== (own[0] ?? bottom) ? { closes: target(stack.at(-1)!, stack) } : {}),
      othersActivityAt: unit.othersActivityAt,
      mineAt: unit.mineAt,
      ...(stack.length > 1 ? { changes: unit.changes } : {}),
      ...(names.length ? { named: { names, row: subRow(bottom, 0, stack) } } : {}),
    };
  };
  // What a card of its work shows: an issue there isn't in Next up [ATT-03, NXT-06].
  const worked = new Set<string>();
  for (const [key, { lead, units: grouped }] of groups) {
    for (const unit of grouped) for (const pr of unit.stack) listed.add(pr.key);
    listed.add(key);
    worked.add(key);
    // From the issue itself only what's on me counts: a mention, or an answer to my question. Its PRs say how the work goes [ATT-16].
    const waiting = lead ? (mentions.get(key) ?? answerOn(key)) : undefined;
    const own = waiting && { section: mentions.has(key) ? ("reply" as const) : ("answered" as const), person: waiting, actions: replyActions(waiting), othersActivityAt: waiting.since };
    items.push(
      lead
        ? underIssue(
            lead,
            grouped.map((unit) => ({ card: unitCard(unit), rows: unit.stack.map((pr, i) => subRow(pr, i, unit.stack)) })),
            own,
          )
        : unitCard(grouped[0]),
    );
  }

  // Remaining mentions, including other people's drafts [MEN-03].
  for (const node of data.mentions) {
    const key = node.key;
    const waiting = mentions.get(key);
    if (!waiting || listed.has(key)) continue;
    listed.add(key);
    items.push({ ...plain(node, node.kind, "reply"), person: waiting, actions: replyActions(waiting), othersActivityAt: waiting.since });
  }

  // Issues and others' PRs I'm in: answered, or waiting on others, too long after waitingTooLongDays [WAI-01, ATT-11, ATT-16].
  // My own PRs are listed above, or handed over and left out [PRS-08].
  for (const [key, issue] of threads) {
    const found = answers.get(key);
    if (listed.has(key) || !found || (issue.kind === "pr" && found.flags.authored)) continue;
    const { flags, person, mine, tagged } = found;
    const section = pick(ISSUE_RULES, flags);
    if (!section) continue;
    listed.add(key);
    const since = person?.since ?? mine;
    const tooLong = daysSince(since, now) >= config.waitingTooLongDays;
    items.push({
      ...plain(issue, issue.kind, section),
      person,
      waitingOn: section !== "answered" && tagged.length > 0 ? tagged : undefined,
      wait: section === "answered" ? undefined : { reason: flags.question ? "question" : "tagged", since, ...(tooLong ? { tooLong } : {}) },
      actions: section === "answered" ? replyActions(person) : [],
      // A new answer brings back a dismissed one, and so do my new words [ATT-08].
      othersActivityAt: person ? latest(...(person.comments ?? []).map((c) => c.createdAt)) : EPOCH,
      mineAt: mine,
    });
  }

  items.sort(compareItems);
  // An issue assigned to me stays in Next up while it's only talked about: a reply, an answer or a question waiting [NXT-06].
  const assigned = rankIssues(
    data.assigned.filter((issue) => !worked.has(issue.key)),
    config,
  );
  const unclaimed = rankIssues(data.unclaimed, config);
  // Issues a change elsewhere may name that no list has (group.ts).
  const called = [...Object.values(data.issues), ...[...data.mentions, ...data.involved].filter(({ kind }) => kind === "issue")].filter(({ key }) => issueName(key) && !listed.has(key));
  const named = new Map(called.map(({ key, repo, number, title, url }) => [key, { key, repo, number, title, url }]));
  const effortRanks = Object.fromEntries([...assigned, ...unclaimed].flatMap(({ key, effortRank }) => (Number.isFinite(effortRank) ? [[key, effortRank]] : [])));
  const shown = (issues: ReturnType<typeof rankIssues>): NextUpIssue[] => issues.map(({ effortRank: _, ...issue }) => issue);
  return {
    login: data.viewer.login,
    items,
    reviewers: recentReviewers(mine, isOther),
    // Assigned issues not already in progress come before unclaimed ones [NXT-06].
    assigned: shown(assigned),
    unclaimed: shown(unclaimed),
    ...(Object.keys(effortRanks).length ? { effortRanks } : {}),
    projects: issueProjects([...data.assigned, ...data.unclaimed], data.boardStatuses),
    ...(named.size ? { issues: [...named.values()] } : {}),
    ...(mine.some((pr) => state(pr).checksRunning) ? { checksRunning: true } : {}),
  };
}

const led = ({ key, repo, number, title, url }: ItemRef, kind: Item["kind"], section: SectionId, draft = false) => ({ key, section, kind, draft, repo, number, title, url });

// Cards as one, led by the issue they're for: the most urgent section wins, with its actions and chips, and all their changes
// are listed beneath [ATT-03]. `own` is what the issue itself has on me, which it leads with. `rows` are each card's changes.
export function underIssue(
  lead: ItemRef & { work?: Work },
  cards: { card: Item; rows: SubRow[] }[],
  own?: Pick<Item, "section" | "person" | "actions" | "othersActivityAt"> & Partial<Pick<Item, "chips">>,
): Item {
  const section = [...cards.map(({ card }) => card.section), ...(own ? [own.section] : [])].sort((a, b) => rank(a) - rank(b))[0];
  const { card: work } = cards.find(({ card }) => card.section === section) ?? cards[0];
  const names = [...new Set(cards.flatMap(({ card }) => card.named?.names ?? []))];
  const changes = [...cards.flatMap(({ card }) => changesOn(card)), ...(own ? [{ key: lead.key, section: own.section, othersActivityAt: own.othersActivityAt }] : [])];
  // The issue's kind from its type or labels, else what the PR its actions apply to says of itself, else the issue's title [ATT-25].
  const kind = lead.work && !lead.work.byTitle ? lead.work : (work.work ?? lead.work);
  return {
    ...led(lead, "issue", section),
    ...(kind ? { work: kind } : {}),
    chips: [...(work.kind === "pr" ? [chip(`${wordsOfKey(work.key).pr} ${wordsOfKey(work.key).sigil.pr}${work.number}`)] : []), ...work.chips, ...(own?.chips ?? [])],
    person: own?.person ?? work.person,
    waitingOn: work.waitingOn,
    ciFailing: cards.some(({ card }) => card.ciFailing),
    ...(cards.length > 1 ? { prCards: cards.flatMap(({ card, rows }) => card.prCards ?? [underIssue(lead, [{ card, rows }], own)]) } : {}),
    // A reply on the issue is mine first, but its PRs still wait on whom I asked, in Waiting too; not too long while I owe
    // that reply [PRS-15, ATT-11].
    wait: own && work.wait ? { reason: work.wait.reason, since: work.wait.since } : work.wait,
    ...(work.problem ? { problem: work.problem } : {}),
    // What the issue asks of me leads, but its PR can still be closed [PRS-16].
    actions: own ? [...own.actions, ...(work.actions.includes("close") ? ["close" as const] : [])] : work.actions,
    children: cards.flatMap(({ rows }) => rows),
    target: work.target,
    ...(work.closes ? { closes: work.closes } : {}),
    othersActivityAt: latest(...cards.map(({ card }) => card.othersActivityAt), own?.othersActivityAt),
    mineAt: latest(...cards.map(({ card }) => card.mineAt)),
    ...(names.length ? { named: { names } } : {}),
    ...(changes.length > 1 ? { changes } : {}),
  };
}

// Whoever merged or closed it, when it wasn't me and I know who I am [HIS-05, HIS-07].
const notMe = (who: Person | null, viewer: Person | undefined) => (who && viewer && !samePerson(who, viewer) ? shownName(who) : undefined);

// My merged PRs under the closed issues they worked on, closed issues, and reviews [HIS-01, HIS-02, ATT-03].
export function classifyHistory(data: HistoryData): Item[] {
  const items: Item[] = [];
  const closed = new Map<string, Item>();
  // What kind of work it was, on the card and its copied line [HIS-04].
  const kinded = (item: Item, { type, labels, title }: { type?: string; labels: string[]; title: string }): Item => {
    const work = workOf({ type, labels, title });
    return work ? { ...item, work, chips: [workChip(work), ...item.chips] } : item;
  };
  // Who merged a PR, when it wasn't me, alone or under its issue [HIS-05].
  const mergedBy = (pr: { mergedBy: Person | null }) => {
    const by = notMe(pr.mergedBy, data.viewer);
    return by ? { mergedBy: by } : {};
  };
  for (const issue of data.closed) {
    const closer = notMe(issue.closedBy, data.viewer);
    const item = kinded(
      { ...plain(issue, "issue", "done"), closedAt: issue.closedAt, chips: [], ...(closer ? { closedBy: closer } : {}), ...(issue.notPlanned ? { notPlanned: true as const } : {}) },
      issue,
    );
    // Not planned issues get no PRs under them: the PRs were still done, so they're listed on their own [HIS-03].
    if (!issue.notPlanned) closed.set(issue.key, item);
    items.push(item);
  }
  for (const pr of data.merged) {
    // Each merged PR on its own: its branches are gone, so it can't be put back in its stack [ATT-03].
    const issue = closed.get(issueFor([pr], (key) => closed.has(key)) ?? "");
    const head = pr.head ? { headRefName: pr.head } : {};
    if (issue)
      issue.children.push({
        key: pr.key,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        draft: false,
        state: "MERGED",
        chips: [],
        attention: false,
        ...mergedBy(pr),
        ...head,
        mergedAt: pr.mergedAt,
      });
    else {
      const item = plain(pr, "pr", "done");
      items.push(kinded({ ...item, target: { ...item.target, ...head }, closedAt: pr.mergedAt, ...mergedBy(pr) }, pr));
    }
  }
  for (const pr of data.reviewed) {
    items.push(kinded({ ...plain(pr, "pr", "reviewed"), closedAt: pr.mergedAt, person: author(pr.author, pr.mergedAt), ...mergedBy(pr) }, pr));
  }
  return items.sort(compareItems);
}

// Open issues my merged PRs worked on, picked as History picks a closed one, where no PR for it is still open, mine or
// anyone's linked to it: Wrap up offers to close each [ATT-24, ATT-03]. My open PRs grouped under one are in the live
// feed, so the view leaves those out.
export function classifyCloseAsks(data: HistoryData): CloseAsk[] {
  const referenced = new Map(Object.entries(data.referenced));
  // Closed issues count as issues too, so a PR that closed one isn't put under another it also closes.
  const closed = new Set(data.closed.map((issue) => issue.key));
  const asks = new Map<string, CloseAsk>();
  for (const pr of data.merged) {
    const key = issueFor([pr], (ref) => closed.has(ref) || referenced.has(ref));
    const issue = key ? referenced.get(key) : undefined;
    if (!key || !issue || !issue.open || issue.openChange) continue;
    const ask = asks.get(key) ?? { key, repo: issue.repo, number: issue.number, title: issue.title, url: issue.url, prs: [], mergedAt: pr.mergedAt };
    // Its branch, so a session on it still finds its row once the issue is closed; who merged it, as History says [ATT-22, HIS-05].
    const by = notMe(pr.mergedBy, data.viewer);
    ask.prs.push({
      key: pr.key,
      number: pr.number,
      title: pr.title,
      url: pr.url,
      draft: false,
      state: "MERGED",
      chips: [],
      attention: false,
      mergedAt: pr.mergedAt,
      ...(pr.head ? { headRefName: pr.head } : {}),
      ...(by ? { mergedBy: by } : {}),
    });
    if (pr.mergedAt > ask.mergedAt) ask.mergedAt = pr.mergedAt;
    asks.set(key, ask);
  }
  return [...asks.values()].map((ask) => ({ ...ask, prs: ask.prs.sort((a, b) => a.mergedAt!.localeCompare(b.mergedAt!)) }));
}

// Whether my last words on a thread are the last from a person, and if not, the recent comments since that I haven't 👍'd.
// On a thread I opened, its opening is my first words: when every comment was fetched, it's in my words since someone else
// last spoke, and its tags and questions count as a comment's do. Bots don't count [MEN-05, WAI-01]. Only the last comments
// are fetched: on someone else's thread, once mine is out of them the conversation has moved on.
export function threadState(
  thread: Conversation,
  viewer: Person,
  now: Date,
  config: Pick<AttentionConfig, "mentionDays" | "followThreads" | "onlyQuestionsWait">,
): { flags: IssueState; person?: ShownPerson; mine: string; tagged: WaitingOn[] } | null {
  const isMe = (who: Person | null | undefined) => samePerson(who, viewer);
  const authored = isMe(thread.opening.author);
  const opening = authored && thread.complete ? [thread.opening] : [];
  const people = [...opening, ...thread.comments.filter((c) => c.author && c.author.kind !== "bot")];
  const index = people.findLastIndex((c) => isMe(c.author));
  if (index < 0 && !authored) return null;
  const mine = index < 0 ? thread.opening.createdAt : people[index].createdAt;
  const after = people.slice(index + 1);
  const recent = (at: string) => daysSince(at, now) < config.mentionDays;
  const unread = after.filter((c) => recent(c.createdAt) && !c.reacted);
  // My words since someone else last spoke; bots don't end the run.
  let first = index;
  while (first > 0 && isMe(people[first - 1].author)) first -= 1;
  const run = index >= 0 ? people.slice(first, index + 1) : [];
  const tagged = index >= 0 && after.length === 0 ? taggedSince(run, viewer) : [];
  const flags: IssueState = {
    authored,
    follow: config.followThreads,
    mineLast: index >= 0 && after.length === 0,
    question: run.some((comment) => comment.asks),
    tags: tagged.length > 0,
    onlyQuestions: config.onlyQuestionsWait,
    answered: unread.length > 0,
    fresh: recent(mine),
  };
  const last = unread.at(-1);
  if (!last?.author) return { flags, mine, tagged };
  return {
    flags,
    mine,
    tagged,
    person: {
      key: thread.key,
      ...asCalled(last.author),
      avatarUrl: last.author.avatarUrl,
      bot: false,
      since: last.createdAt,
      snippet: snippetAround(plainText(last.body ?? ""), 0),
      url: last.url ?? thread.url,
      comments: unread.filter((c) => c.id).map((c) => ({ id: c.id!, author: shownName(c.author!), body: excerpt(c.body, 4000) ?? "", createdAt: c.createdAt, url: c.url })),
    },
  };
}

// Someone's account: a login, and its host where it isn't github.com.
const account = (who: Person): Pick<WaitingOn, "login" | "name" | "host"> => ({ ...asCalled(who), ...(who.host === GITHUB_HOST ? {} : { host: who.host }) });

// Who my words since someone else last spoke tag, each from the first that tags them; only the fetched comments
// count [WAI-02].
function taggedSince(run: Message[], viewer: Person): WaitingOn[] {
  const tagged: { who: Person; since: string }[] = [];
  for (const { tags = [], createdAt } of run) {
    for (const who of tags) if (!samePerson(who, viewer) && !tagged.some((other) => samePerson(other.who, who))) tagged.push({ who, since: createdAt });
  }
  return tagged.map(({ who, since }) => ({ ...account(who), team: who.kind === "team", avatarUrl: who.avatarUrl, since }));
}

// Reviewers once each, in order: people and teams by their own picture.
function reviewers(people: Change["requested"], since: string): WaitingOn[] {
  const list: (Person & { requestedAt?: string })[] = [];
  for (const who of people) if (who && !list.some((other) => samePerson(other, who))) list.push(who);
  return list.map((who) => ({ ...account(who), avatarUrl: who.avatarUrl, team: who.kind === "team", ...(who.kind === "bot" ? { bot: true } : {}), since: latest(since, who.requestedAt) }));
}

// Who reviewed or was asked on my PRs, per repo, latest review first, for the reviewer picker [PRS-12]. Bots aren't offered.
function recentReviewers(mine: Change[], isOther: (who: Person | null | undefined) => boolean): Record<string, Reviewer[]> {
  const byRepo: Record<string, (Reviewer & { at: string })[]> = {};
  for (const pr of mine) {
    const list = (byRepo[pr.repo] ??= []);
    const add = (who: Person | null, at: string) => {
      if (!who || !isOther(who) || who.kind === "bot") return;
      const seen = list.find((reviewer) => reviewer.login === who.login);
      if (seen) seen.at = seen.at > at ? seen.at : at;
      else list.push({ ...asCalled(who), avatarUrl: who.avatarUrl, team: who.kind === "team", at });
    };
    for (const review of pr.reviews) add(review.by, review.at ?? EPOCH);
    for (const who of pr.requested) add(who, EPOCH);
  }
  return Object.fromEntries(
    Object.entries(byRepo)
      .filter(([, list]) => list.length > 0)
      .map(([repo, list]) => [repo, list.sort((a, b) => b.at.localeCompare(a.at)).map(({ at: _, ...reviewer }) => reviewer)]),
  );
}

// An item with nothing to act on: waiting, history.
function plain({ key, repo, number, title, url }: ItemRef, kind: "pr" | "issue", section: SectionId): Item {
  return baseItem({ key, section, kind, repo, number, title, url });
}

export function mergeMethodFor(pr: Change, config: AttentionConfig): MergeMethod | undefined {
  // The configured method, else the first the repository allows of squash, merge, rebase [PRS-04].
  if (pr.mergeMethods.length === 0) return undefined;
  return config.mergeMethods[pr.repo] ?? (["squash", "merge", "rebase"] as const).find((method) => pr.mergeMethods.includes(method));
}

// ---- Next up: issues by priority, effort, then age [NXT-02] ----

// Nothing ranked goes last.
export function compareIssues(a: Pick<NextUpIssue, "priorityRank" | "createdAt"> & { effortRank?: number }, b: typeof a): number {
  const by = (x = Infinity, y = Infinity) => (x === y ? 0 : x - y);
  return by(a.priorityRank, b.priorityRank) || by(a.effortRank, b.effortRank) || a.createdAt.localeCompare(b.createdAt);
}

function rankIssues(nodes: Issue[], config: AttentionConfig): (NextUpIssue & { effortRank: number })[] {
  const [priority, effort, scope] = FIELD_ROLES.map((role) => nextUpField(config, role));
  const fieldOf = (node: Issue, field: string | undefined) => node.fields.find((value) => sameName(value.name, field));
  const valueOf = (node: Issue, field: string | undefined) => fieldOf(node, field)?.value;
  // Position in the configured order (matched by name), else among the field's own options; missing goes last.
  const position = (node: Issue, ranked: { field: string; order?: string[] } | undefined) => {
    const found = fieldOf(node, ranked?.field);
    const value = found?.value;
    if (!value || !ranked) return Infinity;
    const order = ranked.order ?? found.options;
    if (!order) return found.rank ?? Infinity;
    // Named in full first, so "10" isn't taken for "1".
    const full = order.findIndex((name) => sameName(value, name));
    const index = full < 0 ? order.findIndex((name) => value.toLowerCase().includes(name.toLowerCase())) : full;
    return index < 0 ? Infinity : index;
  };
  return nodes
    .map((node) => {
      const rank = position(node, priority);
      const priorityField = fieldOf(node, priority?.field);
      // The color its owner gave its priority, where they colored any; otherwise the card ranks it by color itself [NXT-10].
      const priorityColor = priorityField?.value ? priorityField.colors?.[priorityField.value] : undefined;
      const { boards } = node;
      const work = workOf({ type: node.type, labels: node.labels, title: node.title });
      return {
        // Kept out of the issue, for sorting only.
        effortRank: position(node, effort),
        key: node.key,
        repo: node.repo,
        number: node.number,
        title: node.title,
        url: node.url,
        createdAt: node.createdAt,
        ...(work ? { work } : {}),
        priority: priorityField?.value,
        effort: valueOf(node, effort?.field),
        scope: valueOf(node, scope?.field),
        defaultBranch: node.defaultBranch,
        sources: node.sources,
        priorityRank: Number.isFinite(rank) ? rank : undefined,
        ...(priorityColor ? { priorityColor } : {}),
        ...(boards ? { projects: boards } : {}),
        openPrs: node.openChanges.map(({ number, url, author }) => ({ number, url, author: author ? shownName(author) : null })),
      };
    })
    .sort(compareIssues);
}

// Every open project Next up's issues are on, once, with its Status options in the board's order, for the filter [NXT-03].
function issueProjects(nodes: Issue[], statuses: LiveData["boardStatuses"]): ProjectInfo[] {
  const byId = new Map<string, ProjectInfo>();
  for (const board of nodes.flatMap((node) => node.boards ?? [])) {
    if (!byId.has(board.id)) byId.set(board.id, { id: board.id, title: board.title, statuses: statuses[board.id] ?? [] });
  }
  return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
}

// ---- Mentions still waiting on me [MEN-01..06] ----

function snippetAround(body: string, index: number): string {
  const flat = body.replace(/\s+/g, " ");
  const at = body.slice(0, index).replace(/\s+/g, " ").length;
  const start = Math.max(0, at - 40);
  const end = Math.min(flat.length, at + 80);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

export function waitingMention(node: Conversation, viewer: Person): ShownPerson | null {
  const isMe = (who: Person | null) => samePerson(who, viewer);
  const everything = [node.opening, ...node.comments, ...node.threads.flatMap((thread) => thread.messages)];
  // Replying clears it, and so does any review I submit afterwards [MEN-02].
  const myLastAt = latest(...everything.filter((c) => isMe(c.author)).map((c) => c.createdAt), ...node.reviews.filter((r) => isMe(r.by)).map((r) => r.at));
  // A bot counts only when it opened a thread I need to resolve [MEN-05].
  const botOpeners = new Set(node.threads.filter((thread) => !thread.resolved).map((thread) => thread.messages[0]));

  const waiting = everything
    .filter(
      (c) =>
        c.author &&
        !isMe(c.author) &&
        (c.author.kind !== "bot" || botOpeners.has(c)) &&
        c.mention &&
        !c.reacted && // so does reacting [MEN-02]
        c.createdAt > myLastAt,
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const last = waiting.at(-1);
  if (!last?.author || !last.mention) return null;
  return {
    key: node.key,
    ...asCalled(last.author),
    avatarUrl: last.author.avatarUrl,
    bot: waiting.every((c) => c.author?.kind === "bot"),
    since: waiting[0].createdAt,
    // Cut around the mention, so it's plain text; the 👍 picker renders whole comments as Markdown.
    snippet: snippetAround(last.mention.text, last.mention.at),
    url: last.url ?? node.url,
    comments: waiting.filter((c) => c.id).map((c) => ({ id: c.id!, author: shownName(c.author!), body: excerpt(c.body, 4000) ?? "", createdAt: c.createdAt, url: c.url })),
  };
}
