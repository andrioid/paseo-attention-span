import { FIELD_ROLES } from "../shared/config";
import type { ConfigStatus, SetupStatus } from "../shared/setup";
import type { Store } from "./store";

// What the setup checklist and settings' hosts need [SET-01, SRC-07]. Asked only when Attention Span can't load or Settings opens.
export async function setupStatus(store: Pick<Store, "loadConfig">, hosts: () => Promise<Omit<SetupStatus, "config">>): Promise<SetupStatus> {
  const [found, config] = await Promise.all([hosts(), configStatus(store)]);
  return { ...found, config };
}

export async function configStatus(store: Pick<Store, "loadConfig">): Promise<ConfigStatus> {
  try {
    const { orgs, repos, nextUp, followThreads, onlyQuestionsWait } = await store.loadConfig();
    const fields = Object.fromEntries(FIELD_ROLES.flatMap((role) => (nextUp[role] === undefined ? [] : [[role, nextUp[role]?.field ?? null]])));
    return { error: null, orgs, repos, nextUp: { mine: nextUp.mine, orgs: nextUp.orgs, repos: nextUp.repos }, fields, followThreads, onlyQuestionsWait };
  } catch (error) {
    return { error: (error as Error).message, orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: [] }, fields: {}, followThreads: false, onlyQuestionsWait: false };
  }
}
