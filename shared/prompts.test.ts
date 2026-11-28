import { describe, expect, it } from "vitest";
import { checkoutPr } from "./attention";
import { AttentionConfig } from "./config";
import { renderPrompt } from "./prompts";

const config = AttentionConfig.parse({});
const target = { kind: "pr" as const, repo: "o/r", number: 7, title: "T", url: "https://x/7", headRefName: "feature", baseRefName: "main", stack: [{ number: 7, head: "feature", base: "main" }, { number: 8, head: "next", base: "feature" }] };

describe("prompts", () => {
  it("SES-04: fills a built-in template with the item, its stack and the fetched context", () => {
    const prompt = renderPrompt("fix", target, "Failing: lint", config);
    expect(prompt).toContain("o/r#7");
    expect(prompt).toContain("Failing: lint");
    expect(prompt).not.toContain("{{");
  });

  it("SRC-04, SES-04: a Jira issue's start names it by its key and leaves the issue on Jira alone", () => {
    const jira = { forge: "jira" as const, kind: "issue" as const, repo: "PROJ", number: 12, title: "T", url: "https://acme.atlassian.net/browse/PROJ-12" };
    const prompt = renderPrompt("start", jira, "Description:\nfix it", config);
    expect(prompt).toContain('Jira issue PROJ-12 "T"');
    expect(prompt).toContain("Description:\nfix it");
    expect(prompt).toContain("Don't comment on, assign, transition or edit the issue on Jira.");
    expect(prompt).not.toContain("{{");
    // My own prompt for Jira goes as I wrote it.
    const mine = AttentionConfig.parse({ sessions: { start: { jira: { prompt: "/pick-up {{key}}" } } } });
    expect(renderPrompt("start", jira, "", mine)).toBe("/pick-up PROJ-12");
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

  it("SAFE-02: a Bitbucket session is told to change nothing there, and to say Bitbucket where the built-in words say GitHub", () => {
    const bitbucket = { ...target, forge: "bitbucket" as const };
    for (const kind of ["review", "address", "fix"] as const) {
      const prompt = renderPrompt(kind, bitbucket, "", config);
      expect(prompt).not.toContain("GitHub");
      expect(prompt).toContain("never changes: don't comment, approve, request changes, merge or decline there");
    }
    expect(renderPrompt("review", target, "", config)).not.toContain("Bitbucket");
  });

  it("SAFE-02: a Bitbucket session is told to change nothing there even when config.json replaces its prompt", () => {
    const bitbucket = { ...target, forge: "bitbucket" as const };
    const custom = AttentionConfig.parse({ prompts: { address: "Address {{repo}}#{{number}}" }, sessions: { fix: { prompt: "Fix {{number}}" } } });
    for (const kind of ["address", "fix"] as const) expect(renderPrompt(kind, bitbucket, "", custom)).toContain("never changes: don't comment, approve, request changes, merge or decline there");
    expect(renderPrompt("address", target, "", custom)).toBe("Address o/r#7");
  });

  it("SES-13: a land prompt on Bitbucket isn't told to leave Bitbucket alone, since merging is what I asked of it", () => {
    const land = AttentionConfig.parse({ sessions: { land: { prompt: "Merge {{number}} with the merge-pr skill" } } });
    expect(renderPrompt("land", { ...target, forge: "bitbucket" as const }, "", land)).toBe("Merge 7 with the merge-pr skill");
  });

  it("SAFE-02, SES-12: a prompt that is a slash command goes as written, with no line or skills added to its arguments", () => {
    const command = AttentionConfig.parse({ sessions: { address: { prompt: "/review-feedback {{number}}", skills: ["x"] } } });
    expect(renderPrompt("address", { ...target, forge: "bitbucket" as const }, "ctx", command)).toBe("/review-feedback 7");
  });

  it("SES-12: a session template's prompt, for its forge first, goes ahead of the old per-type one", () => {
    const custom = AttentionConfig.parse({
      prompts: { address: "old" },
      sessions: { default: { prompt: "not for every type" }, address: { prompt: "Address {{number}}", bitbucket: { prompt: "On Bitbucket {{number}}" } } },
    });
    expect(renderPrompt("address", target, "", custom)).toBe("Address 7");
    expect(renderPrompt("address", { ...target, forge: "bitbucket" as const }, "", custom)).toMatch(/^On Bitbucket 7\n\n/);
    expect(renderPrompt("fix", target, "", custom)).toContain("are failing");
  });

  it("SES-12: a template's skills are named where {{skills}} is, else after the prompt", () => {
    const after = AttentionConfig.parse({ sessions: { default: { skills: ["/review-feedback"] }, address: { prompt: "Address {{number}}" } } });
    expect(renderPrompt("address", target, "", after)).toBe("Address 7\n\nUse the review-feedback skill for this.");
    const placed = AttentionConfig.parse({ sessions: { address: { prompt: "{{skills}} Then address {{number}}", skills: ["a", "b"] } } });
    expect(renderPrompt("address", target, "", placed)).toBe("Use these skills for this: a, b. Then address 7");
    expect(renderPrompt("address", target, "", config)).not.toContain("skill");
  });
});
