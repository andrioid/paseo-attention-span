import { type FailingChecks, type ItemDetails, ownStack, reviewAgain, type StackPr, type Target } from "../../shared/attention";
import type { SessionKind } from "../../shared/config";
import { repoPlace } from "../../shared/identity";
import { sameName } from "../../shared/names";
import { type Activity, DID, type Linked, listed, type Nodes, type ProjectIssues, stateOf } from "./adapter";
import type { Ask } from "./ask";
import { ISSUES, TALK } from "./queries";
import { clip, notShown } from "../prompt-text";
import type { LastReview, Remark, SessionContext, TalkThread } from "../session-context";
import type { Subject } from "../source";

// What a sheet shows beyond the card, and the context of a session's prompt, read from GitLab when asked for [ATT-06, SES-04].

interface Note {
  createdAt: string;
  system: boolean;
  body: string;
  author: { username: string } | null;
  discussion: { id: string; resolvable: boolean; resolved: boolean } | null;
  position: { filePath: string | null; newLine: number | null; oldLine: number | null } | null;
}
type Job = { id: string; name: string; allowFailure: boolean; webPath: string | null };
interface Talk {
  description: string | null;
  notes: (Nodes<Note> & { pageInfo: { hasPreviousPage: boolean } }) | null;
}
interface MergeRequestTalk extends Talk {
  targetBranch: string;
  diffHeadSha: string | null;
  resolvableDiscussionsCount: number | null;
  resolvedDiscussionsCount: number | null;
  reviewers: Nodes<{ username: string; mergeRequestInteraction: { reviewState: string | null } | null }> | null;
  activity: Nodes<Activity> | null;
}
type Pipeline = { status: string; path: string | null; jobs: Nodes<Job> | null };

const project = (path: string, rest: string) => `project(fullPath: ${JSON.stringify(path)}) { ${rest} }`;
// Only of the last commit's own pipeline, as GitLab runs child pipelines apart.
const JOBS = "headPipeline { status path jobs(statuses: [FAILED], retried: false, first: 100) { nodes { id name allowFailure webPath } } }";
// With what Rerun says and needs: one that was canceled counts in a pipeline that was, and how often each ran before.
const RERUN =
  "headPipeline { id status retryable userPermissions { updatePipeline } jobs(statuses: [FAILED, CANCELED], retried: false, first: 100) { nodes { id name status allowFailure webPath } } before: jobs(retried: true, first: 100) { nodes { name } } }";
interface Rerun extends Omit<Pipeline, "jobs"> {
  id?: string;
  retryable?: boolean | null;
  userPermissions?: { updatePipeline: boolean } | null;
  jobs: Nodes<Job & { status?: string }> | null;
  before?: Nodes<{ name: string }> | null;
}
// A job that's allowed to fail holds nothing up.
const failedJobs = <J extends Job>(pipeline: { jobs: Nodes<J> | null }) => listed(pipeline.jobs).filter(({ allowFailure }) => !allowFailure);

type DetailsNode = {
  mergeRequest?: {
    iid: string;
    diffStatsSummary: { additions: number; deletions: number; fileCount: number } | null;
    workItemRelations?: Nodes<{ workItem: Linked | null }> | null;
    headPipeline?: Rerun | null;
  } | null;
} & Partial<ProjectIssues>;

// Usually one request.
export async function gitLabDetails(ask: Ask, subject: Subject, target: Target | undefined, checks: boolean): Promise<ItemDetails> {
  const pr = target?.kind === "pr" ? target : undefined;
  const mine = pr && checks ? ownStack(pr).map(({ number }) => number) : [];
  const asked = (repo: string, number: number) => `${repo}!${number}`;
  const mrs = new Map<string, { path: string; number: number }>();
  const want = (repo: string, number: number) => mrs.set(asked(repo, number), { path: repoPlace(repo).path, number });
  if (subject.kind === "pr") want(subject.repo, subject.number);
  if (pr) for (const number of [pr.number, ...mine]) want(pr.repo, number);
  const { found } = await ask.each<string, DetailsNode>([...mrs.keys(), ...(subject.kind === "issue" ? ["issue"] : [])], 6, (key, missing) => {
    const mr = mrs.get(key);
    if (!mr) return ISSUES.query({ path: repoPlace(subject.repo).path, numbers: [subject.number] });
    const linked = missing.has("MergeRequest.workItemRelations") ? "" : "workItemRelations(types: [CLOSES], first: 5) { nodes { workItem { iid title webUrl state } } }";
    return project(mr.path, `mergeRequest(iid: "${mr.number}") { iid diffStatsSummary { additions deletions fileCount } ${linked} ${checks ? RERUN : ""} }`);
  });
  const answer = (repo: string, number: number) => found.get(asked(repo, number))?.mergeRequest;

  const link = ({ iid, title, webUrl, state }: Linked) => ({ number: Number(iid), title, url: webUrl, state });
  const closers = listed(listed(found.get("issue")?.workItems)[0]?.widgets?.find((widget) => widget.closingMergeRequests)?.closingMergeRequests);
  const size = pr && answer(pr.repo, pr.number)?.diffStatsSummary;
  return {
    size: size ? { additions: size.additions, deletions: size.deletions, files: size.fileCount } : undefined,
    linked:
      subject.kind === "pr"
        ? listed(answer(subject.repo, subject.number)?.workItemRelations).flatMap(({ workItem }) => (workItem ? [link(workItem)] : []))
        : closers.flatMap(({ mergeRequest: mr }) => (mr && stateOf(mr.state) === "open" ? [link({ ...mr, state: "OPEN" })] : [])),
    failing: mine.flatMap((number): FailingChecks[] => {
      const pipeline = answer(pr!.repo, number)?.headPipeline;
      const failed = pipeline ? failedJobs(pipeline).filter(({ status }) => status !== "CANCELED" || pipeline.status === "CANCELED") : [];
      if (!pipeline || !failed.length) return [];
      // Its pipeline is retried as one, jobs allowed to fail included.
      const id = pipeline.retryable && pipeline.userPermissions?.updatePipeline ? Number(/^gid:\/\/gitlab\/Ci::Pipeline\/(\d+)$/.exec(pipeline.id ?? "")?.[1]) : 0;
      const before = Math.max(...failed.map(({ name }) => listed(pipeline.before).filter((job) => job.name === name).length));
      return [{ pr: number, checks: failed.map(({ name }) => ({ name, rerunnable: !!id })), runs: id ? [{ id, attempt: before + 1 }] : [] }];
    }),
  };
}

export async function gitLabDefaultBranch(ask: Ask, repo: string): Promise<string | null> {
  const { path } = repoPlace(repo);
  const { found } = await ask.each<string, { repository: { rootRef: string | null } | null }>([path], 1, () => project(path, "repository { rootRef }"));
  return found.get(path)?.repository?.rootRef ?? null;
}

// ---- A session's context ----

const COMMENTS = 5;
const THREAD_NOTES = 20;
const DESCRIPTION = 65_536;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export async function gitLabContext(ask: Ask, kind: SessionKind, target: Target): Promise<SessionContext> {
  const { host, path } = repoPlace(target.repo);
  const web = `https://${host}/${path}`;
  const command = target.kind === "pr" ? "mr" : "issue";
  // Where it is, and what reads it: the host is always named, as glab would otherwise take the checkout's.
  const where = `It's on GitLab at ${host}, in the project ${path}. \`glab\` reads it: \`glab ${command} view ${target.number} -R ${web}\`.`;
  const unread = `GitLab couldn't be read from here while this prompt was made, so it has only what was known before. If \`glab\` doesn't work for you either, say so and ask me for what you need from ${target.url}.`;
  const context = { provider: "gitlab", url: target.url } as const;
  // Only my branches are rebased and pushed, never others' in the same stack [ATT-04].
  if (kind === "rebase" || kind === "refresh") return { ...context, first: [where], branches: ownStack(target) };

  let failed = false;
  let me = "";
  // The merge request or issue; null when it couldn't be read.
  async function read<Node>(type: "mergeRequest" | "issue", number: number, fields: string): Promise<Node | null> {
    const answer = await ask.each<number, Partial<Record<typeof type, Node | null>>>([number], 1, () => project(path, `${type}(iid: "${number}") { ${fields} }`)).catch(() => null);
    me = answer?.me?.username ?? me;
    const node = answer?.found.get(number)?.[type] ?? null;
    failed ||= !node;
    return node;
  }
  const done = (read: Partial<SessionContext>): SessionContext => ({ ...context, first: failed ? [where, unread] : [where], ...read });

  if (kind === "fix") {
    const mr = await read<{ headPipeline: Pipeline | null }>("mergeRequest", target.number, JOBS);
    return done(mr ? { checks: await failingJobs(ask, host, mr.headPipeline) } : {});
  }
  if (kind === "address") {
    const mr = await read<MergeRequestTalk>("mergeRequest", target.number, TALK.mergeRequest);
    return done(mr ? { feedback: feedback(mr, target.url) } : {});
  }
  // Fix my PR: all of it, for the agent to find what needs fixing [SES-01].
  if (kind === "fixPr") {
    const mr = await read<MergeRequestTalk & { headPipeline: Pipeline | null }>("mergeRequest", target.number, `${TALK.mergeRequest} ${JOBS}`);
    return done(mr ? { checks: await failingJobs(ask, host, mr.headPipeline), feedback: feedback(mr, target.url), talk: conversation(mr) } : {});
  }

  // Each merge request asking for my review again, with what I said and what came since [REV-02].
  const stack = target.stack ?? [];
  const again = kind === "review" ? reviewAgain(target) : [];
  const page = ({ number }: StackPr) => `${web}/-/merge_requests/${number}`;
  const ofStack = kind === "review" && stack.length > 1;
  const [talk, ...others] = await Promise.all([
    ofStack ? null : target.kind === "pr" ? read<MergeRequestTalk>("mergeRequest", target.number, TALK.mergeRequest) : read<Talk>("issue", target.number, TALK.issue),
    ...again.map(async (pr) => {
      const [mr, versions] = await Promise.all([
        read<MergeRequestTalk>("mergeRequest", pr.number, TALK.mergeRequest),
        ask.rest<{ created_at: string; head_commit_sha: string }[]>(`projects/${encodeURIComponent(path)}/merge_requests/${pr.number}/versions?per_page=100`).catch(() => null),
      ]);
      return mr ? [lastReview(mr, pr, Array.isArray(versions) ? versions : [], me, { named: stack.length > 1, url: page(pr) })] : [];
    }),
  ]);
  return done({
    ...(ofStack ? { stack: stack.map((pr) => ({ ...pr, ...(pr.review ? { asks: page(pr) } : {}) })) } : {}),
    ...(talk ? { talk: conversation(talk) } : {}),
    again: others.flat(),
  });
}

const comments = (talk: Talk) => listed(talk.notes).filter(({ system }) => !system);
const remark = ({ author, body }: Note): Remark => ({ by: author?.username ?? null, body });
const latest = (notes: Note[]) => notes.slice(-COMMENTS).map(remark);
const older = (talk: Talk) => !!talk.notes?.pageInfo.hasPreviousPage;

function conversation(talk: Talk): SessionContext["talk"] {
  // Not those on its code, as on GitHub.
  const all = comments(talk).filter(({ position }) => !position);
  return { description: clip(talk.description, DESCRIPTION), comments: latest(all), more: older(talk) || all.length > COMMENTS };
}

// The threads that can be resolved among the comments fetched.
function threads(talk: Talk): TalkThread[] {
  const byId = new Map<string, Note[]>();
  for (const note of comments(talk)) if (note.discussion?.resolvable) byId.set(note.discussion.id, [...(byId.get(note.discussion.id) ?? []), note]);
  return [...byId.values()].map((notes) => {
    const { position, discussion } = notes[0];
    const line = position?.newLine ?? position?.oldLine;
    return {
      place: position?.filePath ? `${position.filePath}${line ? `:${line}` : ""}` : "On the merge request",
      resolved: !!discussion?.resolved,
      remarks: notes.map(remark),
      more: 0,
    };
  });
}
const inBrief = (thread: TalkThread): TalkThread => ({ ...thread, remarks: thread.remarks.slice(0, THREAD_NOTES), more: Math.max(0, thread.remarks.length - THREAD_NOTES) });

// What's fetched is the last comments, so older ones may be missing.
const olderNotes = (talk: Talk, url: string) => (older(talk) ? `Older comments not shown, see ${url}` : "");

const REVIEWED: Record<string, string> = { APPROVED: "approved", REQUESTED_CHANGES: "requested changes", REVIEWED: "commented" };

function feedback(mr: MergeRequestTalk, url: string): SessionContext["feedback"] {
  const open = threads(mr).filter(({ resolved }) => !resolved);
  const more = (mr.resolvableDiscussionsCount ?? open.length) - (mr.resolvedDiscussionsCount ?? 0) - open.length;
  return {
    reviews: listed(mr.reviewers).flatMap(({ username, mergeRequestInteraction: is }) => (REVIEWED[is?.reviewState ?? ""] ? [{ by: username, state: REVIEWED[is!.reviewState!] }] : [])),
    threads: open.map(inBrief),
    moreThreads: more > 0,
    // What a reviewer writes of it all is a comment like any other.
    comments: latest(comments(mr).filter(({ discussion }) => !discussion?.resolvable)),
    unread: [notShown(more, "more unresolved threads", url), olderNotes(mr, url)],
  };
}

function lastReview(mr: MergeRequestTalk, stacked: StackPr, versions: { created_at: string; head_commit_sha: string }[], me: string, { named, url }: { named: boolean; url: string }): LastReview {
  const review = listed(mr.activity).findLast(({ author, systemNoteMetadata: is }) => sameName(author?.username, me) && (is?.action ?? "") in DID);
  const at = review?.createdAt ?? stacked.reviewed?.at;
  return {
    ...(named ? { number: stacked.number } : {}),
    url,
    me,
    did: review ? `${(DID[review.systemNoteMetadata!.action!] ?? "").replace("_", " ")} on ${review.createdAt}` : `on ${at ?? "an earlier date"}`,
    // GitLab says when I reviewed and when each version was pushed, so the one there was then.
    reviewed: versions
      .filter(({ created_at }) => at && Date.parse(created_at) <= Date.parse(at))
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .at(-1)?.head_commit_sha,
    gone: "Which commit you reviewed isn't known",
    head: mr.diffHeadSha ?? "",
    base: mr.targetBranch,
    reviews: [],
    comments: latest(comments(mr).filter(({ author, discussion }) => !discussion?.resolvable && sameName(author?.username, me))),
    threads: threads(mr)
      .filter(({ remarks }) => remarks.some(({ by }) => sameName(by, me)))
      .map(inBrief),
    unread: [olderNotes(mr, url)],
  };
}

const LOGS = 2;

// A job's log without its colors, times and section marks, and each line as it last read.
const plainLog = (trace: string) =>
  trace
    // oxlint-disable-next-line no-control-regex -- a log's colors are escape codes
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/section_(?:start|end):\d+:[^\r\n]*\r?/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][+ ]?/, "")
        .replace(/\r+$/, "")
        .split("\r")
        .at(-1)!,
    )
    .join("\n")
    .trim();

async function failingJobs(ask: Ask, host: string, pipeline: Pipeline | null): Promise<SessionContext["checks"]> {
  if (!pipeline) return "No pipeline was found on the latest commit.";
  const failed = failedJobs(pipeline);
  const page = pipeline.path ? `, https://${host}${pipeline.path}` : "";
  if (failed.length === 0) return `No failed jobs were found in the latest commit's pipeline (${pipeline.status.toLowerCase()}${page}). A child pipeline's jobs aren't looked at.`;
  const logs = await Promise.all(
    failed.slice(0, LOGS).map(async ({ id, name, webPath }) => {
      const path = webPath?.split("/-/")[0].slice(1);
      const log = path && plainLog((await ask.text(`projects/${encodeURIComponent(path)}/jobs/${id.split("/").at(-1)}/trace`).catch(() => null)) ?? "");
      return log ? [{ heading: `Log of job ${oneLine(name)}`, text: log }] : [];
    }),
  );
  return {
    heading: `Failed jobs of the pipeline${page}`,
    failed: failed.map(({ name, webPath }) => ({ name: oneLine(name), ...(webPath ? { url: `https://${host}${webPath}` } : {}) })),
    logs: logs.flat(),
  };
}
