import type { ProjectsAccess } from "../../shared/attention";
import { GITHUB_HOST } from "../../shared/identity";
import { sameName } from "../../shared/names";
import { gitHubChanges } from "./actions";
import { defaultBranch, sessionContext } from "./context";
import { itemDetails } from "./details";
import { type GitHub, gitHub } from "./fetch";
import { type GhRequests, graphql, graphqlResult, NoGh, runGh } from "./gh";
import { hands, historyData, liveData, referencedIssues, reopening } from "./adapter";
import type { Details, LiveResult } from "./types";
import { probeAnswer, projectsFailure, projectsWarning } from "./projects";
import { unclaimedSearches, type UnclaimedSearch } from "./queries";
import { checkCoverage, coverageOnGitHub, GH, ghStatus, myOrgs } from "./setup";
import { backOff, failedStatus } from "../cli";
import { type Adapter, alwaysListed, type Asks, type Changes, type Coverage, type LiveAsk, OtherAccount, type Partly, type Source, Waiting } from "../source";
import { SETTLE_MS } from "../view";

// Whether projects can be read is asked again at most this often, unless Settings asks [NXT-12].
const PROJECTS_CHECK_MS = 60 * 60_000;

// Where gh's token comes from: an environment variable, which gh reads before its own login, or that login [NXT-12].
const tokenSource = (): ProjectsAccess["token"] => (process.env.GH_TOKEN ? "GH_TOKEN" : process.env.GITHUB_TOKEN ? "GITHUB_TOKEN" : "gh");

const each = <A, B>(found: Map<string, A | null>, make: (node: A) => B) => new Map([...found].map(([id, node]) => [id, node && make(node)]));

// Everything there is to do, or to ask, through `gh`'s requests.
export type GitHubActions = Omit<Changes, "reopen"> & Asks & Coverage;
export const gitHubActions = (gh: GhRequests): GitHubActions => ({
  ...gitHubChanges(gh),
  itemDetails: (...ask) => itemDetails(gh, ...ask),
  defaultBranch: (repo) => defaultBranch(gh, repo),
  sessionContext: (kind, target) => sessionContext(gh, kind, target),
  cliStatus: () => ghStatus(gh),
  myOrgs: () => myOrgs(gh),
  checkCoverage: (kind, input) => checkCoverage(kind, input, (kind, name) => coverageOnGitHub(gh, kind, name)),
});

// GitHub as a source: its requests (fetch.ts) made into models (adapter.ts). Projects and the unclaimed searches are
// GitHub's alone, so they're here.
export function gitHubSource(github: GitHub, actions: GitHubActions, now: () => number): Source {
  let projects: { access: ProjectsAccess; checkedAt: number } = { access: { state: "unknown", token: tokenSource() }, checkedAt: 0 };
  let probing: Promise<ProjectsAccess> | null = null;
  let warning: string | undefined;
  // Who gh last said it's signed in as, or whose the cards are, still signed in while GitHub only asks to wait.
  let account: string | null = null;

  // Whether the gh login may read projects, asked at most hourly, or now when Settings asks [NXT-12]. On only when GitHub
  // actually returns the viewer's projects, as a partial answer with errors isn't a yes. Any attempt counts toward the
  // hour, so an outage doesn't add a probe to every refresh, and it's given PROBE_TIMEOUT_MS, so a stuck gh can't hold up
  // the refresh waiting on it. Settings and a refresh asking at once share one probe [GH-01].
  async function probe(force: boolean): Promise<ProjectsAccess> {
    if (probing) return probing;
    if (!force && now() - projects.checkedAt < PROJECTS_CHECK_MS) return projects.access;
    probing = (async () => {
      const result = await github.probeProjects();
      // Asked again once GitHub may be.
      if (result instanceof Waiting) throw result;
      const answer = probeAnswer(result, projects.access.state);
      if (answer.error) console.error("Couldn't read projects:", answer.error);
      projects = { access: { ...answer, token: tokenSource() }, checkedAt: now() };
      return projects.access;
    })().finally(() => (probing = null));
    return probing;
  }

  // The live searches, reading projects when they can, and what went wrong with them for Settings [NXT-12].
  async function search({ config, now: at }: LiveAsk, unclaimed: UnclaimedSearch[]): Promise<{ data: LiveResult; details: Details; said: Parameters<Partly>[] }> {
    const on = (await probe(false)).state === "on";
    // What goes wrong reading projects this refresh.
    const problems: string[] = [];
    const said: Parameters<Partly>[] = [];
    const failed = (failure: string) => (projects = { access: { ...projectsFailure(failure), token: tokenSource() }, checkedAt: now() });
    try {
      const found = await github.live(config, at, unclaimed, { on, problems, failed }, (...one) => said.push(one));
      if (on) warning = projectsWarning(problems);
      return { ...found, said };
    } catch (error) {
      // Another search failing doesn't lose what went wrong with projects so far; it can't say they went well either.
      if (on && problems.length) warning = projectsWarning(problems);
      throw error;
    }
  }

  return {
    ...actions,
    host: GITHUB_HOST,
    provider: "github",
    cli: GH,
    covers: true,
    tapsAsWhoever: true,
    settleMs: SETTLE_MS,
    async live(ask) {
      // My repos needs my login [NXT-04]: asked once, unless the last fetch already says.
      const login = ask.config.nextUp.mine ? ask.login || (await github.login()) : null;
      const unclaimed = unclaimedSearches(ask.config, ask.projectRepos, login);
      let { data, details, said } = await search(ask, unclaimed.searches);
      // Signed in as someone else since: My repos are theirs now.
      const me = data.viewer.login;
      if (login && !sameName(login, me)) ({ data, details, said } = await search(ask, unclaimedSearches(ask.config, ask.projectRepos, me).searches));
      if (login && !sameName(data.viewer.login, me)) throw new OtherAccount("gh changed accounts during the refresh.");
      for (const one of said) ask.partly(...one);
      account = data.viewer.login;
      return { data: liveData(data, details), unclaimedFrom: unclaimed.from };
    },
    hands: async (ids, missed) => each(await github.hands(ids, missed), hands),
    reopenings: async (ids, missed) => each(await github.reopenings(ids, missed), reopening),
    history: async (config, at, timeZone, partly) => historyData(await github.history(config, at, timeZone, partly)),
    issues: async (refs, partly) => referencedIssues(await github.issues(refs, partly)),
    issueFields: ({ owners }) => github.issueFields(owners),
    // What went wrong reading projects on the last refresh, while they're on, like boards an org's SSO hides, rides along for
    // Settings; a later probe that works doesn't clear it, only a refresh that reads them cleanly. While GitHub asks to
    // wait, what was known.
    async projectsAccess(force) {
      const access = await probe(force).catch((error: Error) => {
        if (error instanceof Waiting) return projects.access;
        throw error;
      });
      return warning ? { ...access, warning } : access;
    },
    cardsOf: (login) => void (account = login),
    async cliStatus(justLooked) {
      const status = await actions.cliStatus(justLooked).catch((error: Error) => failedStatus(error, NoGh, account));
      if (status.login) account = status.login;
      return status;
    },
  };
}

// The real one, through gh, which asks GitHub nothing while it asked to wait, for whomever: no request of a refresh's, or
// of a tap's, even one already under way [GH-01]. Always listed, signed in or not, so setup can say what's missing; listing it
// asks gh nothing.
export function gitHubOnGh(now: () => number): Adapter {
  const { patient } = backOff("GitHub", now);
  const gh: GhRequests = { runGh: patient(runGh), graphql: patient(graphql), graphqlResult: patient(graphqlResult) };
  return alwaysListed(gitHubSource(gitHub(gh), gitHubActions(gh), now));
}
