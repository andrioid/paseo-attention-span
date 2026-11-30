// Which issue a PR or stack works on, from what GitHub links and what its descriptions say [ATT-03, HIS-01].

import { itemKey } from "../shared/identity";

export interface IssueRef {
  repo: string;
  number: number;
}

// "#12", "acme/shop#12" or a link to an issue; links to PRs are left out.
const REF = String.raw`(?:https://github\.com/([\w.-]+/[\w.-]+)/issues/(\d+)|(?<![\w/#&])(?:([\w.-]+/[\w.-]+))?#(\d+))(?![\w-])`;
// GitHub's closing keywords [docs: linking a pull request to an issue].
const CLOSING = new RegExp(String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+${REF}`, "gi");

// What counts as said: not code, quoted replies or template comments.
function prose(body: string): string {
  return body
    .replace(/\r/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*(```|~~~)[\s\S]*?^\s*\1.*$/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/^\s*>.*$/gm, "");
}

// The issues a description closes with a keyword ("Closes #12"); plain mentions don't count.
export function closingRefs(body: string | undefined, repo: string): IssueRef[] {
  const found = new Map<string, IssueRef>();
  for (const match of prose(body ?? "").matchAll(CLOSING)) {
    const ref = { repo: match[1] ?? match[3] ?? repo, number: Number(match[2] ?? match[4]) };
    found.set(refKey(ref), ref);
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
