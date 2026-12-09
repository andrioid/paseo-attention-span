import type { AttentionConfig, SessionKind } from "./config";
import { sameName } from "./names";

// The agent providers a session can start with, and the agent config chosen from them [SES-01, SES-06].

// A provider that is ready and enabled on the host, with the model a session gets when nothing names one.
export interface ReadyProvider {
  provider: string;
  label: string;
  defaultModel?: string;
  defaultModeId?: string;
}

// The parts of Paseo's provider snapshot entry this needs.
interface SnapshotEntry {
  provider: string;
  status: string;
  enabled: boolean;
  label?: string;
  models?: { id: string; isDefault?: boolean }[];
  defaultModeId?: string | null;
}

export function readyProviders(entries: SnapshotEntry[]): ReadyProvider[] {
  return entries
    .filter((entry) => entry.status === "ready" && entry.enabled)
    .map((entry) => ({
      provider: entry.provider,
      label: entry.label ?? entry.provider,
      defaultModel: (entry.models ?? []).find((model) => model.isDefault)?.id ?? entry.models?.[0]?.id,
      defaultModeId: entry.defaultModeId ?? undefined,
    }));
}

// The parts of a Paseo agent profile this needs.
interface Profile {
  id: string;
  name: string;
  provider: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  featureValues?: Record<string, unknown> | null;
  // The provider's settings, such as fast mode; Paseo 0.20 keeps them here rather than in `featureValues`.
  options?: Record<string, unknown>;
  // Paseo gives it to an agent only as it's created, and leaves that to whoever creates it [SES-01].
  systemPrompt?: string;
}

export interface ChosenAgent<P extends Profile> {
  label: string;
  agent: { provider: string; modeId?: P["modeId"]; thinkingOptionId?: P["thinkingOptionId"]; featureValues?: P["featureValues"]; options?: Record<string, unknown>; systemPrompt?: string };
}

const NO_PROVIDER = "No agent provider is ready on this host.";

// What Settings offers sessions: Paseo's agent profiles, and what Paseo's default is now [SES-01, SES-06].
export interface AgentChoices {
  profiles: Pick<Profile, "id" | "name">[];
  paseoDefault: string;
  // The provider and model it is, like "Claude, opus"; null with no provider ready.
  paseoAgent: string | null;
}

// The roles Settings picks a profile for: reviews, and every other session [SES-01].
export const PROFILE_ROLES = ["review", "default"] as const;
export type ProfileRole = (typeof PROFILE_ROLES)[number];

// The profile config.json names, by its id or its name; undefined when it names none or that profile is gone.
export function namedProfile<P extends Pick<Profile, "id" | "name">>(profiles: P[], named: string | undefined): P | undefined {
  return named ? profiles.find((profile) => profile.id === named || sameName(profile.name, named)) : undefined;
}

// The profile config.json gives a session type, else the one every other session uses [SES-01, SES-06].
export function configuredProfile<P extends Pick<Profile, "id" | "name">>(profiles: P[], chosen: AttentionConfig["profiles"], kind: SessionKind): P | undefined {
  return namedProfile(profiles, chosen[kind]) ?? namedProfile(profiles, chosen.default);
}

// What a role's sessions use, named, and the profile config.json names for it if that's gone. Reviews without their own
// use what every other session does [SES-01, SES-06].
export function roleUses(choices: AgentChoices, chosen: AttentionConfig["profiles"], role: ProfileRole): { uses: string; gone: string | null } {
  const named = chosen[role];
  const own = namedProfile(choices.profiles, named);
  const gone = named && !own ? named : null;
  if (own) return { uses: `the ${own.name} profile`, gone };
  return { uses: role === "review" ? roleUses(choices, chosen, "default").uses : choices.paseoDefault, gone };
}

// What a session with no profile starts with, named: the first ready provider that has a model, and that model [SES-06].
export function paseoDefault(providers: ReadyProvider[]): string {
  return `Paseo default (${paseoAgent(providers) ?? "no provider ready"})`;
}

// The provider and model a session with no profile starts with, like "Claude, opus"; null with no provider ready.
export function paseoAgent(providers: ReadyProvider[]): string | null {
  const fallback = providers.find((entry) => entry.defaultModel);
  return fallback ? `${fallback.label}, ${fallback.defaultModel}` : null;
}

// The profile with its provider's default model when it names none; without a profile, the first ready provider that has a model.
export function chooseAgent<P extends Profile>(profile: P | undefined, providers: ReadyProvider[]): ChosenAgent<P> {
  if (profile) {
    const model = profile.model ?? providers.find((entry) => entry.provider === profile.provider)?.defaultModel;
    return {
      label: profile.name,
      agent: {
        provider: model ? `${profile.provider}/${model}` : profile.provider,
        modeId: profile.modeId,
        thinkingOptionId: profile.thinkingOptionId,
        featureValues: profile.featureValues,
        options: profile.options,
        systemPrompt: profile.systemPrompt,
      },
    };
  }
  const fallback = providers.find((entry) => entry.defaultModel);
  if (!fallback) throw new Error(NO_PROVIDER);
  return {
    label: paseoDefault(providers),
    agent: { provider: `${fallback.provider}/${fallback.defaultModel}`, modeId: fallback.defaultModeId },
  };
}
