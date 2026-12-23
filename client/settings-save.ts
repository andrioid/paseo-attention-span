import type { QueryClient } from "@tanstack/react-query";
import { atTop, type FieldRole, type NextUpMode } from "../shared/config";
import type { HostRow } from "../shared/hosts";
import { chosenAt } from "../shared/hosts";
import { sameName } from "../shared/names";
import type { ProfileRole } from "../shared/providers";
import * as rpc from "../shared/rpc";
import type { Chosen, ConfigStatus, CoverageKind } from "../shared/setup";
import type { Calls } from "./calls";
import { VIEW_QUERY_KEY } from "./view-query";

// What Settings saves to config.json, and what it shows once saving's done [SRC-02, NXT-04, SES-01, FRESH-04].

export const COVERAGE_QUERY_KEY = ["attention-span", "coverage"] as const;
// What's asked of one host, so another's answer is never shown for it.
export const fieldsKey = (host: string) => ["attention-span", "issue-fields", host] as const;

// The plugin's requests Settings saves with.
export const SAVING_RPCS = {
  checkCoverage: rpc.checkCoverage,
  setCoverage: rpc.setCoverage,
  setNextUpSources: rpc.setNextUpSources,
  setNextUpFields: rpc.setNextUpFields,
  setFollowThreads: rpc.setFollowThreads,
  setOnlyQuestionsWait: rpc.setOnlyQuestionsWait,
  setProfile: rpc.setProfile,
  setNextUpMode: rpc.setNextUpMode,
  setCodeRepo: rpc.setCodeRepo,
};

// A host and what it runs.
export type At = Pick<HostRow, "host" | "provider">;

// Each save, on what Settings holds when it's made, so quick taps build on each other. One that fails throws, and nothing
// it would have changed shows.
export function settingsSaving(queryClient: QueryClient, calls: () => Calls<typeof SAVING_RPCS>) {
  const held = () => queryClient.getQueryData<ConfigStatus>(COVERAGE_QUERY_KEY)!;
  // Saving refreshes the lists on the daemon; settings read before it are cancelled, and the screen's view is read again
  // before saving ends, so neither shows what was there before [FRESH-04].
  async function write(next: Partial<ConfigStatus>, send: () => Promise<unknown>) {
    await queryClient.cancelQueries({ queryKey: COVERAGE_QUERY_KEY });
    await send();
    queryClient.setQueryData<ConfigStatus>(COVERAGE_QUERY_KEY, (before) => ({ ...(before ?? held()), ...next }));
    await queryClient.invalidateQueries({ queryKey: VIEW_QUERY_KEY });
  }

  // What's chosen at a host, saved as that host's.
  function at({ host, provider }: At) {
    const chosen = () => chosenAt({ provider, covers: true }, held()) as Chosen;
    const keep = async (next: Partial<Chosen>, send: () => Promise<unknown>) => {
      await write(atTop(provider) ? next : { [provider]: { ...chosen(), ...next } }, send);
      // Other orgs may have other fields.
      if (!next.fields) void queryClient.invalidateQueries({ queryKey: fieldsKey(host) });
    };
    const covers = (next: Pick<Chosen, "orgs" | "repos">) => keep(next, () => calls().setCoverage({ host, ...next }));
    const nextUp = (change: (now: Chosen["nextUp"]) => Chosen["nextUp"]) => {
      const next = change(chosen().nextUp);
      return keep({ nextUp: next }, () => calls().setNextUpSources({ host, ...next }));
    };
    const without = (names: string[], name: string) => names.filter((other) => other !== name);
    return {
      // What the lists cover there [SRC-02].
      addOrg: (name: string) => covers({ ...chosen(), orgs: [...chosen().orgs, name] }),
      removeOrg: (name: string) => covers({ ...chosen(), orgs: without(chosen().orgs, name) }),
      addRepo: (name: string) => covers({ ...chosen(), repos: [...chosen().repos, name] }),
      removeRepo: (name: string) => covers({ ...chosen(), repos: without(chosen().repos, name) }),
      // Where Next up looks there [NXT-04]; where only what's assigned to me shows, its projects.
      nextUpMine: (mine: boolean) => nextUp((now) => ({ ...now, mine })),
      addNextUpOrg: (name: string) => nextUp((now) => ({ ...now, orgs: [...now.orgs, name] })),
      removeNextUpOrg: (name: string) => nextUp((now) => ({ ...now, orgs: without(now.orgs, name) })),
      addNextUpRepo: (name: string) => nextUp((now) => ({ ...now, repos: [...now.repos, name] })),
      removeNextUpRepo: (name: string) => nextUp((now) => ({ ...now, repos: without(now.repos, name) })),
      // Where Next up suggests unclaimed issues from there [NXT-16].
      mode: (mode: NextUpMode) => keep({ nextUp: { ...chosen().nextUp, mode } }, () => calls().setNextUpMode({ host, mode })),
      // The issue field a role uses there; null turns it off [NXT-04].
      field: (role: FieldRole, field: string | null) => keep({ fields: { ...chosen().fields, [role]: field } }, () => calls().setNextUpFields({ host, [role]: field })),
    };
  }

  return {
    followThreads: (on: boolean) => write({ followThreads: on }, () => calls().setFollowThreads({ on })),
    onlyQuestionsWait: (on: boolean) => write({ onlyQuestionsWait: on }, () => calls().setOnlyQuestionsWait({ on })),
    // A repository an issue source's code lives in, added after the others, or taken off [SES-07].
    codeRepo: (issueRepo: string, codeRepo: string, remove = false) => {
      const codeRepos = { ...held().codeRepos };
      const key = Object.keys(codeRepos).find((one) => sameName(one, issueRepo)) ?? issueRepo;
      const now = codeRepos[key] ?? [];
      const next = remove ? now.filter((one) => !sameName(one, codeRepo)) : now.some((one) => sameName(one, codeRepo)) ? now : [...now, codeRepo];
      if (next.length) codeRepos[key] = next;
      else delete codeRepos[key];
      return write({ codeRepos }, () => calls().setCodeRepo({ issueRepo, codeRepo, remove }));
    },
    // The agent profile for reviews or every other session; null for Paseo's default [SES-01].
    profile: (role: ProfileRole, profileId: string | null) => {
      const others = Object.fromEntries(Object.entries(held().profiles).filter(([key]) => key !== role));
      return write({ profiles: profileId ? { ...others, [role]: profileId } : others }, () => calls().setProfile({ role, profileId }));
    },
    at,
  };
}

// A name to add, checked on its host first: the exact name it has there, or why it can't be added.
export async function checkedName(
  calls: Pick<Calls<typeof SAVING_RPCS>, "checkCoverage">,
  { host }: At,
  kind: CoverageKind,
  text: string,
  existing: string[],
): Promise<{ name: string } | { error: string }> {
  const result = await calls.checkCoverage({ host, kind, name: text });
  if (result.error !== null || result.name === null) return { error: result.error ?? `${text} can't be found` };
  if (existing.some((name) => sameName(name, result.name))) return { error: `${result.name} is already in the list` };
  return { name: result.name };
}
