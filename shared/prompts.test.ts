import { describe, expect, it } from "vitest";
import { checkoutPr } from "./attention";
import { AttentionConfig, SessionKind } from "./config";
import { renderPrompt } from "./prompts";

const config = AttentionConfig.parse({});
const target = {
  kind: "pr" as const,
  repo: "o/r",
  number: 7,
  title: "T",
  url: "https://x/7",
  headRefName: "feature",
  baseRefName: "main",
  stack: [
    { number: 7, head: "feature", base: "main" },
    { number: 8, head: "next", base: "feature" },
  ],
};

describe("prompts", () => {
  it("SES-04: fills a built-in template with the item, its stack and the fetched context", () => {
    const prompt = renderPrompt("fix", target, "Failing: lint", config);
    expect(prompt).toContain("o/r#7");
    expect(prompt).toContain("Failing: lint");
    expect(prompt).not.toContain("{{");
  });

  it("UPS-05, UPS-06: a rebase pushes a clean result itself, and after resolving conflicts only when I reply push", () => {
    const prompt = renderPrompt("rebase", target, "", config);
    expect(prompt).toContain("#7 → #8");
    expect(prompt).toMatch(/no conflicts, push .*--force-with-lease/);
    expect(prompt).toContain('reply "push"');
  });

  it("SAFE-01: review and address never post to GitHub, and address doesn't push", () => {
    expect(renderPrompt("review", target, "", config)).toContain("Do not post anything to GitHub.");
    const address = renderPrompt("address", target, "", config);
    expect(address).toContain("Do not reply on GitHub.");
    expect(address).toContain("Commit, but don't push.");
  });

  it("ATT-04: review of a stack checks out its top and reviews only the PRs asking for it; Rebase lists only my branches", () => {
    const mixed = { ...target, stack: [{ number: 6, head: "theirs", base: "main", review: true as const }, ...target.stack] };
    expect(renderPrompt("review", mixed, "", config)).toContain("Review the pull requests #6 in o/r, part of the stack #6 → #7 → #8");
    expect(renderPrompt("rebase", mixed, "", config)).toContain("Stack, bottom first: #7 → #8");
    expect(checkoutPr("review", mixed)).toEqual({ number: 8, head: "next" });
    expect(checkoutPr("rebase", mixed)).toEqual({ number: 7, head: "feature" });
    expect(checkoutPr("review", { ...target, stack: [target.stack[0]] })).toEqual({ number: 7, head: "feature" });
  });

  it("SES-04: a template in config.json replaces the built-in one", () => {
    const custom = AttentionConfig.parse({ prompts: { fix: "Fix {{repo}}#{{number}} on {{head}}: {{context}}" } });
    expect(renderPrompt("fix", target, "log", custom)).toBe("Fix o/r#7 on feature: log");
  });

  it("SES-04: every template from before still renders, and what it doesn't know stays as written", () => {
    const before = "{{repo}} {{number}} {{title}} {{url}} {{head}} {{base}} {{stack}} {{review}} {{context}} {{mine}}";
    for (const kind of SessionKind.options) {
      const custom = AttentionConfig.parse({ prompts: { [kind]: before } });
      expect(renderPrompt(kind, target, "log", custom), kind).toBe(`o/r 7 T https://x/7 ${kind === "review" ? "next" : "feature"} main #7 → #8 #7, #8 log {{mine}}`);
    }
  });

  it("SES-04: a template in config.json may use the provider's words", () => {
    const custom = AttentionConfig.parse({ prompts: { fix: "{{Change}} {{repo}}{{sigil}}{{number}}, {{aPr}} on {{provider}}: a {{change}} of many {{changes}}, or {{pr}}" } });
    expect(renderPrompt("fix", target, "", custom)).toBe("Pull request o/r#7, a PR on GitHub: a pull request of many pull requests, or PR");
  });

  it.each(["gitlab.com", "git.example.com"])("SES-04: the built-in templates speak of merge requests on %s, where that's what it has", (host) => {
    const repo = `${host}/group/sub/app`;
    const hosts = { [host]: { provider: "gitlab" as const, supports: [] } };
    const stack = target.stack.map((pr) => ({ ...pr, review: true as const }));
    for (const kind of SessionKind.options) {
      const issue = kind === "start";
      for (const of of [target, { ...target, stack: [] }, { ...target, stack }]) {
        const prompt = renderPrompt(kind, { ...of, repo, kind: issue ? "issue" : "pr" }, "", config, hosts);
        expect(prompt, kind).not.toMatch(/GitHub|pull request|\bPRs?\b|\{\{/i);
        if (issue) expect(prompt).toContain(`${repo}#7`);
        else expect(prompt).toMatch(/[Mm]erge requests? .*!7\b/);
        expect(prompt).not.toMatch(issue ? /!7/ : /#[78]\b/);
      }
    }
  });

  it("ATT-03: Start on a Jira issue asks for its key in the branch and the title, so what's made for it is linked; on GitHub's it doesn't", () => {
    const hosts = { "acme.atlassian.net": { provider: "jira" as const, supports: [] } };
    const jira = renderPrompt("start", { ...target, kind: "issue", repo: "acme.atlassian.net/OPS", number: 87, stack: [] }, "", config, hosts);
    expect(jira).toContain("Name the branch after OPS-87 (as in OPS-87-short-description), and begin the title of the pull or merge request with it");
    expect(renderPrompt("start", { ...target, kind: "issue", stack: [] }, "", config)).not.toMatch(/Name the branch/);
  });

  it("SES-04: no template is filled with GitHub's words for another host's target", () => {
    expect(() => renderPrompt("fix", { ...target, repo: "gitlab.com/group/app" }, "", config)).toThrow("Attention Span doesn't work with gitlab.com yet.");
  });

  describe("review asked for again", () => {
    const reviewed = { at: "2026-11-10T00:00:00Z", oid: "old" };
    const again = { ...target, stack: [{ number: 7, head: "feature", base: "main", review: true as const, reviewed }] };

    it("REV-02: the built-in Review focuses on what changed and asks how my earlier comments were taken up", () => {
      const prompt = renderPrompt("review", again, "Since: git diff old..new", config);
      expect(prompt).toContain("o/r#7");
      expect(prompt).toContain("what changed since your last review");
      expect(prompt).toContain("Your earlier comments, each: addressed, partly, or not");
      expect(prompt).toContain("Since: git diff old..new");
      expect(prompt).toContain("Do not post anything to GitHub.");
      expect(prompt).not.toContain("{{");
      expect(renderPrompt("review", { ...target, stack: [{ number: 7, head: "feature", base: "main", review: true }] }, "", config)).not.toContain("since your last review");
    });

    it("REV-02, SES-04: a review template in config.json still applies, and gets what changed as its context", () => {
      const custom = AttentionConfig.parse({ prompts: { review: "Look at {{repo}}#{{number}}. {{context}}" } });
      expect(renderPrompt("review", again, "since old", custom)).toBe("Look at o/r#7. since old");
    });

    it("REV-02, ATT-04: a stack asked again says so, and still reviews only the PRs asking for it", () => {
      const stack = { ...target, stack: [again.stack[0], { number: 8, head: "next", base: "feature", review: true as const, reviewed }] };
      expect(renderPrompt("review", stack, "", config)).toContain("You reviewed some of them before");
      const mixed = { ...target, stack: [again.stack[0], { number: 8, head: "next", base: "feature" }] };
      expect(renderPrompt("review", mixed, "", config)).toContain("Review only #7; the rest of the stack is context.");
    });
  });
});
