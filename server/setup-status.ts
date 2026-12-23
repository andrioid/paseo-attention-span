import { AttentionConfig, type Coverage, coverageOf, FIELD_ROLES, nextUpMode } from "../shared/config";
import { PROVIDERS } from "../shared/identity";
import type { Chosen, ConfigStatus, SetupStatus } from "../shared/setup";
import type { Store } from "./store";

// What the setup checklist and settings' hosts need [SET-01, SRC-07]. Asked only when Attention Span can't load or Settings opens.
export async function setupStatus(store: Pick<Store, "loadConfig">, hosts: () => Promise<Omit<SetupStatus, "config">>): Promise<SetupStatus> {
  const [found, config] = await Promise.all([hosts(), configStatus(store)]);
  return { ...found, config };
}

const chosen = ({ orgs, repos, nextUp }: Coverage): Chosen => ({
  orgs,
  repos,
  nextUp: { mine: nextUp.mine, orgs: nextUp.orgs, repos: nextUp.repos, mode: nextUpMode({ nextUp }) },
  fields: Object.fromEntries(FIELD_ROLES.flatMap((role) => (nextUp[role] === undefined ? [] : [[role, nextUp[role]?.field ?? null]]))),
});

export async function configStatus(store: Pick<Store, "loadConfig">): Promise<ConfigStatus> {
  const status = (config: AttentionConfig, error: string | null = null): ConfigStatus => ({
    error,
    ...chosen(coverageOf(config, "github")),
    ...Object.fromEntries(PROVIDERS.filter((provider) => provider !== "github").map((provider) => [provider, chosen(coverageOf(config, provider))])),
    followThreads: config.followThreads,
    onlyQuestionsWait: config.onlyQuestionsWait,
    profiles: config.profiles,
    codeRepos: config.codeRepos,
  });
  return store.loadConfig().then(status, (error: Error) => status(AttentionConfig.parse({}), error.message));
}
