import { describe, expect, it } from "vitest";
import { AttentionConfig } from "./config";
import { applyTemplateAgent, sessionTemplate, templateAgentLabel, templateWorkspace, withLand } from "./session-templates";

const providers = [
  { provider: "claude", label: "Claude", defaultModel: "sonnet" },
  { provider: "codex", label: "Codex", defaultModel: "gpt-5" },
];

describe("session templates", () => {
  it("SES-12: a type's template goes over the default one, field by field, except the prompt", () => {
    const config = AttentionConfig.parse({ sessions: { default: { provider: "claude", thinking: "high", ask: true, prompt: "p" }, address: { model: "opus", ask: false } } });
    expect(sessionTemplate(config, "address")).toEqual({ provider: "claude", thinking: "high", model: "opus", ask: false });
    expect(sessionTemplate(config, "review")).toEqual({ provider: "claude", thinking: "high", ask: true });
    expect(sessionTemplate(AttentionConfig.parse({}), "fix")).toEqual({});
    // Nor the default's per-forge prompts.
    const forges = AttentionConfig.parse({ sessions: { default: { github: { prompt: "g" }, bitbucket: { prompt: "b" }, jira: { prompt: "j" } } } });
    expect(sessionTemplate(forges, "start")).toEqual({});
  });

  it("SES-12: my own PRs start on their branch's workspace and others' in a new worktree, unless the template says", () => {
    expect(templateWorkspace({}, "address")).toBe("branch");
    expect(templateWorkspace({}, "fix")).toBe("branch");
    expect(templateWorkspace({}, "review")).toBe("new");
    expect(templateWorkspace({ workspace: "new" }, "address")).toBe("new");
    expect(templateWorkspace({ workspace: "branch" }, "review")).toBe("branch");
  });

  it("SES-12, SES-06: the template's model, mode and thinking go over the profile's agent", () => {
    const base = { provider: "claude/sonnet", modeId: "default", thinkingOptionId: "low", featureValues: { fast: true } };
    expect(applyTemplateAgent(base, {}, providers)).toEqual(base);
    expect(applyTemplateAgent(base, { model: "opus", thinking: "high" }, providers)).toEqual({ provider: "claude/opus", modeId: "default", thinkingOptionId: "high", featureValues: { fast: true } });
    // Another provider: the profile's mode, thinking and features belong to the old one; its default model when none is named.
    expect(applyTemplateAgent(base, { provider: "codex" }, providers)).toEqual({ provider: "codex/gpt-5", modeId: undefined, thinkingOptionId: undefined, featureValues: undefined });
    expect(applyTemplateAgent({ provider: "claude" }, { provider: "claude", mode: "plan" }, providers)).toMatchObject({ provider: "claude/sonnet", modeId: "plan" });
  });

  it("SES-12: the options sheet names the template's agent", () => {
    expect(templateAgentLabel({ provider: "claude", model: "opus", mode: "plan", thinking: "high" })).toBe("Template (claude/opus, plan, high)");
    expect(templateAgentLabel({ skills: ["x"] })).toBeUndefined();
  });

  it("SES-13: Merge with agent goes first wherever Merge is offered, only with a land prompt for the forge", () => {
    const land = AttentionConfig.parse({ sessions: { land: { prompt: "/merge-pr {{number}}" } } });
    expect(withLand(["request_review", "merge"], land, "github")).toEqual(["land", "request_review", "merge"]);
    expect(withLand(["update"], land, "github")).toEqual(["update"]);
    expect(withLand(["merge"], AttentionConfig.parse({}), "github")).toEqual(["merge"]);
    expect(withLand(["merge"], AttentionConfig.parse({ sessions: { land: { bitbucket: { prompt: "x" } } } }), "github")).toEqual(["merge"]);
    expect(templateWorkspace({}, "land")).toBe("branch");
  });
});
