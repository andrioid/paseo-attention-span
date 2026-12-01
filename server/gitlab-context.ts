import { type FailingChecks, type ItemDetails, ownStack, reviewAgain, type StackPr, type Target } from "../shared/attention";
import type { SessionKind } from "../shared/config";
import { repoPlace } from "../shared/identity";
import { sameName } from "../shared/names";
import { type Activity, DID, type Linked, listed, type Nodes, type ProjectIssues, stateOf } from "./gitlab-adapter";
import type { Ask } from "./gitlab-ask";
import { ISSUES, TALK } from "./gitlab-queries";
import { clip, join, notShown, sinceSteps } from "./prompt-text";
import type { Subject } from "./source";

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
// A job that's allowed to fail holds nothing up.
const failedJobs = (pipeline: Pipeline) => listed(pipeline.jobs).filter(({ allowFailure }) => !allowFailure);

type DetailsNode = {
  mergeRequest?: {
    iid: string;
    diffStatsSummary: { additions: number; deletions: number; fileCount: number } | null;
    workItemRelations?: Nodes<{ workItem: Linked | null }> | null;
    headPipeline?: Pipeline | null;
  } | null;
} & Partial<ProjectIssues>;

// Usually one request. Rerunning isn't done on GitLab yet, so nothing is said to be.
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
    return project(mr.path, `mergeRequest(iid: "${mr.number}") { iid diffStatsSummary { additions deletions fileCount } ${linked} ${checks ? JOBS : ""} }`);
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
      const failed = pipeline ? failedJobs(pipeline) : [];
      return failed.length ? [{ pr: number, checks: failed.map(({ name }) => ({ name, rerunnable: false })), runs: [] }] : [];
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

const who = (author: Note["author"], me?: string) => (me && sameName(author?.username, me) ? "you" : `@${author?.username ?? "ghost"}`);
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export async function gitLabContext(ask: Ask, kind: SessionKind, target: Target): Promise<string> {
  const { host, path } = repoPlace(target.repo);
  const web = `https://${host}/${path}`;
  const command = target.kind === "pr" ? "mr" : "issue";
  // Where it is, and what reads it: the host is always named, as glab would otherwise take the checkout's.
  const where = `It's on GitLab at ${host}, in the project ${path}. \`glab\` reads it: \`glab ${command} view ${target.number} -R ${web}\`.`;
  const unread = `GitLab couldn't be read from here while this prompt was made, so it has only what was known before. If \`glab\` doesn't work for you either, say so and ask me for what you need from ${target.url}.`;
  const branch = (pr: StackPr) => `- !${pr.number}: ${pr.head} (on ${pr.base})`;
  // Only my branches are rebased and pushed, never others' in the same stack [ATT-04].
  if (kind === "rebase" || kind === "refresh") return join(where, `Branches, bottom first:\n${ownStack(target).map(branch).join("\n")}`);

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
  const done = (...parts: string[]) => join(where, failed ? unread : "", ...parts);

  if (kind === "fix") {
    const mr = await read<{ headPipeline: Pipeline | null }>("mergeRequest", target.number, JOBS);
    return done(mr ? await failingJobs(ask, host, mr.headPipeline) : "");
  }
  if (kind === "address") {
    const mr = await read<MergeRequestTalk>("mergeRequest", target.number, TALK.mergeRequest);
    return done(mr ? feedback(mr, target.url) : "");
  }

  // Each merge request asking for my review again, with what I said and what came since [REV-02].
  const stack = target.stack ?? [];
  const again = kind === "review" ? reviewAgain(target) : [];
  const ofStack = kind === "review" && stack.length > 1;
  const [talk, ...others] = await Promise.all([
    ofStack ? null : target.kind === "pr" ? read<MergeRequestTalk>("mergeRequest", target.number, TALK.mergeRequest) : read<Talk>("issue", target.number, TALK.issue),
    ...again.map(async (pr) => {
      const [mr, versions] = await Promise.all([
        read<MergeRequestTalk>("mergeRequest", pr.number, TALK.mergeRequest),
        ask.rest<{ created_at: string; head_commit_sha: string }[]>(`projects/${encodeURIComponent(path)}/merge_requests/${pr.number}/versions?per_page=100`),
      ]);
      return mr ? lastReview(mr, pr, Array.isArray(versions) ? versions : [], me, { named: stack.length > 1, url: `${web}/-/merge_requests/${pr.number}` }) : "";
    }),
  ]);
  const lines = stack.map((pr) => `${branch(pr)}${pr.review ? `, review requested: ${web}/-/merge_requests/${pr.number}` : ", mine"}`);
  return done(ofStack ? `Stack, bottom first:\n${lines.join("\n")}` : "", talk ? conversation(talk, target.url) : "", ...others);
}

const comments = (talk: Talk) => listed(talk.notes).filter(({ system }) => !system);
const latest = (notes: Note[], me?: string) => notes.slice(-COMMENTS).map((note) => `${who(note.author, me)}: ${clip(note.body, 800)}`);

function conversation(talk: Talk, url: string): string {
  // Not those on its code, as on GitHub.
  const all = comments(talk).filter(({ position }) => !position);
  const notes = latest(all);
  const older = talk.notes?.pageInfo.hasPreviousPage || all.length > notes.length ? `Showing the last ${notes.length} comments; the rest are at ${url}` : "";
  return join(`Description:\n${clip(talk.description, DESCRIPTION) || "(empty)"}`, notes.length ? `Recent comments:\n${[older, ...notes].filter(Boolean).join("\n\n")}` : "");
}

// The threads that can be resolved among the comments fetched, each as a list entry.
function threads(talk: Talk, url: string, max: number, me?: string) {
  const byId = new Map<string, Note[]>();
  for (const note of comments(talk)) if (note.discussion?.resolvable) byId.set(note.discussion.id, [...(byId.get(note.discussion.id) ?? []), note]);
  return [...byId.values()].map((notes) => {
    const { position, discussion } = notes[0];
    const line = position?.newLine ?? position?.oldLine;
    const place = position?.filePath ? `${position.filePath}${line ? `:${line}` : ""}` : "On the merge request";
    const resolved = !!discussion?.resolved;
    const said = notes.slice(0, THREAD_NOTES).map(({ author, body }) => `  ${who(author, me)}: ${clip(body, max).replace(/\n/g, "\n  ")}`);
    const more = notShown(notes.length - said.length, "more comments", url);
    return { resolved, authors: notes.map(({ author }) => author?.username), text: (state: boolean) => [`- ${place}${state ? ` (${resolved ? "resolved" : "unresolved"})` : ""}`, ...said, more && `  ${more}`].filter(Boolean).join("\n") };
  });
}

// What's fetched is the last comments, so older ones may be missing.
const olderNotes = (talk: Talk, url: string) => (talk.notes?.pageInfo.hasPreviousPage ? `Older comments not shown, see ${url}` : "");

const REVIEWED: Record<string, string> = { APPROVED: "approved", REQUESTED_CHANGES: "requested changes", REVIEWED: "commented" };

function feedback(mr: MergeRequestTalk, url: string): string {
  const reviews = listed(mr.reviewers).flatMap(({ username, mergeRequestInteraction: is }) => (REVIEWED[is?.reviewState ?? ""] ? [`- @${username}: ${REVIEWED[is!.reviewState!]}`] : []));
  const open = threads(mr, url, 1500).filter(({ resolved }) => !resolved);
  const unresolved = (mr.resolvableDiscussionsCount ?? open.length) - (mr.resolvedDiscussionsCount ?? 0);
  // What a reviewer writes of it all is a comment like any other.
  const plain = latest(comments(mr).filter(({ discussion }) => !discussion?.resolvable));
  return join(
    reviews.length ? `Reviews:\n${reviews.join("\n")}` : "",
    open.length ? `Unresolved threads:\n${open.map(({ text }) => text(false)).join("\n")}` : unresolved > 0 ? "" : "No unresolved threads.",
    plain.length ? `Latest comments outside threads:\n${plain.join("\n\n")}` : "",
    notShown(unresolved - open.length, "more unresolved threads", url),
    olderNotes(mr, url),
  );
}

function lastReview(mr: MergeRequestTalk, stacked: StackPr, versions: { created_at: string; head_commit_sha: string }[], me: string, { named, url }: { named: boolean; url: string }): string {
  const review = listed(mr.activity).findLast(({ author, systemNoteMetadata: is }) => sameName(author?.username, me) && (is?.action ?? "") in DID);
  const at = review?.createdAt ?? stacked.reviewed?.at;
  const did = review ? `${(DID[review.systemNoteMetadata!.action!] ?? "").replace("_", " ")} on ${review.createdAt}` : `on ${at ?? "an earlier date"}`;
  // GitLab says when I reviewed and when each version was pushed, so the one there was then.
  const commit = versions.filter(({ created_at }) => at && Date.parse(created_at) <= Date.parse(at)).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1)?.head_commit_sha;
  const plain = latest(comments(mr).filter(({ author, discussion }) => !discussion?.resolvable && sameName(author?.username, me)), me);
  const mine = threads(mr, url, 800, me).filter(({ authors }) => authors.some((login) => sameName(login, me)));
  return join(
    `Your last review${named ? ` of !${stacked.number}` : ""}: ${did}.\n${sinceSteps(commit, mr.diffHeadSha ?? "", mr.targetBranch, { gone: "Which commit you reviewed isn't known", pr: "MR" })}`,
    plain.length ? `What you wrote outside threads:\n${plain.join("\n\n")}` : "",
    mine.length ? `Review threads you're in, with the replies:\n${mine.map(({ text }) => text(true)).join("\n")}` : "",
    olderNotes(mr, url),
  );
}

const LOGS = 2;
const LOG_LINES = 120;

// A job's log without its colors, times and section marks, and each line as it last read.
const plainLog = (trace: string) =>
  trace
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/section_(?:start|end):\d+:[^\r\n]*\r?/g, "")
    .split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][+ ]?/, "").replace(/\r+$/, "").split("\r").at(-1)!)
    .join("\n")
    .trim();

async function failingJobs(ask: Ask, host: string, pipeline: Pipeline | null): Promise<string> {
  if (!pipeline) return "No pipeline was found on the latest commit.";
  const failed = failedJobs(pipeline);
  const page = pipeline.path ? `, https://${host}${pipeline.path}` : "";
  if (failed.length === 0) return `No failed jobs were found in the latest commit's pipeline (${pipeline.status.toLowerCase()}${page}). A child pipeline's jobs aren't looked at.`;
  const logs = await Promise.all(
    failed.slice(0, LOGS).map(async ({ id, name, webPath }) => {
      const path = webPath?.split("/-/")[0].slice(1);
      const log = path && plainLog((await ask.text(`projects/${encodeURIComponent(path)}/jobs/${id.split("/").at(-1)}/trace`)) ?? "");
      return log ? `Log of job ${oneLine(name)} (last ${LOG_LINES} lines):\n${log.split("\n").slice(-LOG_LINES).join("\n")}` : "";
    }),
  );
  return join(`Failed jobs of the pipeline${page}:\n${failed.map(({ name, webPath }) => `- ${oneLine(name)}${webPath ? ` https://${host}${webPath}` : ""}`).join("\n")}`, ...logs);
}
