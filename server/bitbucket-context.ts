import type { Target } from "../shared/attention";
import type { SessionKind } from "../shared/config";
import { threadsOf } from "./bitbucket-classify";
import type { BbComment, BbParticipant, BbStatus } from "./bitbucket-types";
import { bktApi } from "./bkt";
import { clip } from "./context";

// Context for a session prompt on a Bitbucket Cloud PR, read through bkt, GET only [SES-04, SRC-03, SAFE-02].

const RECENT_COMMENTS = 5;
const COMMENT_FIELDS = "values.id,values.created_on,values.deleted,values.content.raw,values.parent.id,values.inline.path,values.inline.to,values.inline.from,values.resolution.created_on,values.user.display_name,values.links.html.href,next";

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
  return [`Description:\n${(description ?? "").trim() || "(empty)"}`, talk.length ? `Recent comments:\n${talk.join("\n\n")}` : ""].filter(Boolean).join("\n\n");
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
