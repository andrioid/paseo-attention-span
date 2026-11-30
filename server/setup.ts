import { FIELD_ROLES } from "../shared/config";
import type { CliStatus, ConfigStatus, CoverageCheck, CoverageKind, HostCli, HostStatus, SetupStatus } from "../shared/setup";
import { graphql, NoGh, runGh } from "./gh";
import type { Store } from "./store";

// What the setup checklist and settings ask; GitHub's answers are its adapter's (github-source.ts), made up in previews (fixture.ts).

// What the setup checklist and settings' hosts need [SET-01, SRC-07]. Asked only when Attention Span can't load or Settings opens.
export async function setupStatus(store: Pick<Store, "loadConfig">, hosts: () => Promise<HostStatus[]>): Promise<SetupStatus> {
  const [found, config] = await Promise.all([hosts(), configStatus(store)]);
  return { hosts: found, config };
}

export const GH: HostCli = { name: "gh", title: "GitHub CLI", site: "GitHub", signIn: "gh auth login", install: "https://cli.github.com" };

// Settings and the checklist wait on it, so a stuck gh mustn't keep them waiting.
const STATUS_TIMEOUT_MS = 10_000;

// `gh api user` answers both questions at once: is gh there, and who is it signed in as.
export async function ghStatus(): Promise<CliStatus> {
  try {
    const { code, stdout, stderr } = await runGh(["api", "user", "--jq", ".login"], undefined, { timeoutMs: STATUS_TIMEOUT_MS });
    const login = stdout.trim();
    return code === 0 && login ? { found: true, login, error: null } : { found: true, login: null, error: stderr.trim() || `gh exited with ${code}` };
  } catch (error) {
    return { found: !(error instanceof NoGh), login: null, error: (error as Error).message };
  }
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

// The orgs I belong to, for Next up's org picker [NXT-04]. Only these can be picked.
export async function myOrgs(): Promise<string[]> {
  const { viewer } = await graphql<{ viewer: { organizations: { nodes: { login: string }[] } } }>("{ viewer { organizations(first: 100) { nodes { login } } } }");
  return viewer.organizations.nodes.map((org) => org.login).sort((a, b) => a.localeCompare(b));
}

// An org or repo is checked on GitHub before it's saved, so a typo shows right away [SRC-02].
// Pasted GitHub URLs are accepted. The exact name GitHub returns is what gets saved.
export async function checkCoverage(kind: CoverageKind, input: string, lookUp: typeof coverageOnGitHub): Promise<CoverageCheck> {
  const name = input.trim().replace(/^(https?:\/\/)?github\.com\//i, "").replace(/\/+$/, "");
  if (kind === "org" && !/^[\w.-]+$/.test(name)) return { name: null, error: "Use the organization's name, like acme" };
  if (kind === "repo" && !/^[\w.-]+\/[\w.-]+$/.test(name)) return { name: null, error: "Use owner/name, like acme/shop" };
  return lookUp(kind, name);
}

// GitHub's exact name for an org or repo, or why it isn't one [SRC-02].
export async function coverageOnGitHub(kind: CoverageKind, name: string): Promise<CoverageCheck> {
  const { code, stdout, stderr } = await runGh(["api", kind === "org" ? `users/${name}` : `repos/${name}`, "--jq", kind === "org" ? ".login + \" \" + .type" : ".full_name"]);
  if (code !== 0) return { name: null, error: /404|Not Found/i.test(stderr) ? `${name} wasn't found on GitHub, or gh's account can't see it` : stderr.trim() || `gh exited with ${code}` };
  if (kind === "repo") return { name: stdout.trim(), error: null };
  // Searches use org:, which matches organizations only.
  const [login, type] = stdout.trim().split(" ");
  return type === "Organization" ? { name: login, error: null } : { name: null, error: `${login} is a person, not an organization. Add their repos instead` };
}
