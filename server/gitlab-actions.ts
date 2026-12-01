import type { Target } from "../shared/attention";
import { itemKey, repoPlace } from "../shared/identity";
import type { CliStatus } from "../shared/setup";
import { signIn } from "./gitlab-ask";
import { type GitLabError, glabError, parsed, type RunGlab } from "./glab";
import type { CliAnswer } from "./cli";
import type { Changes } from "./source";

// What's done on GitLab, each from an explicit tap [SAFE-01]. Every write is one `glab api` call naming the host, with what's
// asked in its JSON. What GitLab answers is checked: only what it says happened has.

// A merge is done while GitLab is waited for.
const WRITE_TIMEOUT_MS = 30_000;

// GitLab's ids of what can be reacted to.
const REACTABLE = /^gid:\/\/gitlab\/(?:\w*Note|MergeRequest|Issue)\/\d+$/;

// What GitLab answers without permission for it, which may be the token's: 401 is also its word for a merge I may not do, and
// 404 for what I can't see.
const DENIED = /\b40[134]\b|insufficient_scope|higher privileges|does not exist or you don't have permission/i;

// REST's reasons, which come in several shapes.
function reason(body: { message?: unknown; error?: unknown; error_description?: unknown } | null): string {
  const { message, error, error_description: described } = body ?? {};
  const said = typeof message === "object" && message ? Object.entries(message).map(([of, what]) => `${Array.isArray(message) || of === "base" ? "" : `${of} `}${[what].flat().join(", ")}`).join("; ") : (message ?? described ?? error);
  return typeof said === "string" ? said : "";
}

// `status` is what glab says of its sign-in there.
export function gitLabActions(run: RunGlab, host: string, status: () => Promise<CliStatus>) {
  // Why GitLab wouldn't, in its words, and plainly where it's the token or a permission.
  async function refusal(words: string): Promise<Error> {
    if (!DENIED.test(words)) return new Error(`GitLab says: ${words}`);
    const { login, warning } = await status();
    if (warning) return new Error(`glab's token for ${host} can read but not write. Run ${signIn(host)} with one that can, on the machine that runs Paseo.`);
    return new Error(login ? `You don't have permission for that on ${host}. GitLab says: ${words}` : `Signed out of ${host}. Run ${signIn(host)} on the machine that runs Paseo.`);
  }

  // The fields of a mutation by their aliases, each with what it refused.
  type Payloads<T> = Record<string, T & { errors: string[] }>;
  async function mutate<T = object>(mutation: string, variables: Record<string, unknown>, done: RegExp = /^$/): Promise<Payloads<T>> {
    const answer: CliAnswer = await run(["api", "graphql", "--hostname", host, "--input", "-"], { input: JSON.stringify({ query: mutation, variables }), timeoutMs: WRITE_TIMEOUT_MS });
    const body = parsed<{ data?: Record<string, (T & { errors: string[] | null }) | null> | null; errors?: GitLabError[]; message?: string; error_description?: string }>(answer.stdout);
    const payloads = Object.values(body?.data ?? {});
    const errors = [...(body?.errors ?? []).map(({ message }) => message), ...payloads.flatMap((payload) => payload?.errors ?? [])].filter((error) => !done.test(error));
    if (!payloads.length || payloads.includes(null) || errors.length) throw await refusal([...new Set(errors)].join("; ") || reason(body) || glabError(answer));
    return body!.data as Payloads<T>;
  }

  // Where a merge request is: only of this host, under its own key.
  function mergeRequest({ kind, key, repo, number }: Target) {
    const { host: on, path } = repoPlace(repo);
    const own = itemKey(repo, number, "!");
    if (kind !== "pr" || on !== host || !/^[\w.-]+(\/[\w.-]+)+$/.test(path) || !Number.isSafeInteger(number) || number < 1 || (key ?? own) !== own) throw new Error(`${itemKey(repo, number)} is not a merge request on ${host}.`);
    return { path, iid: String(number) };
  }

  return {
    // Ready for review, or back to draft for Undo [PRS-11].
    async setReady(target: Target, ready: boolean) {
      const { done } = await mutate<{ mergeRequest: { draft: boolean } | null }>(
        "mutation($path: ID!, $iid: String!, $draft: Boolean!) { done: mergeRequestSetDraft(input: { projectPath: $path, iid: $iid, draft: $draft }) { errors mergeRequest { draft } } }",
        { ...mergeRequest(target), draft: !ready },
      );
      if (done.mergeRequest?.draft !== !ready) throw new Error(`GitLab left it ${ready ? "a draft" : "ready"}.`);
    },

    // 👍, or taken back for Undo [MEN-07]. One that's there already, or gone, is as it was asked.
    async react(subjectIds: string[], on: boolean) {
      if (!subjectIds.length || !subjectIds.every((id) => REACTABLE.test(id))) throw new Error(`That's not a comment on ${host}.`);
      const name = on ? "awardEmojiAdd" : "awardEmojiRemove";
      const declared = subjectIds.map((_, n) => `$s${n}: AwardableID!`).join(", ");
      const fields = subjectIds.map((_, n) => `r${n}: ${name}(input: { awardableId: $s${n}, name: "thumbsup" }) { errors }`);
      await mutate(`mutation(${declared}) { ${fields.join(" ")} }`, Object.fromEntries(subjectIds.map((id, n) => [`s${n}`, id])), on ? /already been taken/ : /not awarded/);
    },
  } satisfies Partial<Changes>;
}
