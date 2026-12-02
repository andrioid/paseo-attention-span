import { describe, expect, it } from "vitest";
import { closingRefs, describedNames, gitLabClosingRefs, issueFor, mergedToLookUp, refKey, toLookUp } from "./references";

const REPO = "acme/shop";
const keys = (refs: { repo: string; number: number }[]) => refs.map((ref) => `${ref.repo}#${ref.number}`);

describe("references", () => {
  it("ATT-03: finds closing keywords, in this repo or another, and links to issues", () => {
    expect(keys(closingRefs("Closes #12. fixes: acme/web#3\nResolved https://github.com/acme/api/issues/7", REPO))).toEqual(["acme/shop#12", "acme/web#3", "acme/api#7"]);
    expect(keys(closingRefs("For #12, see #13", REPO))).toEqual([]);
    // As GitHub reads them: a negation doesn't stop the keyword.
    expect(keys(closingRefs("This doesn't fix #12", REPO))).toEqual(["acme/shop#12"]);
  });

  it("ATT-03: finds closing keywords, but not in code, quotes, template comments, links to PRs or anchors", () => {
    const body = "Closes #12.\n\n> Fixes #1\n\n<!-- Closes #2 -->\n`Fixes #3`\n```\nFixes #4\n```\nFixes https://github.com/acme/shop/pull/5, fixes x.html#6, fixes a&#7;";
    expect(keys(closingRefs(body, REPO))).toEqual(["acme/shop#12"]);
  });

  it("ATT-03: finds closing keywords past indented code, inline code over lines, a quote of a quote, and a long description", () => {
    const body = "Example:\n\n    Fixes #1\n\n``Fixes #2 ` and\nFixes #3``\n>>> Fixes #4\nCloses #12";
    expect(keys(closingRefs(body, REPO))).toEqual(["acme/shop#12"]);
    expect(keys(closingRefs(`${"\n".repeat(65_000)}Closes #13`, REPO))).toEqual(["acme/shop#13"]);
    // GitLab's quote between lines of >>> isn't GitHub's or Bitbucket's: there it's an empty quote of a quote.
    expect([describedNames(">>>\nOPS-88\n>>>\nFor OPS-87", true), describedNames(">>>\nOPS-88\n>>>\nFor OPS-87")]).toEqual([["OPS-87"], ["OPS-88", "OPS-87"]]);
    expect(keys(closingRefs(">>>\n\nCloses #14\n>>>", REPO))).toEqual(["acme/shop#14"]);
    expect(keys(gitLabClosingRefs(`${"x\n".repeat(100_000)}Closes #9`, "gitlab.com/group/app"))).toEqual(["gitlab.com/group/app#9"]);
  });

  it.each<[string, string[]]>([
    ["Closes #12", ["group/sub/app#12"]],
    ["closing: #1. Fixed #2. Resolving #3. Implements #4, implementing #5", ["group/sub/app#1", "group/sub/app#2", "group/sub/app#3", "group/sub/app#4", "group/sub/app#5"]],
    ["Closes #4, #6 and group/web#7. Not #8", ["group/sub/app#4", "group/sub/app#6", "group/web#7"]],
    ["Closes issue web#3", ["group/sub/web#3"]],
    ["Fixes https://git.example.com/group/app/-/issues/7, resolves https://git.example.com:8443/a/b/c/-/work_items/8#note_1", ["group/app#7", "a/b/c#8"]],
    ["Closes https://gitlab.com/group/app/-/issues/7 and https://git.example.com/group/app/-/merge_requests/9", []],
    ["For #1, see #2, implement it. CLOSES #3, Closes !4, Closes group/app!5, Closes #6x", []],
    ["> Fixes #1\n\n>>>\nCloses #2\n>>>\n<!-- Closes #3 -->\n`Fixes #4`\n```\nFixes #5\n```\nFixes x.html#6x\nFixes #7", ["group/sub/app#7"]],
  ])("ATT-03: on GitLab, %j closes %j", (body, closes) => {
    const host = "git.example.com";
    expect(keys(gitLabClosingRefs(body, `${host}/group/sub/app`))).toEqual(closes.map((key) => `${host}/${key}`));
  });

  it.each<[string, string, string[]]>([
    ["names", "Jira: OPS-87", ["OPS-87"]],
    ["links to", "See https://acme.atlassian.net/browse/OPS-87 for why.", ["OPS-87"]],
    ["names past indented code naming another", "Example:\n\n    OPS-88\n\nFor OPS-87", ["OPS-87"]],
    ["names past a quote naming another", "> OPS-88\nFor OPS-87", ["OPS-87"]],
    ["names past inline code naming another", "Run ``OPS-88 `x` here`` or `a\nOPS-88` first.\nFor OPS-87", ["OPS-87"]],
    ["names past fenced code with what looks like a comment", "```html\n<!-- OPS-88\n```OPS-88\n```\nFor OPS-87", ["OPS-87"]],
    ["names past a comment mark in inline code", "The token `<!--` opens a comment.\n\nFor OPS-87 <!-- OPS-88 -->", ["OPS-87"]],
    ["names after a quote of a quote", ">>> OPS-88 said\nFor OPS-87", ["OPS-87"]],
    ["only names in code, quotes or template comments", "`OPS-87`\n\n```\nOPS-87\n```\n> OPS-87\n<!-- OPS-87 -->", []],
    ["only names cut short where it's long", `${"x ".repeat(32_765)}OPS-871`, []],
  ])("ATT-03: a description that %s is about the issues kept apart from the code it names there", (_what, body, names) => {
    expect(describedNames(body)).toEqual(names);
  });

  it("ATT-03: prefers what GitHub links, then a closing keyword anywhere in the stack", () => {
    const open = (key: string) => ["acme/shop#1", "acme/shop#2", "acme/shop#3", "acme/shop#4"].includes(key);
    const pr = (body: string, linked: string[] = []) => ({ linked, closing: closingRefs(body, REPO).map(refKey) });
    expect(issueFor([pr("for #1"), pr("Closes #2", ["acme/shop#3"])], open)).toBe("acme/shop#3");
    expect(issueFor([pr("for #1"), pr("Closes #2")], open)).toBe("acme/shop#2");
    // A PR or closed issue doesn't count, so the open issue it closes does.
    expect(issueFor([pr("Closes #9, fixes #1")], open)).toBe("acme/shop#1");
  });

  it("ATT-03: a plain mention isn't the issue a PR works on", () => {
    const open = (key: string) => key === "acme/shop#1";
    const pr = (body: string) => ({ linked: [], closing: closingRefs(body, REPO).map(refKey) });
    for (const body of ["Part 1 of #1", "Follow-up to #1", "See #1 for context", "Unrelated to #1"]) expect(issueFor([pr(body), pr("")], open)).toBeUndefined();
  });

  it("ATT-03: looks up only issues a description closes that aren't my PRs or linked already", () => {
    const node = (number: number, body?: string, linked: number[] = []) => ({
      number,
      body,
      repository: { nameWithOwner: REPO },
      closingIssuesReferences: { nodes: linked.map((n) => ({ number: n, repository: { nameWithOwner: REPO } })) },
    });
    expect(keys(toLookUp([node(10, "for #5, closes #11"), node(11, "Closes #2, fixes #1", [2]), node(12)]))).toEqual(["acme/shop#1"]);
    expect(toLookUp([node(10, "Fixes #1, fixes #2, fixes #3")], 2)).toHaveLength(2);
  });

  it("ATT-24: looks up the issues my merged PRs close or GitHub links, not ones they only mention, my PRs or closed issues History knows", () => {
    const merged = (number: number, body: string, linked: number[] = []) => ({
      number,
      body,
      repository: { nameWithOwner: REPO },
      closingIssuesReferences: { nodes: linked.map((n) => ({ number: n, repository: { nameWithOwner: REPO } })) },
    });
    const closed = [{ number: 4, repository: { nameWithOwner: REPO } }];
    expect(keys(mergedToLookUp([merged(10, "Closes #1, see #2", [3]), merged(11, "Fixes #4, fixes #10, follow-up to #5")], closed))).toEqual(["acme/shop#3", "acme/shop#1"]);
  });
});
