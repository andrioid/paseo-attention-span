import type { AgentSummary, Item } from "./attention";
import { isProject, issueName, issueNames, parseKey, repoPlace } from "./identity";
import { sameName } from "./names";

// Where an issue source's code may live, as merged and open work says [SES-13]: a pull request under one of its issues, or for
// a Jira project one whose title or branch names one of its issues. Newest first, one per repository.
export interface CodeRepoSuggestion {
  repo: string;
  // The pull request that says so, and the issue it was for, as it's called: NET-280, #12.
  change: { key: string; number: number; url: string };
  issue: string;
}

export function suggestCodeRepos(source: string, items: Item[], saved: string[] = []): CodeRepoSuggestion[] {
  const found: (CodeRepoSuggestion & { at: string })[] = [];
  const project = isProject(source) ? repoPlace(source).path : null;
  for (const item of items) {
    const at = item.closedAt ?? item.othersActivityAt ?? "";
    if (item.kind === "issue" && sameName(item.repo, source))
      for (const child of item.children) {
        const repo = !child.issue && parseKey(child.key)?.repo;
        if (repo) found.push({ repo, change: { key: child.key, number: child.number, url: child.url }, issue: issueName(item.key) ?? `#${item.number}`, at });
      }
    if (item.kind === "pr" && project) {
      const named = issueNames(`${item.title} ${item.target.headRefName ?? ""}`).find((name) => name.toUpperCase().startsWith(`${project.toUpperCase()}-`));
      if (named) found.push({ repo: item.repo, change: { key: item.key, number: item.number, url: item.url }, issue: named, at });
    }
  }
  const seen = new Set<string>();
  return found
    .toSorted((a, b) => b.at.localeCompare(a.at))
    .filter(({ repo }) => !sameName(repo, source) && !saved.some((one) => sameName(one, repo)))
    .filter(({ repo }) => !seen.has(repo.toLowerCase()) && seen.add(repo.toLowerCase()))
    .map(({ at: _, ...suggestion }) => suggestion);
}

// The saved code repository a session on one of the source's issues worked in last, to start from [SES-07].
export function lastUsed(sessions: AgentSummary[], source: string, saved: string[]): string | null {
  const latest = sessions
    .filter((agent) => sameName(parseKey(agent.itemKey)?.repo ?? "", source))
    .toSorted((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
    .flatMap((agent) => saved.filter((repo) => sameName(repo, agent.workspace?.repo ?? "")));
  return latest[0] ?? null;
}

// Why a project is offered for a source's code, in the picker's order: saved, then seen in merged work, then by its name.
export type CodeRepoReason = { saved: true; last: boolean } | { seen: CodeRepoSuggestion } | { named: "owner" | "name" };
export interface CodeRepoChoice {
  repo: string;
  why?: CodeRepoReason;
}

// The projects a picker shows for a source's code, filtered by what's typed: the likely ones first, saying why, then the
// rest by name [SES-13].
export function rankCodeRepos(source: string, projects: string[], saved: string[], suggestions: CodeRepoSuggestion[], last: string | null, query = ""): CodeRepoChoice[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (repo: string) => words.every((word) => repo.toLowerCase().includes(word));
  const { owner, name } = nameParts(source);
  const has = (repo: string) => projects.some((project) => sameName(project, repo));
  // The same owner, or a name with the source's in it.
  const named = (repo: string): "owner" | "name" | null => {
    const parts = nameParts(repo);
    if (owner && sameName(parts.owner, owner)) return "owner";
    return name.length >= 3 && parts.name.toLowerCase().includes(name.toLowerCase()) ? "name" : null;
  };
  const choices: CodeRepoChoice[] = [
    ...saved.filter(has).map((repo) => ({ repo, why: { saved: true as const, last: !!last && sameName(last, repo) } })),
    ...suggestions.filter(({ repo }) => has(repo)).map((seen) => ({ repo: seen.repo, why: { seen } })),
    ...projects.flatMap((repo) => {
      const by = named(repo);
      return by ? [{ repo, why: { named: by } }] : [];
    }),
    ...projects.toSorted((a, b) => a.localeCompare(b)).map((repo) => ({ repo })),
  ];
  const seen = new Set<string>();
  // A source of issues only holds no code; a repository's own code is a choice like any other.
  return choices.filter(({ repo }) => !(isProject(source) && sameName(repo, source)) && matches(repo) && !seen.has(repo.toLowerCase()) && seen.add(repo.toLowerCase()));
}

// A repository's owner and name, without its host; a Jira project's key as its name.
function nameParts(repo: string): { owner: string; name: string } {
  const segments = repoPlace(repo).path.split("/");
  return { owner: segments.length > 1 ? segments.slice(0, -1).join("/") : "", name: segments.at(-1) ?? "" };
}
