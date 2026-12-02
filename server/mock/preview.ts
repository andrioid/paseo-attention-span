import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AttentionView, UnclaimedSource } from "../../shared/attention";
import type { ArchiveResult, KeptRow } from "../../shared/archive";
import type { OthersChange } from "../../shared/changes";
import { fixtureEntries } from "../../shared/fixture-sessions";
import { GITHUB_HOST } from "../../shared/identity";
import { subAgentsOf } from "../../shared/linked-sessions";
import { cantTellBehind } from "../../shared/names";
import { SYSTEMS } from "../../shared/systems";
import type { Port } from "../port";
import { setTimer } from "../port";
import type { LiveAsk, Source } from "../source";
import { State, type Store } from "../store";
import type { Dressing } from "./made-up";
import { bitbucket } from "./preview-bitbucket";
import { gitHub, REPO } from "./preview-github";
import { gitLab } from "./preview-gitlab";
import { jira } from "./preview-jira";
import { mockAdapter, mockHost, type MockHost } from "./source";

// What the service sees in previews (PASEO_ATTENTION_SPAN_FIXTURE=1): mock hosts dressed as GitHub, Bitbucket, Jira and
// GitLab, with made-up content, no Paseo projects or sessions to archive, and state kept in memory. config.json is still the
// file in `dir`, as the shooter edits it, and files beside it, fixture-<name>, script the hosts while they exist.
export function fixturePort(store: Store, dir: string): Port {
  const marker = (name: string) => join(dir, `fixture-${name}`);
  const has = (name: string) => existsSync(marker(name));
  // What fixture-<name> says, or null without it.
  const says = (name: string) => (has(name) ? readFileSync(marker(name), "utf8") : null);
  // A quiet day: GitHub has nothing for me, so the preview can show the empty tabs' scenes [ATT-18, HIS-08, WAI-04, NXT-13].
  const quiet = () => has("quiet");
  const [github, bitbucketOrg, atlassian, gitlab] = [gitHub, bitbucket, jira, gitLab].map((dressing) => dressed(dressing));

  // Who's signed in where, as of each look, refresh and ask: GitHub unless fixture-signed-out [SRC-07]; the others while their
  // file exists. With "down" in GitLab's, it can't tell where it's signed in; with "out", glab says nobody is, while it's
  // still listed.
  signIn();
  function signIn(): void {
    github.mock.has.login = has("signed-out") ? null : gitHub.login;
    bitbucketOrg.mock.has.login = has("bitbucket") ? bitbucket.login : null;
    atlassian.mock.has.login = has("jira") ? jira.login : null;
    gitlab.mock.has.login = says("gitlab") === null ? null : gitLab.login;
  }

  // Before a live refresh: GitHub's last one failed, or went without something, while fixture-failing or fixture-partly
  // exists; GitLab's went without something, or asked to wait, with "partly" or "waiting" in its file.
  function script(): void {
    github.mock.has.down.live = has("failing") ? "GitHub didn't answer within 60 s" : undefined;
    if (has("partly")) for (const sentence of [cantTellBehind([`${REPO}#103`]), "Something in your review requests is no longer on GitHub."]) github.mock.partly(sentence);
    if (says("gitlab") === "partly") {
      gitlab.mock.partly(cantTellBehind([`gitlab.com/acme/platform/billing!41`, `gitlab.com/acme/platform/billing!43`]));
      gitlab.mock.partly("GitLab took too long to list the unclaimed issues of ops.", true);
    }
    // Over as soon as it's said, so the shot's next refresh, once the file says nothing, is answered.
    if (says("gitlab") === "waiting") gitlab.mock.wait(1);
  }

  // A mock host dressed as `dressing` says, its content made anew as of each refresh, so what a scene changed comes back
  // with the next [FRESH-01, FRESH-02].
  function dressed(dressing: Dressing): { mock: MockHost; adapter: Port["adapters"][number] } {
    const mock = mockHost(dressing.provider, dressing.host, Date.now, { has: { login: null, fields: dressing.fields ?? [] } });
    const asked = mock.source;
    const empty = () => dressing.provider === "github" && quiet();
    const source: Source = {
      ...asked,
      ...dressing.answers,
      async live(ask) {
        signIn();
        script();
        if (dressing.provider === "github") dismissedKept.clear();
        Object.assign(mock.has, { live: empty() ? {} : dressing.live(ask.now, ask.config), referenced: empty() ? {} : (dressing.referenced ?? {}) });
        const found = await asked.live(ask);
        return SYSTEMS[dressing.provider].issues ? { ...found, unclaimedFrom: unclaimedFrom(ask) } : found;
      },
      async history(config, now, timeZone, partly) {
        signIn();
        Object.assign(mock.has, { history: empty() ? {} : dressing.history(now), referenced: empty() ? {} : (dressing.referenced ?? {}) });
        return asked.history(config, now, timeZone, partly);
      },
      cliStatus: async () => {
        signIn();
        return dressing.status(dressing.provider === "gitlab" && says("gitlab") === "out" ? null : mock.has.login);
      },
    };
    Object.assign(mock, { source });
    const adapter = mockAdapter(dressing.provider, Date.now, { hosts: [mock] });
    return {
      mock,
      adapter: {
        ...adapter,
        async hosts(listed) {
          signIn();
          if (dressing.provider === "gitlab" && says("gitlab") === "down") throw new Error("GitLab didn't answer within 10 s");
          return adapter.hosts(listed);
        },
      },
    };
  }

  return {
    adapters: [github, bitbucketOrg, atlassian, gitlab].map(({ adapter }) => adapter),
    // Previews have no Paseo agents, but archiving still acknowledges, so their screenshots can show the cleanup; their
    // sessions are the made-up ones the client shows (shared/fixture-sessions.ts).
    paseo: {
      projectRepos: async () => [],
      archive: async (_paseo, agentIds, _confirm, _terminals, worktrees) => fixtureArchive(agentIds, worktrees),
      sessions: async () => fixtureEntries(Date.now()),
    },
    store: { ...store, loadState: async () => State.parse({}), saveState: async () => {} },
    // Each live refresh makes the made-up hosts anew, bringing back what a scenario dismissed, so only the schedule and ⟳
    // fetch it [FRESH-01, FRESH-02].
    backgroundRefreshes: false,
    // Previews start each layout with a refresh, which brings the notes back: Got it would otherwise outlive a layout.
    ledger: (ledger, now, host) => ({ ...ledger, events: quiet() || host !== GITHUB_HOST ? [] : fixtureChanges(now), gotIt: fixtureGotIt(now) }),
    now: Date.now,
    setTimer,
  };
}

// Where Next up's unclaimed issues came from, as GitHub tells [NXT-08].
function unclaimedFrom({ config, projectRepos }: LiveAsk): UnclaimedSource {
  const { mine, orgs, repos } = config.nextUp;
  if (mine || orgs.length || repos.length || config.orgs.length || config.repos.length) return "config";
  return projectRepos.length ? "projects" : "none";
}

// What others did to my work, one of each kind, as the ledger keeps them [HIS-07, HIS-06]. #179 was handed over, then merged
// by its new owner, so History doesn't count it as mine.
export function fixtureChanges(now: Date): OthersChange[] {
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const event = (kind: OthersChange["kind"], subject: "pr" | "issue", number: number, title: string, hours: number, actor?: string, to?: string): OthersChange => ({
    id: `${kind}:F_${number}:${hoursAgo(hours)}`,
    kind,
    subjectId: `F_${number}`,
    subject,
    key: `${REPO}#${number}`,
    repo: REPO,
    number,
    title,
    url: `https://github.com/${REPO}/${subject === "pr" ? "pull" : "issues"}/${number}`,
    ...(actor ? { actor } : {}),
    ...(to ? { to } : {}),
    at: hoursAgo(hours),
  });
  return [
    { ...event("reopened", "pr", 181, "Paginate the order export", 1, "bob") },
    event("merged", "pr", 183, "Retry failed webhooks", 2, "dave"),
    event("took_over", "pr", 186, "Split the invoice PDF job", 5, "phil", "phil"),
    { ...event("issue_closed", "issue", 188, "Export fails on empty months", 6, "alice"), reason: "completed" as const },
    event("closed", "pr", 169, "Cache exchange rates", 26, "alice"),
    // Closed as not planned, so History shows both closed-issue marks side by side [HIS-07].
    { ...event("issue_closed", "issue", 187, "Import contacts from the old CRM", 30, "bob"), reason: "not_planned" as const },
    event("handed", "pr", 179, "Move invoices to the new queue", 96, "dave", "carol"),
    event("unassigned", "issue", 160, "Refunds skip the ledger", 192, "bob"),
    event("closed", "pr", 170, "Drop the legacy CSV import", 216, "bob"),
  ];
}

// The notes History already shows as cleared in the preview: their week's Changed by others has them [HIS-07].
export function fixtureGotIt(now: Date): string[] {
  return fixtureChanges(now)
    .filter((change) => (change.number === 179 || change.number === 170) && change.kind !== "merged")
    .map((change) => change.id);
}

// Archiving the made-up sessions (shared/fixture-sessions.ts) says what Paseo would have archived: each with its sub-agents
// and worktree, and a kept worktree tried again, whose row goes with it [ATT-22, FRESH-04].
function fixtureArchive(agentIds: string[], worktrees: string[]): ArchiveResult {
  const { agents } = fixtureEntries(Date.now());
  const archivedAgents = [...agentIds, ...subAgentsOf(agents, agentIds).map((agent) => agent.id)];
  const own = agents.filter((agent) => agentIds.includes(agent.id) && agent.workspaceId).map((agent) => agent.workspaceId!);
  for (const id of worktrees) fixtureDismissKept(id);
  return { ok: true, kept: [], archivedAgents, archivedWorkspaces: [...new Set([...own, ...worktrees])] };
}

// Wrap up rows whose worktree stayed, one for each reason [ATT-22].
const keptRow = (number: number, title: string, fields: Pick<KeptRow, "name" | "reason" | "detail" | "agentId">): KeptRow => ({
  workspaceId: `WS_kept_${number}`,
  ...fields,
  itemKey: `${REPO}#${number}`,
  title,
  repo: REPO,
  number,
  kind: "pr",
  at: new Date().toISOString(),
});
const FIXTURE_KEPT: KeptRow[] = [
  keptRow(176, "Round prices per currency", { name: "Round prices per currency", reason: "session", detail: "Fix flaky price test", agentId: "agent-101" }),
  keptRow(178, "Cache the tax tables", { name: "cache-tax-tables", reason: "terminal", detail: "dev server" }),
  keptRow(179, "Drop the legacy exporter", { name: "Drop the legacy exporter", reason: "refused", detail: "worktree is locked" }),
];

// Made-up kept rows dismissed in this layout; each layout's first refresh brings them back, like the notes.
const dismissedKept = new Set<string>();
export const fixtureDismissKept = (workspaceId: string) => void dismissedKept.add(workspaceId);

// A view that tells the app to show the made-up sessions, as the preview daemon has no agents (shared/fixture-sessions.ts),
// and kept worktrees for it to show [ATT-22]. While `fixture-no-started` exists in `dir`, the sessions started on issues
// are as good as archived, so Doing can clear [SES-11].
export const fixtureView =
  (dir: string) =>
  (view: AttentionView): AttentionView => ({
    ...view,
    fixture: true,
    fixtureNoStarted: existsSync(join(dir, "fixture-no-started")),
    kept: [...(view.kept ?? []), ...FIXTURE_KEPT.filter((row) => !dismissedKept.has(row.workspaceId))],
  });
