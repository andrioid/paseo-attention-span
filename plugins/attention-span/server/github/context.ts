import { ownStack, reviewAgain, type StackPr, type Target } from "../../shared/attention";
import type { SessionKind } from "../../shared/config";
import type { GhRequests } from "./gh";
import { notShown } from "../prompt-text";
import type { LastReview, Remark, SessionContext, TalkThread } from "../session-context";

// Context for a session prompt, fetched deterministically when a session starts [SES-04].

type Gh = Pick<GhRequests, "graphql" | "runGh">;

async function ghJson<T>({ runGh }: Gh, args: string[]): Promise<T> {
  // `gh pr checks` exits non-zero when checks fail but still prints the JSON.
  const { stdout, stderr } = await runGh(args);
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw new Error(stderr.trim() || `gh ${args.join(" ")} failed`);
  }
}

export async function sessionContext(gh: Gh, kind: SessionKind, target: Target): Promise<SessionContext> {
  const ref = [String(target.number), "--repo", target.repo];
  const context = { provider: "github", url: target.url } as const;
  // Only my branches are rebased and pushed, never others' in the same stack [ATT-04].
  if (kind === "rebase" || kind === "refresh") return { ...context, branches: ownStack(target) };
  if (kind === "fix") return { ...context, checks: await failingChecks(gh, ref, target.repo) };
  if (kind === "address") return { ...context, feedback: await reviewFeedback(gh, target) };
  // Fix my PR: all of it, for the agent to find what needs fixing [SES-01].
  if (kind === "fixPr") {
    const [checks, feedback, talk] = await Promise.all([failingChecks(gh, ref, target.repo), reviewFeedback(gh, target), conversation(gh, ref, target)]);
    return { ...context, checks, feedback, talk };
  }

  // Review of a stack: every branch, with a link to each PR asking for my review; the agent reads what it needs [ATT-04].
  // Asked again, what I said last time and what changed since, on each PR I reviewed [REV-02].
  const stack = target.stack ?? [];
  const again = kind === "review" ? lastReviews(gh, target) : Promise.resolve([]);
  if (kind === "review" && stack.length > 1) {
    const asking = stack.map((pr) => ({ ...pr, ...(pr.review ? { asks: `https://github.com/${target.repo}/pull/${pr.number}` } : {}) }));
    return { ...context, stack: asking, again: await again };
  }

  // review, start: the whole description and the latest comments.
  const [talk, since] = await Promise.all([conversation(gh, ref, target), again]);
  return { ...context, talk, again: since };
}

const MY_REVIEWS = 5;
const MY_THREADS = 100;

// For each PR asking for my review again: my last reviews and the threads I'm in, with what came after, and how to find
// the commits since the one I reviewed, whether the branch moved on, was rebased, or lost it [REV-02]. Empty when none
// asks again.
function lastReviews(gh: Gh, target: Target): Promise<LastReview[]> {
  const named = (target.stack?.length ?? 0) > 1;
  return Promise.all(reviewAgain(target).map((pr) => lastReview(gh, target.repo, pr, named)));
}

async function lastReview({ graphql }: Gh, repo: string, stacked: StackPr, named: boolean): Promise<LastReview> {
  type Review = { author: Author; state: string; body: string; submittedAt: string | null; commit: { oid: string } | null };
  const [owner, name] = repo.split("/");
  const { number } = stacked;
  // My reviews only, by login, so others' reviews since can't crowd mine out; submitted ones only, as a review I've
  // started and not sent isn't where I left off.
  const { login } = (await graphql<{ viewer: { login: string } }>("query { viewer { login } }")).viewer;
  const data = await graphql<{
    repository: { pullRequest: { url: string; baseRefName: string; headRefOid: string; reviews: { nodes: Review[] }; reviewThreads: { totalCount: number; nodes: Thread[] } } };
  }>(
    `query($owner: String!, $name: String!, $number: Int!, $login: String!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          url baseRefName headRefOid
          reviews(last: ${MY_REVIEWS * 4}, author: $login, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) { nodes { author { login } state body submittedAt commit { oid } } }
          reviewThreads(first: ${MY_THREADS}) { totalCount nodes { isResolved path line comments(first: ${THREAD_COMMENTS}) { totalCount nodes { author { login } body } } } }
        }
      }
    }`,
    { owner, name, number, login },
  );
  const me = login.toLowerCase();
  const mine = (author: Author) => author?.login.toLowerCase() === me;
  const pr = data.repository.pullRequest;
  const reviews = pr.reviews.nodes.filter((r) => mine(r.author));
  const latest = reviews.at(-1);
  // Where GitHub's answer has none, the list's own reading of it still says when, and on which commit.
  const reviewed = latest ? latest.commit?.oid : stacked.reviewed?.oid;
  const did = latest ? `${latest.state.toLowerCase()}${latest.submittedAt ? ` on ${latest.submittedAt}` : ""}` : `on ${stacked.reviewed?.at ?? "an earlier date"}`;
  const threads = pr.reviewThreads.nodes.filter((t) => t.comments.nodes.some((c) => mine(c.author)));
  // A long thread I'm not in among its first comments may still have mine further down; say how many weren't read through.
  const longThreads = pr.reviewThreads.nodes.filter((t) => t.comments.totalCount > t.comments.nodes.length && !t.comments.nodes.some((c) => mine(c.author))).length;
  return {
    ...(named ? { number } : {}),
    url: pr.url,
    me: login,
    did,
    reviewed,
    gone: "GitHub no longer has the commit you reviewed",
    head: pr.headRefOid,
    base: pr.baseRefName,
    reviews: reviews
      .filter((r) => r.body.trim())
      .slice(-MY_REVIEWS)
      .map((r) => ({ state: r.state.toLowerCase(), at: r.submittedAt, body: r.body })),
    comments: [],
    threads: threads.map(talkThread),
    unread: [
      longThreads
        ? `${longThreads === 1 ? "1 long review thread was" : `${longThreads} long review threads were`} read only to comment ${THREAD_COMMENTS} and may have yours further down; see ${pr.url}`
        : "",
      notShown(pr.reviewThreads.totalCount - pr.reviewThreads.nodes.length, "more review threads, some maybe yours", pr.url),
    ],
  };
}

type Author = { login: string } | null;
type Thread = { isResolved: boolean; path: string; line: number | null; comments: { totalCount: number; nodes: { author: Author; body: string }[] } };

const remark = ({ author, body }: { author: Author; body: string }): Remark => ({ by: author?.login ?? null, body });
const talkThread = ({ isResolved, path, line, comments }: Thread): TalkThread => ({
  place: `${path}${line ? `:${line}` : ""}`,
  resolved: isResolved,
  remarks: comments.nodes.map(remark),
  more: comments.totalCount - comments.nodes.length,
});

const RECENT_COMMENTS = 5;

async function conversation(gh: Gh, ref: string[], target: Target): Promise<SessionContext["talk"]> {
  type View = { body: string; comments: { author: Author; body: string }[] };
  const view = await ghJson<View>(gh, [target.kind === "pr" ? "pr" : "issue", "view", ...ref, "--json", "body,comments"]);
  // The description goes in whole: GitHub caps it at 65,536 characters, and its links are often at the bottom.
  return { description: view.body ?? "", comments: view.comments.slice(-RECENT_COMMENTS).map(remark), more: view.comments.length > RECENT_COMMENTS, total: view.comments.length };
}

export async function defaultBranch(gh: Gh, repo: string): Promise<string | null> {
  const view = await ghJson<{ defaultBranchRef: { name: string } | null }>(gh, ["repo", "view", repo, "--json", "defaultBranchRef"]);
  return view.defaultBranchRef?.name ?? null;
}

async function failingChecks(gh: Gh, ref: string[], repo: string): Promise<SessionContext["checks"]> {
  // gh says a PR with no checks fails, without JSON.
  const checks = await ghJson<{ name: string; bucket: string; link: string }[]>(gh, ["pr", "checks", ...ref, "--json", "name,bucket,link"]).catch((error: Error) => {
    if (/no checks reported/i.test(error.message)) return [];
    throw error;
  });
  const failed = checks.filter((check) => check.bucket === "fail");
  if (failed.length === 0) return "No failing checks were found on the latest commit.";
  const runs = [...new Set(failed.map((check) => /\/actions\/runs\/(\d+)/.exec(check.link)?.[1]).filter(Boolean))].slice(0, 2);
  const logs: { heading: string; text: string }[] = [];
  for (const run of runs) {
    const { code, stdout } = await gh.runGh(["run", "view", run!, "--repo", repo, "--log-failed"]);
    if (code === 0 && stdout.trim()) logs.push({ heading: `Failed log of run ${run}`, text: stdout });
  }
  return { heading: "Failing checks", failed: failed.map(({ name, link }) => ({ name, url: link })), logs };
}

const THREADS = 100;
const THREAD_COMMENTS = 20;
const REVIEWS = 20;

// gh has no command for unresolved review threads, so this one is GraphQL.
async function reviewFeedback({ graphql }: Gh, target: Target): Promise<SessionContext["feedback"]> {
  const [owner, name] = target.repo.split("/");
  const data = await graphql<{
    repository: {
      pullRequest: {
        reviews: { totalCount: number; nodes: { author: Author; state: string; body: string }[] };
        reviewThreads: { totalCount: number; nodes: Thread[] };
      };
    };
  }>(
    `query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviews(last: ${REVIEWS}, states: [CHANGES_REQUESTED, COMMENTED]) { totalCount nodes { author { login } state body } }
          reviewThreads(first: ${THREADS}) { totalCount nodes { isResolved path line comments(first: ${THREAD_COMMENTS}) { totalCount nodes { author { login } body } } } }
        }
      }
    }`,
    { owner, name, number: target.number },
  );
  const { reviews, reviewThreads } = data.repository.pullRequest;
  // Older reviews and later threads past one page are left out; say so, since some of those threads may be unresolved.
  const laterThreads = reviewThreads.totalCount - reviewThreads.nodes.length;
  return {
    reviews: reviews.nodes.filter((r) => r.body.trim()).map((r) => ({ ...remark(r), state: r.state.toLowerCase() })),
    threads: reviewThreads.nodes.filter((t) => !t.isResolved).map(talkThread),
    moreThreads: laterThreads > 0,
    unread: [notShown(reviews.totalCount - reviews.nodes.length, "older reviews", target.url), notShown(laterThreads, "more review threads (resolved or not)", target.url)],
  };
}
