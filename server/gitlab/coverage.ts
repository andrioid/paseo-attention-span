import { sameName } from "../../shared/names";
import type { CoverageCheck, CoverageKind, IssueField } from "../../shared/setup";
import { byNumber, listed, type Nodes, scopeOf } from "./adapter";
import type { Ask } from "./ask";
import { LABELS } from "./queries";
import type { Place } from "./unclaimed";
import { parsed } from "../cli";
import { glabError, type RunGlab } from "./glab";
import type { Coverage } from "../source";

// What Settings asks of GitLab: the groups I belong to, whether one or a project exists, and the scopes of labels there.

const TIMEOUT_MS = 10_000;
const PLACES = 30;

// Null where it isn't there, or hidden.
async function read<T>(run: RunGlab, host: string, path: string): Promise<T | null> {
  const answer = await run(["api", "--hostname", host, path], { timeoutMs: TIMEOUT_MS });
  const body = answer.code === 0 ? parsed<T>(answer.stdout) : null;
  if (body) return body;
  if (answer.code !== 0 && /\b404\b/.test(`${answer.stderr} ${answer.stdout}`)) return null;
  throw new Error(answer.code === 0 ? `${host} didn't answer in JSON` : glabError(answer));
}

export const gitLabCoverage = (run: RunGlab, host: string): Coverage => ({
  // Only these can be picked for Next up [NXT-04].
  async myOrgs() {
    const groups = (await read<{ full_path: string }[]>(run, host, "groups?min_access_level=10&per_page=100")) ?? [];
    return groups.map(({ full_path }) => full_path).sort((a, b) => a.localeCompare(b));
  },

  // Addresses are taken too. What GitLab calls it is what's saved, so one that moved is found under its new path [SRC-02].
  async checkCoverage(kind: CoverageKind, input: string): Promise<CoverageCheck> {
    const given = input.trim().replace(/^https?:\/\//i, "");
    const onHost = given.toLowerCase().startsWith(`${host}/`) ? given.slice(host.length + 1).replace(/^groups\//, "") : given;
    const name = onHost.replace(/\/-\/.*$/, "").replace(/\/+$/, "");
    const group = kind === "org";
    if (!(group ? /^[\w.-]+(\/[\w.-]+)*$/ : /^[\w.-]+(\/[\w.-]+)+$/).test(name))
      return { name: null, error: group ? "Use the group's path, like acme or acme/platform" : "Use the project's path, like acme/shop" };
    const found = await read<{ full_path?: string; path_with_namespace?: string }>(run, host, `${group ? "groups" : "projects"}/${encodeURIComponent(name)}${group ? "?with_projects=false" : ""}`);
    const exact = found?.full_path ?? found?.path_with_namespace;
    return exact ? { name: exact, error: null } : { name: null, error: `${name} wasn't found as a ${group ? "group" : "project"} on ${host}, or glab's account can't see it` };
  },
});

// The scopes of labels where Next up looks, with their values as they rank until an order is set [NXT-04].
export async function labelScopes(ask: Ask, places: Place[]): Promise<IssueField[]> {
  type Labels = { labels?: Nodes<{ title: string }> | null };
  type Found = Labels & { namespace?: { projects: Nodes<Labels> | null } | null };
  const asked = places.slice(0, PLACES);
  const { found } = asked.length ? await ask.each<Place, Found>(asked, 10, LABELS) : { found: new Map<Place, Found | null>() };
  const scopes: IssueField[] = [];
  for (const node of found.values())
    for (const { title } of [node, ...listed(node?.namespace?.projects)].flatMap((of) => listed(of?.labels))) {
      const label = scopeOf(title);
      if (!label) continue;
      let scope = scopes.find(({ name }) => sameName(name, label.name));
      if (!scope) scopes.push((scope = { name: label.name, options: [], orgs: [] }));
      if (!scope.options.includes(label.value)) scope.options.push(label.value);
    }
  return scopes.map((scope) => ({ ...scope, options: scope.options.sort(byNumber) })).sort((a, b) => a.name.localeCompare(b.name));
}
