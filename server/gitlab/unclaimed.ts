import type { UnclaimedSource } from "../../shared/attention";
import { type Coverage, nextUpMode } from "../../shared/config";
import { repoPlace, within } from "../../shared/identity";
import { named, sameName } from "../../shared/names";
import { type AssignedIssue, assigned, listed, type Nodes } from "./adapter";
import { type Ask, contextOf, fatal, type Me } from "./ask";
import { UNCLAIMED } from "./queries";
import { log } from "../log";
import type { Issue, ItemRef } from "../model";
import { otherAccount, type Partly } from "../source";

// Where Next up looks on GitLab [NXT-04, NXT-08], and what's covered there [SRC-01].

// GitLab has no search that takes several, so each is asked in a request of its own; with more than fit, several share one, and
// with many, a few more are asked [GH-01].
const REQUESTS = 4;
const PER_REQUEST = 6;
const PLACES = 36;
// What's left for looking up what's closed or changed hands.
const RESERVE = 4;

export interface Place {
  // The source it stands for, as the filter has it; null for those that aren't chosen as sources [NXT-09].
  source: string | null;
  kind: "mine" | "group" | "project";
  path: string;
}

// The chosen sources, or following where my work shows the groups and projects covered, else my Paseo projects: never all
// of GitLab [NXT-16].
export function unclaimedPlaces({ orgs, repos, nextUp }: Coverage, projectRepos: string[]): { from: UnclaimedSource; places: Place[] } {
  // Off, or only the sources listed with none left, looks nowhere [NXT-16].
  const mode = nextUpMode({ nextUp });
  if (mode === "off") return { from: "none", places: [] };
  const group = (path: string, source: string | null): Place => ({ source, kind: "group", path });
  const project = (path: string, source: string | null): Place => ({ source, kind: "project", path });
  const chosen: Place[] = [
    ...(nextUp.mine ? [{ source: "mine", kind: "mine" as const, path: "" }] : []),
    ...nextUp.orgs.map((path) => group(path, `org:${path}`)),
    ...nextUp.repos.map((path) => project(path, `repo:${path}`)),
  ];
  if (mode === "listed") return { from: chosen.length ? "config" : "none", places: chosen };
  const covered = [...orgs.map((path) => group(path, null)), ...repos.map((path) => project(path, null))];
  if (covered.length) return { from: "config", places: covered };
  const places = projectRepos.map((repo) => project(repoPlace(repo).path, null));
  return { from: places.length ? "projects" : "none", places };
}

// Whether something is in a chosen group, its subgroups or a chosen project; with none chosen, everything is.
export const covering =
  ({ orgs, repos }: Coverage) =>
  ({ repo }: Pick<ItemRef, "repo">): boolean => {
    const { path } = repoPlace(repo);
    return (!orgs.length && !repos.length) || orgs.some((group) => within(path, group)) || repos.some((project) => sameName(project, path));
  };

const idOf = ({ kind, path }: Pick<Place, "kind" | "path">) => `${kind}:${path}`;

type Found = { issues?: Nodes<AssignedIssue> | null; archived?: boolean | null };
// One's own projects are in my namespace.
type Mine = { namespace: { projects: Nodes<Found> | null } | null };

// GitLab's word for a query that took it too long.
const TOO_LONG = /timed out|timeout|less complex/i;
const called = ({ path, kind }: Place) => (kind === "mine" ? "my projects" : path);

// Whose answer it is, if any came, and its issues for who I turn out to be [PRIV-01].
type Heard = { me: Me | null; issues: (me: Me) => Issue[] };
// Where each place's were last read, as whom.
export type LastRead = Map<string, { me: string; issues: Issue[] }>;

// A place that's gone or hidden has none. One that couldn't be read is left out and said, with what was read there last.
// Several that took too long in one request are asked for fewer each, once.
export async function unclaimedIssues(ask: Ask, places: Place[], last: LastRead, partly: Partly): Promise<Heard> {
  const asked = places.slice(0, PLACES);
  if (places.length > asked.length) partly(`Next up looks in no more than ${PLACES} places on ${ask.host}, so not in ${named(places.slice(PLACES).map(called))}.`, true);
  const size = Math.ceil(asked.length / Math.max(REQUESTS, Math.ceil(asked.length / PER_REQUEST)));
  const parts = size ? Array.from({ length: Math.ceil(asked.length / size) }, (_, at) => asked.slice(at * size, (at + 1) * size)) : [];
  const slow: Place[] = [];
  let me: Me | null = null;
  const read = async (part: Place[], fewer: boolean): Promise<Map<Place, Found | Mine | null>> => {
    try {
      const answer = await ask.each<Place, Found | Mine>(part, size, (place, missing) => UNCLAIMED(place, missing, fewer), 0, RESERVE);
      if (me && answer.me && !sameName(answer.me.username, me.username)) throw otherAccount(ask.host);
      me ??= answer.me;
      return answer.found;
    } catch (error) {
      if (fatal(error)) throw error;
      const tooLong = TOO_LONG.test((error as Error).message);
      if (tooLong && part.length > 1 && !fewer && ask.spare() > RESERVE) return read(part, true);
      log(`${ask.host} couldn't be asked for unclaimed issues`, [(error as Error).message]);
      if (tooLong) slow.push(...part);
      return new Map();
    }
  };
  const answers = new Map((await Promise.all(parts.map((part) => read(part, false)))).flatMap((found) => [...found]));
  // Typed as it's set in what's awaited.
  const by = me as Me | null;
  for (const place of asked) {
    const node = answers.get(place);
    if (by && node !== undefined) {
      const projects = node && "namespace" in node ? listed(node.namespace?.projects) : node ? [node] : [];
      last.set(idOf(place), { me: by.username, issues: projects.flatMap((project) => (project.archived ? [] : listed(project.issues))).map((issue) => assigned(issue, contextOf(ask.host, by))) });
    }
  }
  const other = asked.filter((place) => !answers.has(place) && !slow.includes(place));
  if (slow.length) partly(`GitLab took too long to list the unclaimed issues of ${named(slow.map(called))}.`, true);
  if (other.length) partly(`Couldn't read the unclaimed issues of ${named(other.map(called))}.`, true);
  const issuesFor = ({ username }: Me) => {
    const issues = new Map<string, Issue>();
    for (const { source, ...place } of asked) {
      const known = last.get(idOf(place));
      for (const made of sameName(known?.me, username) ? known!.issues : []) {
        // Found by several sources, it's listed once, under each.
        const { sources, ...issue } = issues.get(made.key) ?? made;
        issues.set(made.key, { ...issue, sources: source && !sources.includes(source) ? [...sources, source] : sources });
      }
    }
    return [...issues.values()];
  };
  return { me: by, issues: issuesFor };
}
