import { withLand } from "../shared/session-templates";
import { type ActionId, baseItem, type Chip, type Item, type LastReview, type Person, type ReReviewer, SECTIONS, type SectionId, type Target, type WaitingOn } from "../shared/attention";
import type { AttentionConfig } from "../shared/config";
import { ago, daysSince } from "../shared/format";
import { same } from "./bitbucket";
import { type BbComment, type BbParticipant, type BbPr, type BbStatus, type BbUser, type BitbucketData, type BitbucketHistory, bbPrKey } from "./bitbucket-types";
import { sameName } from "../shared/names";
import { chip, EPOCH, latest, order } from "./classify";
import { excerpt } from "./markdown";
import { nudgeable, pick, PR_RULES, type PrState } from "./rules";
import { workChip, workOf } from "../shared/work";

// Turns one refresh of Bitbucket Cloud into items for the same lists as GitHub's, with the same rules (`PR_RULES`) [SRC-03].
// Pure, so every rule is testable.

// Bitbucket is read-only here, so the actions that change a pull request on the forge never appear; sessions, which only
// work in a checkout, and links do [SAFE-02]. A "ready to merge" PR therefore has none, and its card opens Bitbucket. The one
// write is Ask again, a comment I confirm first, since Bitbucket has no way to ask a reviewer again [PRS-16].
export const BITBUCKET_ACTIONS: readonly ActionId[] = ["reply", "address", "fix", "review", "rebase", "refresh", "start", "land", "ask_again"];

export interface BitbucketInput {
  data: BitbucketData;
  config: Pick<AttentionConfig, "staleDraftDays" | "waitingTooLongDays" | "sessions" | "bitbucket">;
  now: Date;
}

const avatar = (user: BbUser) => user.links?.avatar?.href;
const name = (user: BbUser) => user.display_name ?? "someone";
const byTime = (a: { created_on: string }, b: { created_on: string }) => a.created_on.localeCompare(b.created_on);

// Each comment's thread root, so replies of any depth belong to the thread they continue.
export function threadsOf(comments: BbComment[]): BbComment[][] {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootOf = (comment: BbComment): number => {
    let at = comment;
    for (let hops = 0; at.parent && byId.has(at.parent.id) && hops < 50; hops++) at = byId.get(at.parent.id)!;
    return at.id;
  };
  const threads = new Map<number, BbComment[]>();
  for (const comment of [...comments].sort(byTime)) threads.set(rootOf(comment), [...(threads.get(rootOf(comment)) ?? []), comment]);
  return [...threads.values()];
}

// Whether a comment tags a person, me by default: Bitbucket writes a mention as @{account id} in the raw text.
const mentions = (comment: BbComment, user: BbUser): boolean => {
  const ids = [user.account_id, user.uuid?.replace(/[{}]/g, "")].filter((id): id is string => !!id);
  return ids.some((id) => comment.content.raw.includes(id));
};

// Ask again's comment: each reviewer tagged, then my words [PRS-16].
export function askAgainComment(accountIds: string[], message: string): string {
  return [accountIds.map((id) => `@{${id}}`).join(" "), message.trim()].filter(Boolean).join(" ");
}

// The quote on a card: the comment as plain words, my tag as "@you".
function quote(comment: BbComment, me: BbUser): string {
  const ids = [me.account_id, me.uuid?.replace(/[{}]/g, "")].filter((id): id is string => !!id);
  const words = comment.content.raw.replace(/@\{([^}]*)\}/g, (_tag, id: string) => (ids.some((mine) => id.includes(mine)) ? "@you" : "@someone"));
  return excerpt(words, 200) ?? "";
}

function person(user: BbUser, since: string, extra: Partial<Person> = {}): Person {
  return { login: name(user), avatarUrl: avatar(user), bot: false, since, ...extra };
}

export function classifyBitbucket({ data, config, now }: BitbucketInput): Item[] {
  const { me } = data;
  const isMe = (user: BbUser | null | undefined) => same(user, me);
  const items: Item[] = [];

  const facts = (pr: BbPr) => {
    const key = bbPrKey(pr);
    const comments = data.comments[key] ?? [];
    const threads = threadsOf(comments);
    // Only inline threads are review feedback; a conversation comment is a remark, which counts when it tags me.
    const open = threads.filter((thread) => thread[0].inline && !thread[0].resolution);
    const onMe = open.filter((thread) => !isMe(thread.at(-1)!.user));
    const reviewers = pr.participants.filter((p) => p.role === "REVIEWER" && !isMe(p.user));
    const changers = reviewers.filter((p) => p.state === "changes_requested");
    const myLastAt = latest(...comments.filter((c) => isMe(c.user)).map((c) => c.created_on));
    const tagged = comments.filter((c) => !isMe(c.user) && c.created_on > myLastAt && mentions(c, me));
    const commitAt = data.commits[key] ?? pr.created_on;
    const changesAt = latest(...changers.map((p) => p.participated_on));
    const repliedAt = latest(...open.filter((thread) => isMe(thread.at(-1)!.user)).map((thread) => thread.at(-1)!.created_on));
    return {
      key,
      comments,
      onMe,
      reviewers,
      changers,
      myLastAt,
      tagged,
      commitAt,
      changesAt,
      repliedAt,
      othersAt: latest(
        ...comments.filter((c) => !isMe(c.user)).map((c) => c.created_on),
        ...pr.participants.filter((p) => !isMe(p.user)).map((p) => p.participated_on),
      ),
    };
  };

  const waitingMention = (f: ReturnType<typeof facts>): Person | undefined => {
    const last = f.tagged.at(-1);
    return last ? person(last.user, f.tagged[0].created_on, { snippet: quote(last, me), url: last.links?.html?.href }) : undefined;
  };

  const target = (pr: BbPr, review?: true, reviewed?: LastReview): Target => ({
    forge: "bitbucket",
    kind: "pr",
    repo: pr.destination.repository.full_name,
    number: pr.id,
    title: pr.title,
    url: pr.links.html.href,
    id: String(pr.id),
    headRefName: pr.source.branch.name,
    baseRefName: pr.destination.branch.name,
    ...(pr.source.commit?.hash ? { headRefOid: pr.source.commit.hash } : {}),
    stack: [{ number: pr.id, head: pr.source.branch.name, base: pr.destination.branch.name, ...(review ? { review } : {}), ...(reviewed ? { reviewed } : {}) }],
  });

  const item = (pr: BbPr, section: SectionId, more: Partial<Item>, review?: true, reviewed?: LastReview): Item => ({
    ...baseItem({ key: bbPrKey(pr), section, kind: "pr", repo: pr.destination.repository.full_name, number: pr.id, title: pr.title, url: pr.links.html.href }),
    draft: !!pr.draft,
    target: target(pr, review, reviewed),
    ...more,
  });

  // My PRs [PRS-01..05, PRS-12, PRS-15].
  for (const pr of data.mine) {
    const f = facts(pr);
    // A merge check failing alone leaves the PR ready: the merge session deals with it [SES-14].
    const mergeChecks = Object.entries(config.bitbucket.mergeChecks).find(([repo]) => sameName(repo, pr.destination.repository.full_name))?.[1] ?? [];
    const isMergeCheck = (status: BbStatus) => mergeChecks.some((name) => sameName(name, status.name ?? ""));
    const failed = (status: BbStatus) => status.state === "FAILED" || status.state === "STOPPED";
    const statuses = data.statuses[f.key] ?? [];
    const ciFailing = statuses.some((status) => failed(status) && !isMergeCheck(status));
    const ciPending = !ciFailing && statuses.some((status) => status.state === "INPROGRESS");
    const mergeFailing = statuses.filter((status) => failed(status) && isMergeCheck(status)).map((status) => status.name ?? "check");
    const approved = f.reviewers.some((p) => p.state === "approved") && f.changers.length === 0;
    const waiting = waitingMention(f);
    // Bitbucket has no re-request. A reviewer who decided before my latest push, or before my replies to their changes, is
    // offered to Ask again; one I've tagged since their decision is asked again, and owes a look [PRS-16, WAI-02].
    const askedAt = (p: BbParticipant) => latest(...f.comments.filter((c) => isMe(c.user) && mentions(c, p.user)).map((c) => c.created_on));
    const decided = f.reviewers.filter((p) => p.state && p.participated_on);
    const askedAgain = decided.filter((p) => askedAt(p) > p.participated_on!);
    const askable: ReReviewer[] = decided
      .filter((p) => !askedAgain.includes(p) && !!p.user.account_id)
      .filter((p) => f.commitAt > p.participated_on! || (p.state === "changes_requested" && f.repliedAt > p.participated_on!))
      .map((p) => ({ login: name(p.user), accountId: p.user.account_id!, avatarUrl: avatar(p.user), decision: p.state!, at: p.participated_on! }));
    // Requested changes stay mine until I push after them [PRS-02].
    const changes = f.onMe.length > 0 || (f.changers.length > 0 && !(f.commitAt > f.changesAt));
    const replied = f.changers.length > 0 || f.repliedAt > EPOCH || askedAgain.length > 0;
    const waitingSince = latest(f.commitAt, f.repliedAt);
    const flags: PrState = {
      draft: !!pr.draft,
      waiting,
      ciFailing,
      ciPending,
      changes,
      approved,
      conflicts: false,
      mergeBlocked: false,
      blocked: false,
      autoMerge: false,
      autoMergeAllowed: false,
      behindBy: 0,
      stacked: false,
      stale: daysSince(pr.updated_on, now) >= config.staleDraftDays,
      asked: f.reviewers.length > 0,
      replied,
    };
    const section = pick(PR_RULES, flags) ?? "wait_review";
    const ruled = withLand(PR_RULES[section]?.actions?.(flags) ?? [], config, "bitbucket").filter((action) => BITBUCKET_ACTIONS.includes(action));
    const actions: ActionId[] = askable.length > 0 && !pr.draft ? [...ruled, "ask_again"] : ruled;
    const owed = f.reviewers.filter((p) => p.state === null || askedAgain.includes(p));
    const changers = replied && !ciPending ? f.changers.filter((p) => !askedAgain.includes(p)) : [];
    const waits = SECTIONS[section].tab === "waiting";
    const asWaiting = (list: typeof f.reviewers): WaitingOn[] => list.map((p) => ({ login: name(p.user), avatarUrl: avatar(p.user), team: false, since: waitingSince }));
    // In Doing, whoever I asked that hasn't decided yet; in Waiting, them and whoever asked for changes [WAI-02, PRS-15].
    const waitingOn = waits ? asWaiting([...changers, ...owed]) : asWaiting(owed);
    const reason = waitingOn.length > 0 ? (replied ? "re-review" : "review") : approved || ciPending ? undefined : "review";
    const tooLong = daysSince(waitingSince, now) >= config.waitingTooLongDays;
    const chips: Chip[] = [
      ...(pr.draft && flags.stale ? [chip(`untouched ${ago(pr.updated_on, now)}`, "warn")] : []),
      ...(approved && !pr.draft ? [chip("approved", "good")] : []),
      ...(f.changers.length > 0 ? [chip("changes requested", "warn")] : []),
      ...(f.onMe.length > 0 ? [chip(`${f.onMe.length} unresolved`, "warn")] : []),
      ...(ciFailing ? [chip("CI failing", "bad")] : []),
      ...(ciPending ? [chip("CI running", "warn")] : []),
      ...(!ciFailing && mergeFailing.length > 0 ? [chip(`${mergeFailing.join(", ")} left for merge`, "warn")] : []),
    ];
    const changer = f.changers[0];
    items.push(
      item(pr, section, {
        chips,
        actions,
        ...(actions.includes("ask_again") ? { askAgain: askable } : {}),
        person: waiting ?? (section === "changes" && changer ? person(changer.user, f.changesAt, { role: "changes" }) : undefined),
        waitingOn: waitingOn.length > 0 ? waitingOn : undefined,
        wait: waits || waitingOn.length > 0 ? { reason, since: waitingSince, ...(tooLong && nudgeable(flags) ? { tooLong } : {}) } : undefined,
        othersActivityAt: latest(f.othersAt, waiting?.since),
        mineAt: latest(waitingSince, f.myLastAt),
      }),
    );
  }

  // Others' PRs asking for my review [REV-01]. Once I've decided it's out of my list, unless I'm tagged or asked again.
  for (const pr of data.reviewing) {
    const f = facts(pr);
    const mine = pr.participants.find((p) => isMe(p.user));
    const waiting = waitingMention(f);
    // Bitbucket has no re-request, so review is asked for again when the author pushed after I last looked and: tagged me
    // since, as Ask again does [PRS-16]; or I had asked for changes; or Bitbucket reset my decision, or I only commented
    // [REV-02]. A push after an approval alone doesn't, or every rebase would bring it back; a tag without a push is a Reply.
    const lookedAt = mine?.state ? (mine.participated_on ?? EPOCH) : latest(mine?.participated_on, f.myLastAt);
    const tagged = f.tagged.some((c) => same(c.user, pr.author) && c.created_on > lookedAt);
    const looked = !!mine?.state || lookedAt > EPOCH;
    const again = looked && f.commitAt > lookedAt && (tagged || mine?.state !== "approved");
    if (mine?.state && !waiting && !again) continue;
    const section: SectionId = waiting && !again ? "reply" : "review";
    items.push(
      item(
        pr,
        section,
        {
          chips: [],
          actions: waiting ? (again ? ["review", "reply"] : ["reply", "review"]) : ["review"],
          person: waiting ?? person(pr.author, pr.created_on, { role: "author" }),
          othersActivityAt: latest(f.othersAt, pr.created_on),
          mineAt: f.myLastAt === EPOCH ? undefined : f.myLastAt,
        },
        true,
        again ? { at: lookedAt } : undefined,
      ),
    );
  }

  return items.sort(order);
}

// History's Bitbucket PRs, as classifyHistory makes GitHub's: mine merged under Finished, others' I reviewed under Reviewed,
// each saying who merged it when it wasn't me, and its kind from its title, as Bitbucket has no labels [BB-02, HIS-01,
// HIS-02, HIS-04, HIS-05]. A PR's branch stays on it, so its sessions find their Wrap up row [ATT-22].
export function classifyBitbucketHistory(data: BitbucketHistory): Item[] {
  const done = (pr: BbPr, section: "done" | "reviewed"): Item => {
    const repo = pr.destination.repository.full_name;
    const base = baseItem({ key: bbPrKey(pr), section, kind: "pr", repo, number: pr.id, title: pr.title, url: pr.links.html.href });
    const work = workOf({ title: pr.title });
    const closedAt = pr.closed_on ?? pr.updated_on;
    const by = pr.closed_by && !same(pr.closed_by, data.me) ? { mergedBy: name(pr.closed_by) } : {};
    return {
      ...base,
      target: { ...base.target, forge: "bitbucket", id: String(pr.id), headRefName: pr.source.branch.name, baseRefName: pr.destination.branch.name },
      closedAt,
      ...by,
      ...(section === "reviewed" ? { person: person(pr.author, closedAt, { role: "author" }) } : {}),
      ...(work ? { work, chips: [workChip(work)] } : {}),
    };
  };
  return [...data.merged.map((pr) => done(pr, "done")), ...data.reviewed.map((pr) => done(pr, "reviewed"))].sort(order);
}
