import type { UnclaimedSource } from "../shared/attention";
import type { Coverage } from "../shared/config";
import { repoPlace, within } from "../shared/identity";
import { sameName } from "../shared/names";
import { type AssignedIssue, assigned, listed, type Nodes } from "./gitlab-adapter";
import { type Ask, contextOf, type Me } from "./gitlab-ask";
import { UNCLAIMED } from "./gitlab-queries";
import type { Issue, ItemRef } from "./model";

// Where Next up looks on GitLab [NXT-04, NXT-08], and what's covered there [SRC-01].

// GitLab has no search that takes several, so each is asked in a request of its own; with more than fit, several in one [GH-01].
const REQUESTS = 10;
const PER_REQUEST = 8;
const PROJECTS_PER_REQUEST = 5;

export interface Place {
  // The source it stands for, as the filter has it; null for those that aren't chosen as sources [NXT-09].
  source: string | null;
  kind: "mine" | "group" | "project";
  path: string;
}

// The chosen sources, else the groups and projects covered, else my Paseo projects: never all of GitLab.
export function unclaimedPlaces({ orgs, repos, nextUp }: Coverage, projectRepos: string[]): { from: UnclaimedSource; places: Place[] } {
  const group = (path: string, source: string | null): Place => ({ source, kind: "group", path });
  const project = (path: string, source: string | null): Place => ({ source, kind: "project", path });
  const chosen: Place[] = [
    ...(nextUp.mine ? [{ source: "mine", kind: "mine" as const, path: "" }] : []),
    ...nextUp.orgs.map((path) => group(path, `org:${path}`)),
    ...nextUp.repos.map((path) => project(path, `repo:${path}`)),
  ];
  if (chosen.length) return { from: "config", places: chosen };
  const covered = [...orgs.map((path) => group(path, null)), ...repos.map((path) => project(path, null))];
  if (covered.length) return { from: "config", places: covered };
  const places = projectRepos.map((repo) => project(repoPlace(repo).path, null));
  return { from: places.length ? "projects" : "none", places };
}

// Whether something is in a chosen group, its subgroups or a chosen project; with none chosen, everything is.
export const covering = ({ orgs, repos }: Coverage) => ({ repo }: Pick<ItemRef, "repo">): boolean => {
  const { path } = repoPlace(repo);
  return (!orgs.length && !repos.length) || orgs.some((group) => within(path, group)) || repos.some((project) => sameName(project, path));
};

type Found = { issues?: Nodes<AssignedIssue> | null; archived?: boolean | null };
// One's own projects are in my namespace.
type Mine = { namespace: { projects: Nodes<Found> | null } | null };

// A place that's gone or hidden has none; one that couldn't be read fails the refresh, as having none would be no fact.
export async function unclaimedIssues(ask: Ask, places: Place[]): Promise<{ me: Me | null; issues: Issue[] }> {
  const asked = places.slice(0, REQUESTS * PER_REQUEST);
  const size = Math.max(asked.every(({ source, kind }) => !source && kind === "project") ? PROJECTS_PER_REQUEST : 1, Math.ceil(asked.length / REQUESTS));
  const parts = Array.from({ length: Math.ceil(asked.length / size) }, (_, at) => asked.slice(at * size, (at + 1) * size));
  const answers = await Promise.all(parts.map((part) => ask.each<Place, Found | Mine>(part, size, UNCLAIMED)));
  const issues = new Map<string, Issue>();
  answers.forEach(({ found, me }, at) => {
    for (const place of parts[at]) {
      if (!found.has(place) || !me) throw new Error(`Unclaimed issues of ${place.path || "my projects"} couldn't be read.`);
      const node = found.get(place);
      const projects = node && "namespace" in node ? listed(node.namespace?.projects) : node ? [node as Found] : [];
      for (const issue of projects.flatMap((project) => (project.archived ? [] : listed(project.issues)))) {
        const made = assigned(issue, contextOf(ask.host, me));
        // Found by several sources, it's listed once, under each.
        const known = issues.get(made.key) ?? made;
        issues.set(made.key, place.source && !known.sources.includes(place.source) ? { ...known, sources: [...known.sources, place.source] } : known);
      }
    }
  });
  return { me: answers.at(-1)?.me ?? null, issues: [...issues.values()] };
}
