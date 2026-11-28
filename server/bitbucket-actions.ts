import type { Target } from "../shared/attention";
import { askAgainComment } from "./bitbucket-classify";
import { bktWrite } from "./bkt";

// Bitbucket has no way to ask a reviewer again, so Ask again posts a comment tagging them, which Bitbucket notifies them of
// and Attention Span reads as review asked again [PRS-16, REV-02]. Only from a sheet I confirmed; Undo deletes it [SAFE-02].

const commentsPath = (target: Target) => {
  if (target.forge !== "bitbucket" || target.kind !== "pr") throw new Error(`${target.repo}#${target.number} is not a Bitbucket pull request.`);
  return `/repositories/${target.repo}/pullrequests/${target.number}/comments`;
};

// The new comment's id, for Undo.
export async function askReviewAgain(target: Target, accountIds: string[], message: string, context?: string): Promise<number> {
  if (accountIds.length === 0) throw new Error("no reviewer picked");
  const posted = await bktWrite<{ id?: number }>("POST", commentsPath(target), { content: { raw: askAgainComment(accountIds, message) } }, context);
  if (typeof posted?.id !== "number") throw new Error("Bitbucket didn't say which comment it posted");
  return posted.id;
}

export async function deleteAskComment(target: Target, commentId: number, context?: string): Promise<void> {
  await bktWrite("DELETE", `${commentsPath(target)}/${commentId}`, undefined, context);
}
