import { reviewAgain, type Target } from "../shared/attention";
import type { SessionKind } from "../shared/config";
import { COMMENT_FIELDS } from "./bitbucket";
import { threadsOf } from "./bitbucket-classify";
import type { BbComment, BbParticipant, BbStatus } from "./bitbucket-types";
import { bktApi } from "./bkt";
import { clip, sinceSteps } from "./context";

// Context for a session prompt on a Bitbucket Cloud PR, read through bkt, GET only [SES-04, SRC-03, SAFE-02].

const RECENT_COMMENTS = 5;

export async function bitbucketContext(kind: SessionKind, target: Target, context?: string): Promise<string> {
  const api = bktApi(context);
  const base = `/repositories/${target.repo}/pullrequests/${target.number}`;
  if (kind === "land") return "";
  if (kind === "rebase" || kind === "refresh") return `Branches, bottom first:\n- #${target.number}: ${target.headRefName} (on ${target.baseRefName})`;
  if (kind === "fix") {
    const { values } = await api<{ values: BbStatus[] }>(`${base}/statuses`, { pagelen: "50", fields: "values.state,values.name,values.url" });
    const failed = values.filter((status) => status.state === "FAILED" || status.state === "STOPPED");
    if (failed.length === 0) return "No failing checks were found on the latest commit.";
    return `Failing checks (Bitbucket's logs aren't fetched here; open the links):\n${failed.map((status) => `- ${status.name ?? "check"} ${status.url ?? ""}`.trim()).join("\n")}`;
  }
  const { values } = await api<{ values: BbComment[] }>(`${base}/comments`, { pagelen: "100", fields: COMMENT_FIELDS }, { pages: 5 });
  const comments = values.filter((comment) => !comment.deleted);
  const who = (comment: BbComment) => comment.user.display_name ?? "someone";
  if (kind === "address") {
    // Who asked for changes, the conversation (a request is often a plain comment there), then the open threads in the diff.
    const { participants = [] } = await api<{ participants?: BbParticipant[] }>(base, { fields: "participants.state,participants.user.display_name" });
    return addressContext(participants, comments);
  }
  // review, start: the whole description and the latest conversation comments.
  const { description } = await api<{ description?: string }>(base, { fields: "description" });
  const talk = comments.filter((comment) => !comment.inline).slice(-RECENT_COMMENTS).map((comment) => `${who(comment)}: ${clip(comment.content.raw, 800)}`);
  const about = [`Description:\n${(description ?? "").trim() || "(empty)"}`, talk.length ? `Recent comments:\n${talk.join("\n\n")}` : ""];
  const reviewed = kind === "review" ? reviewAgain(target)[0]?.reviewed : undefined;
  if (!reviewed) return about.filter(Boolean).join("\n\n");
  // Asked again: what I said, and the commits since [REV-02].
  const [me, { participants = [] }, { values: commits }] = await Promise.all([
    api<{ uuid?: string; account_id?: string }>("/user", { fields: "uuid,account_id" }),
    api<{ participants?: BbParticipant[] }>(base, { fields: "participants.state,participants.user.uuid,participants.user.account_id" }),
    api<{ values: { hash: string; date?: string }[] }>(`${base}/commits`, { pagelen: "50", fields: "values.hash,values.date" }),
  ]);
  const isMe = (user: BbComment["user"]) => (!!me.uuid && user.uuid === me.uuid) || (!!me.account_id && user.account_id === me.account_id);
  const state = participants.find((p) => isMe(p.user))?.state;
  return [againContext(comments, isMe, state ?? null, reviewed.at, commits, target), ...about].filter(Boolean).join("\n\n");
}

// Review asked again on Bitbucket: when I last looked, the threads I'm in with what came after, and the commits since. Bitbucket
// doesn't record which commit a review was on, so it's the newest commit dated before then [REV-02].
export function againContext(
  comments: BbComment[],
  isMe: (user: BbComment["user"]) => boolean,
  state: BbParticipant["state"],
  at: string,
  commits: { hash: string; date?: string }[],
  target: Pick<Target, "headRefOid" | "baseRefName">,
): string {
  const who = (comment: BbComment) => (isMe(comment.user) ? "you" : (comment.user.display_name ?? "someone"));
  const decided = state === "approved" ? "approved" : state === "changes_requested" ? "requested changes" : "took part";
  const mine = threadsOf(comments).filter((thread) => thread.some((comment) => isMe(comment.user)));
  const threads = mine.map((thread) => {
    const where = thread[0].inline ? `${thread[0].inline.path}${(thread[0].inline.to ?? thread[0].inline.from) ? `:${thread[0].inline.to ?? thread[0].inline.from}` : ""}` : "conversation";
    const open = thread[0].inline ? (thread[0].resolution ? " (resolved)" : " (unresolved)") : "";
    return [`- ${where}${open}`, ...thread.map((comment) => `  ${who(comment)}: ${clip(comment.content.raw, 800).replace(/\n/g, "\n  ")}`)].join("\n");
  });
  const before = commits.find((commit) => commit.date && new Date(commit.date).toISOString() <= at);
  const head = target.headRefOid ?? commits[0]?.hash;
  const base = target.baseRefName ?? "its base";
  const steps =
    before && head
      ? `Bitbucket doesn't record which commit you reviewed; ${before.hash} is the newest commit dated before then, so treat it as approximate.\n${sinceSteps(before.hash, head, base)}`
      : `No commit of the PR is dated before your last review (it may have been rebased), so review the whole diff against ${base} and say you couldn't narrow it down.`;
  return [`Your last review: you ${decided}, last active on ${at}.\n${steps}`, threads.length ? `Threads you're in, with the replies:\n${threads.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

const CONVERSATION_THREADS = 10;

// Address's context: who requested changes, the latest conversation threads, and every unresolved thread in the diff [SES-04].
export function addressContext(participants: Pick<BbParticipant, "state" | "user">[], comments: BbComment[]): string {
  const who = (comment: BbComment) => comment.user.display_name ?? "someone";
  const quote = (thread: BbComment[]) => thread.map((comment) => `  ${who(comment)}: ${clip(comment.content.raw, 1500).replace(/\n/g, "\n  ")}`);
  const threads = threadsOf(comments);
  const changers = participants.filter((p) => p.state === "changes_requested").map((p) => p.user.display_name ?? "someone");
  const talk = threads.filter((thread) => !thread[0].inline).slice(-CONVERSATION_THREADS).map((thread) => `-${quote(thread).join("\n").slice(1)}`);
  const open = threads
    .filter((thread) => thread[0].inline && !thread[0].resolution)
    .map((thread) => {
      const { path, to, from } = thread[0].inline!;
      const line = to ?? from;
      return [`- ${path}${line ? `:${line}` : ""}`, ...quote(thread)].join("\n");
    });
  return [
    changers.length ? `Changes requested by: ${changers.join(", ")}` : "",
    talk.length ? `Conversation comments, latest last:\n${talk.join("\n")}` : "",
    open.length ? `Unresolved review threads:\n${open.join("\n")}` : "No unresolved review threads in the diff.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
