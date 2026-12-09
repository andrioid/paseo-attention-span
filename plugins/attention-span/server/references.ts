// Which issue a PR or stack works on, from what its provider links and what its descriptions say [ATT-03, HIS-01].

import { issueNames, itemKey, repoOf, repoPlace } from "../shared/identity";

export interface IssueRef {
  repo: string;
  number: number;
}

// "#12", "acme/shop#12" or a link to an issue; links to PRs are left out.
const REF = String.raw`(?:https://github\.com/([\w.-]+/[\w.-]+)/issues/(\d+)|(?<![\w/#&])(?:([\w.-]+/[\w.-]+))?#(\d+))(?![\w-])`;
// GitHub's closing keywords [docs: linking a pull request to an issue].
const CLOSING = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+${REF}`, "gi");

const DESCRIBED = 65_536;

// What a description calls issues kept apart from the code ("OPS-87", or a link to it), in order, as it's said [ATT-03]. Only
// its first 64 KiB, cut at a line's end, so no name is cut short, and what's open there stays left out.
export function describedNames(body: string | null | undefined, gitLab = false): string[] {
  let text = (body ?? "").replace(/\r/g, "");
  if (text.length > DESCRIBED) text = text.slice(0, text.lastIndexOf("\n", DESCRIBED) + 1);
  return issueNames(prose(text, gitLab));
}

// What counts as said: not code (fenced, indented or inline), quoted replies (> or GitLab's >>>) or template comments. Once
// over its lines, so a long description costs as long as it is.
function prose(body: string, gitLab: boolean): string {
  const text = body.replace(/\r/g, "");
  const said: string[] = [];
  let fence: string | null = null;
  let quote = false;
  let blank = true;
  let indented = false;
  for (const line of text.split("\n")) {
    // A fenced block: what's in it is code, comment marks too, and only a fence line alone closes it.
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
      blank = false;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (open) {
      fence = open;
      continue;
    }
    const trimmed = line.trimStart();
    // GitLab quotes between lines of only >>>. Elsewhere, and on a line with more, it's a quote of a quote.
    if (gitLab && trimmed.trimEnd() === ">>>") quote = !quote;
    else if (!quote && !trimmed.startsWith(">")) {
      // Indented code starts after a blank line, and goes on while lines stay indented.
      indented = /^( {4}|\t)/.test(line) && (blank || indented);
      if (!indented) said.push(line);
    }
    blank = !trimmed;
  }
  return withoutCodeOrComments(said.join("\n"));
}

// Without inline code or template comments, whichever starts first, as Markdown reads them: a run of backticks goes to the
// next run as long, across lines too (one with none as long after it is just backticks), and a comment to its end. Once
// through: each run is paired by where the next one as long is, and each mark is looked for once past where the last ended.
function withoutCodeOrComments(text: string): string {
  const runs = [...text.matchAll(/`+/g)].map((match) => ({ at: match.index, length: match[0].length }));
  const byLength = new Map<number, number[]>();
  for (const [index, run] of runs.entries()) {
    const same = byLength.get(run.length);
    if (same) same.push(index);
    else byLength.set(run.length, [index]);
  }
  const next = new Map<number, number>();
  let kept = "";
  let from = 0;
  let index = 0;
  let comment = text.indexOf("<!--");
  for (;;) {
    while (index < runs.length && runs[index].at < from) index++;
    if (comment >= 0 && comment < from) comment = text.indexOf("<!--", from);
    const run = runs[index];
    if (!run && comment < 0) break;
    if (comment >= 0 && (!run || comment < run.at)) {
      const end = text.indexOf("-->", comment + 4);
      kept += text.slice(from, comment);
      from = end < 0 ? text.length : end + 3;
      continue;
    }
    const same = byLength.get(run.length)!;
    let at = next.get(run.length) ?? 0;
    while (at < same.length && same[at] <= index) at++;
    next.set(run.length, at);
    if (at === same.length) {
      kept += text.slice(from, run.at + run.length);
      from = run.at + run.length;
      continue;
    }
    const close = runs[same[at]];
    kept += text.slice(from, run.at);
    from = close.at + close.length;
  }
  return kept + text.slice(from);
}

// The issues a description closes with a keyword ("Closes #12"); plain mentions don't count.
export function closingRefs(body: string | undefined, repo: string): IssueRef[] {
  const found = new Map<string, IssueRef>();
  for (const match of prose(body ?? "", false).matchAll(CLOSING)) {
    const ref = { repo: match[1] ?? match[3] ?? repo, number: Number(match[2] ?? match[4]) };
    found.set(refKey(ref), ref);
  }
  return [...found.values()];
}

// GitLab's closing pattern as it comes, which a self-managed one may change: "Closes #12, app#13 and group/app#14", or links.
const GITLAB_REF = String.raw`(?:https?://[^\s>]{1,300}(?<![?!.,:)])|(?<![\w/#&.-])(?:[\w.-]+(?:/[\w.-]+)*)?#\d+(?![\w-]))`;
const GITLAB_CLOSING = new RegExp(
  String.raw`\b(?:[Cc]los(?:e[sd]?|ing)|[Ff]ix(?:e[sd]|ing)?|[Rr]esolv(?:e[sd]?|ing)|[Ii]mplement(?:s|ed|ing)?):? +((?:(?:issues? +)?${GITLAB_REF}(?: *,? +and +| *,? *)?)+)`,
  "g",
);

// The same on GitLab, where a name alone is a project beside this one. Links to another site are left out.
export function gitLabClosingRefs(body: string | undefined, repo: string): IssueRef[] {
  const { host, path } = repoPlace(repo);
  const found = new Map<string, IssueRef>();
  const add = (project: string, number: string) => {
    const ref = { repo: repoOf({ host, path: project }), number: Number(number) };
    found.set(refKey(ref), ref);
  };
  // GitLab also quotes between lines of >>>.
  for (const [, refs] of prose(body ?? "", true).matchAll(GITLAB_CLOSING)) {
    for (const [ref] of refs.matchAll(new RegExp(GITLAB_REF, "g"))) {
      const link = /^https?:\/\/([^/:]+)(?::\d+)?\/([\w./-]+?)(?:\/-)?\/(?:issues|work_items)\/(\d+)(?![\w/])/.exec(ref);
      if (link && link[1].toLowerCase() === host) add(link[2], link[3]);
      const [project, number] = ref.split("#");
      if (!/^https?:/.test(ref)) add(!project ? path : project.includes("/") ? project : `${path.slice(0, path.lastIndexOf("/"))}/${project}`, number);
    }
  }
  return [...found.values()];
}

export const refKey = (ref: IssueRef) => itemKey(ref.repo, ref.number);

// What says which issues a PR closes, as "owner/name#number": a link its provider keeps, and its description's keywords.
export interface LinkedPr {
  linked: string[];
  closing: string[];
}

// The issue for PRs listed bottom first, strongest evidence first: what its provider links, then a closing keyword in a
// description. GitHub links only PRs into the default branch, so a stack's upper PRs need their descriptions read. A plain
// mention ("follow-up to #12", "see #12") says nothing about resolving it, so it doesn't count. `isIssue` says whether a
// reference is an issue that counts, which rules out PRs and closed issues.
export function issueFor(prs: LinkedPr[], isIssue: (key: string) => boolean): string | undefined {
  for (const pr of prs) {
    const linked = pr.linked.find(isIssue);
    if (linked) return linked;
  }
  for (const pr of prs) {
    const closing = pr.closing.find(isIssue);
    if (closing) return closing;
  }
  return undefined;
}

// The issues my PRs' descriptions close to look up, at most `max`: my PRs themselves and what GitHub links are known.
type Node = { number: number; repository: { nameWithOwner: string } };
const nodeKey = (node: Node) => itemKey(node.repository.nameWithOwner, node.number);

export function toLookUp(prs: (Node & { body?: string; closingIssuesReferences: { nodes: Node[] } })[], max = 100): IssueRef[] {
  const known = new Set(prs.flatMap((pr) => [pr, ...pr.closingIssuesReferences.nodes].map(nodeKey)));
  const wanted = new Map<string, IssueRef>();
  for (const pr of prs) for (const ref of closingRefs(pr.body, pr.repository.nameWithOwner)) if (!known.has(refKey(ref))) wanted.set(refKey(ref), ref);
  return [...wanted.values()].slice(0, max);
}

// The issues my merged PRs close that History doesn't know closed, at most `max`, to ask whether they're still open
// [ATT-24]. My merged PRs themselves are known to be PRs.
export function mergedToLookUp(merged: { number: number; body?: string; repository: { nameWithOwner: string }; closingIssuesReferences: { nodes: Node[] } }[], closed: Node[], max = 100): IssueRef[] {
  const known = new Set([...merged, ...closed].map(nodeKey));
  const wanted = new Map<string, IssueRef>();
  for (const pr of merged) {
    const linked = pr.closingIssuesReferences.nodes.map((node) => ({ repo: node.repository.nameWithOwner, number: node.number }));
    for (const ref of [...linked, ...closingRefs(pr.body, pr.repository.nameWithOwner)]) if (!known.has(refKey(ref))) wanted.set(refKey(ref), ref);
  }
  return [...wanted.values()].slice(0, max);
}
