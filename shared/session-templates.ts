import type { Forge } from "./attention";
import type { AttentionConfig, SessionKind, SessionTemplate, SessionWorkspace } from "./config";
import type { ReadyProvider } from "./providers";

// A session type's template, over the "default" one [SES-01]. The prompt is the type's own: a default prompt would fit no type.
export function sessionTemplate(config: Pick<AttentionConfig, "sessions">, kind: SessionKind): SessionTemplate {
  const { prompt: _prompt, github: _github, bitbucket: _bitbucket, jira: _jira, ...shared } = config.sessions.default ?? {};
  const own = config.sessions[kind] ?? {};
  const defined = (template: SessionTemplate) => Object.fromEntries(Object.entries(template).filter(([, value]) => value !== undefined));
  return { ...defined(shared), ...defined(own) };
}

// The template's prompt for the PR's forge, if it sets one [SES-04].
export function templatePrompt(template: SessionTemplate, forge: Forge): string | undefined {
  return template[forge]?.prompt ?? template.prompt;
}

// Merge with agent, first wherever Merge is offered, once a `land` template gives a prompt for the forge [SES-13]. On
// Bitbucket, where Attention Span never merges, it is the one way to.
export function withLand<A extends string>(actions: A[], config: Pick<AttentionConfig, "sessions">, forge: Forge): (A | "land")[] {
  return actions.includes("merge" as A) && templatePrompt(sessionTemplate(config, "land"), forge) ? ["land", ...actions] : actions;
}

// My own PRs are worked on where their branch already is; someone else's, and an issue, in a new worktree [SES-05].
const OWN_BRANCH: ReadonlySet<SessionKind> = new Set(["address", "fix", "land"]);

export function templateWorkspace(template: SessionTemplate, kind: SessionKind): SessionWorkspace {
  return template.workspace ?? (OWN_BRANCH.has(kind) ? "branch" : "new");
}

// The line that names the skills to use, empty without any.
export function skillsLine(skills: string[] | undefined): string {
  const names = (skills ?? []).map((name) => name.trim().replace(/^[/$]/, "")).filter(Boolean);
  if (names.length === 0) return "";
  return names.length === 1 ? `Use the ${names[0]} skill for this.` : `Use these skills for this: ${names.join(", ")}.`;
}

export interface TemplateAgent {
  provider: string;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  featureValues?: Record<string, unknown> | null;
}

export interface AgentChoice {
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
}

// The template's agent over the profile's (or Paseo's default) [SES-01, SES-06]. A template naming another provider drops
// the profile's mode, thinking and features, which belong to that provider; a provider without a model gets its default.
export function applyTemplateAgent(base: TemplateAgent, template: SessionTemplate, providers: ReadyProvider[]): AgentChoice {
  const baseProvider = base.provider.split("/")[0];
  const provider = template.provider ?? baseProvider;
  const switched = provider !== baseProvider;
  const same = { provider: base.provider, modeId: base.modeId ?? undefined, thinkingOptionId: base.thinkingOptionId ?? undefined, featureValues: base.featureValues ?? undefined };
  if (!template.provider && !template.model && !template.mode && !template.thinking) return same;
  const baseModel = switched ? undefined : base.provider.split("/").slice(1).join("/") || undefined;
  const model = template.model ?? baseModel ?? providers.find((entry) => entry.provider === provider)?.defaultModel;
  return {
    provider: model ? `${provider}/${model}` : provider,
    modeId: template.mode ?? (switched ? undefined : same.modeId),
    thinkingOptionId: template.thinking ?? (switched ? undefined : same.thinkingOptionId),
    featureValues: switched ? undefined : same.featureValues,
  };
}

// What the options sheet calls the template's agent, or nothing when it sets none.
export function templateAgentLabel(template: SessionTemplate): string | undefined {
  const parts = [template.provider && template.model ? `${template.provider}/${template.model}` : (template.provider ?? template.model), template.mode, template.thinking].filter(Boolean);
  return parts.length ? `Template (${parts.join(", ")})` : undefined;
}
