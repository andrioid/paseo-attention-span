import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  claimIssue,
  closeIssue,
  closePullRequest,
  mergePullRequest,
  react,
  reopenIssue,
  requestReviewers,
  rerunFailed,
  reviewerChoices,
  setAutoMerge,
  setReady,
  unclaimIssue,
  updateBranch,
} from "./server/actions";
import { ArchivedInPaseo } from "./server/archived";
import { defaultBranch, sessionContext } from "./server/context";
import { itemDetails } from "./server/details";
import { feedbackInfo } from "./server/feedback";
import { fixtureAnswers, fixtureDismissKept, fixturePort, fixtureView } from "./server/fixture";
import { FIXTURE } from "./server/gh";
import { realPort } from "./server/port";
import { checkCoverage, configStatus, coverageOnGitHub, ghStatus, myOrgs, setupStatus } from "./server/setup";
import { AttentionService, type Change } from "./server/service";
import { createStore, DIR, OLD_DIR } from "./server/store";
import { fixtureUpdates, paseoUpdates, UpdateCheck } from "./server/update";
import type { AttentionView, Chip } from "./shared/attention";
import { readyProviders } from "./shared/providers";
import { askReviewAgain, deleteAskComment } from "./server/bitbucket-actions";
import { bitbucketContext } from "./server/bitbucket-context";
import { bitbucketMainBranch } from "./server/bkt";
import { claimJiraIssue, jiraContext } from "./server/jira";
import { codeRepoPlace } from "./shared/config";
import * as rpc from "./shared/rpc";

export default function contribute(server: PluginServerContext) {
  // Previews run on made-up data and never reach GitHub; which one is picked here, once.
  const store = createStore(DIR, OLD_DIR);
  const attention = new AttentionService(FIXTURE ? fixturePort(store, DIR) : realPort(store));
  const answers = FIXTURE ? fixtureAnswers : { reviewerChoices, itemDetails, defaultBranch, sessionContext, ghStatus, myOrgs, coverageOnGitHub };
  const updates = new UpdateCheck(FIXTURE ? fixtureUpdates : paseoUpdates);
  // Each view the screen gets; previews add their made-up sessions [ATT-22].
  const shown: (view: AttentionView) => AttentionView = FIXTURE ? fixtureView(DIR) : (view) => view;
  const archived = new ArchivedInPaseo({ groupKeysOf: (itemKey) => attention.groupKeysOf(itemKey), acknowledge: (keys, upTo) => attention.acknowledge(keys, upTo) });
  const started = attention.start().catch((error) => console.error("Attention Span failed to start:", error));
  const ready = <T>(work: () => Promise<T>) => started.then(work);

  // A change on GitHub, answered with the list after it; what it does to the card shows right away [FRESH-02]. Previews
  // never reach GitHub: there it does nothing and succeeds, so their shots can show what follows, as Claim & start's.
  const act = (key: string, work: () => Promise<void>, change: Change) => ready(() => attention.act(key, FIXTURE ? async () => {} : work, change)).then(shown);
  const chip = (text: string, tone: Chip["tone"] = "neutral", icon?: Chip["icon"]): Change => ({ kind: "chip", chip: { text, tone, ...(icon ? { icon } : {}) } });

  // The app asks for the list on load and every few minutes; its Paseo connection lets refreshes see my projects [NXT-08],
  // and its time zone sets History's weeks [HIS-01].
  server.handle(rpc.getAttention, ({ refresh, cached, timeZone, opened }, { paseo }) =>
    ready(() => {
      attention.connect(paseo);
      if (archived.waiting) void archived.notice(paseo);
      return attention.get(refresh, cached, timeZone, opened);
    }).then(shown),
  );
  server.handle(rpc.dismissItem, ({ key }) => ready(() => attention.dismiss(key)).then(shown));
  server.handle(rpc.keepOpen, ({ key, on }) => ready(() => attention.keepOpen(key, on)).then(shown));
  server.handle(rpc.undismissItem, ({ key }) => ready(() => attention.undismiss(key)).then(shown));
  server.handle(rpc.gotIt, ({ ids, on }) => ready(() => attention.gotIt(ids, on)).then(shown));
  server.handle(rpc.setHistoryFilter, ({ filter }) => ready(() => attention.setHistoryFilter(filter)).then(shown));
  // A session Attention Span started, archived in Paseo itself, even with Attention Span closed [HIS-07, ATT-22]. Each
  // event, and each request for the list, also tries again the ones that failed, as both bring a Paseo connection.
  server.on("agent.archived", ({ agent, archivedAt }, { paseo }) => {
    const event = { agentId: agent.id, parentAgentId: agent.parentAgentId, archivedAt };
    void ready(() => archived.notice(paseo, event));
  });
  // A turn in one of my items' sessions may have changed it on GitHub: the live feed follows [FRESH-04].
  server.on("agent.turn_ended", ({ agent }, { paseo }) => {
    if (archived.waiting) void ready(() => archived.notice(paseo));
    void ready(() => attention.turnEnded(paseo, agent));
  });
  server.handle(rpc.archiveSessions, ({ targets, confirm, terminals }, { paseo }) => ready(() => attention.archive(paseo, targets, confirm, terminals)).then((outcome) => ({ ...outcome, view: shown(outcome.view) })));
  server.handle(rpc.archiveWorktree, ({ workspaceId, confirm, terminals }, { paseo }) =>
    ready(() => attention.archiveWorktree(paseo, workspaceId, confirm, terminals)).then((outcome) => ({ ...outcome, view: shown(outcome.view) })),
  );
  server.handle(rpc.dismissKept, ({ workspaceId }) => {
    if (FIXTURE) fixtureDismissKept(workspaceId);
    return ready(() => attention.dismissKept(workspaceId)).then(shown);
  });
  server.on("workspace.archived", ({ workspace }) => void ready(() => attention.forgetKept(workspace.id)));
  server.handle(rpc.restoreDismissed, ({ tab }) => ready(() => attention.restoreDismissed(tab)).then(shown));
  server.handle(rpc.setCodeRepo, ({ issueRepo, codeRepo }) => ready(() => attention.setCodeRepo(issueRepo, codeRepo)).then(shown));
  server.handle(rpc.setupStatus, () => setupStatus(store, answers.ghStatus));
  server.handle(rpc.getCoverage, () => configStatus(store));
  server.handle(rpc.checkCoverage, ({ kind, name }) => checkCoverage(kind, name, answers.coverageOnGitHub));
  server.handle(rpc.setCoverage, ({ orgs, repos }) => ready(() => attention.setCoverage(orgs, repos)).then(() => ({ ok: true as const })));
  server.handle(rpc.setNextUpSources, (sources) => ready(() => attention.setNextUpSources(sources)).then(() => ({ ok: true as const })));
  server.handle(rpc.issueFields, () => ready(async () => ({ fields: await attention.issueFields() })));
  server.handle(rpc.setNextUpFields, (fields) => ready(() => attention.setNextUpFields(fields)).then(() => ({ ok: true as const })));
  server.handle(rpc.setFollowThreads, ({ on }) => ready(() => attention.setFollowThreads(on)).then(() => ({ ok: true as const })));
  server.handle(rpc.setOnlyQuestionsWait, ({ on }) => ready(() => attention.setOnlyQuestionsWait(on)).then(() => ({ ok: true as const })));
  server.handle(rpc.setBitbucket, (change) => ready(() => attention.setBitbucket(change)).then(() => ({ ok: true as const })));
  server.handle(rpc.bitbucketStatus, () => ready(() => attention.bitbucketStatus()));
  server.handle(rpc.setJira, (change) => ready(() => attention.setJira(change)).then(() => ({ ok: true as const })));
  server.handle(rpc.jiraStatus, () => ready(() => attention.jiraStatus()));
  server.handle(rpc.checkJiraProject, ({ name }) => ready(() => attention.checkJiraProject(name)));
  server.handle(rpc.checkBitbucketRepo, ({ name }) => ready(() => attention.checkBitbucketRepo(name.trim().replace(/^(https?:\/\/)?bitbucket\.org\//i, "").replace(/\/+$/, ""))));
  server.handle(rpc.markSeen, ({ keys }) => ready(() => attention.markSeen(keys)).then(shown));
  server.handle(rpc.myOrgs, async () => ({ orgs: await answers.myOrgs() }));
  server.handle(rpc.setScopes, ({ scopes }) => ready(() => attention.setScopes(scopes)).then(shown));
  server.handle(rpc.setSources, ({ sources }) => ready(() => attention.setSources(sources)).then(shown));
  server.handle(rpc.setProjectFilter, ({ projects }) => ready(() => attention.setProjectFilter(projects)).then(shown));
  server.handle(rpc.setUnclaimedByRepo, ({ on }) => ready(() => attention.setUnclaimedByRepo(on)).then(shown));
  server.handle(rpc.setRepoFolded, ({ repo, folded }) => ready(() => attention.setRepoFolded(repo, folded)).then(shown));
  server.handle(rpc.setNewIssueChoice, ({ repo, profileId }) => ready(() => attention.setNewIssueChoice(repo, profileId)).then(shown));
  server.handle(rpc.projectsAccess, () => ready(() => attention.projectsAccess(true)));
  server.handle(rpc.updateBranch, ({ key, target }) => act(key, () => updateBranch(target), chip("updating")));
  server.handle(rpc.mergePullRequest, ({ key, target }) => act(key, () => mergePullRequest(target), { kind: "finished" }));
  server.handle(rpc.closePullRequest, ({ key, target, comment }) => act(key, () => closePullRequest(target, comment), { kind: "gone" }));
  // A Jira issue is claimed through twg [SRC-04, NXT-05, NXT-07].
  const jiraWork = (work: () => Promise<void>) => (FIXTURE ? Promise.resolve() : work());
  server.handle(rpc.claimIssue, ({ key, target }) => act(key, () => (target.forge === "jira" ? jiraWork(() => claimJiraIssue(key, true)) : claimIssue(target)), { kind: "claimed" }));
  server.handle(rpc.unclaimIssue, ({ key, target }) => act(key, () => (target.forge === "jira" ? jiraWork(() => claimJiraIssue(key, false)) : unclaimIssue(target)), { kind: "unclaimed" }));
  server.handle(rpc.closeIssue, ({ key, target, reason, comment }) => target.forge === "jira" ? Promise.reject(new Error("Closing Jira issues isn't supported yet")) : act(key, () => closeIssue(target, reason, comment), { kind: "finished", notPlanned: reason === "not_planned" }));
  server.handle(rpc.reopenIssue, ({ key, target }) => act(key, () => reopenIssue(target), null));
  server.handle(rpc.setReady, ({ key, target, ready }) => act(key, () => setReady(target, ready), ready ? chip("ready for review", "good") : null));
  server.handle(rpc.setAutoMerge, ({ key, target, on }) => act(key, () => setAutoMerge(target, on), on ? chip("auto-merge on", "good") : null));
  server.handle(rpc.requestReviewers, ({ key, target, reviewers, on }) =>
    act(key, () => requestReviewers(target, reviewers, on), on ? chip("review requested", "good") : null),
  );
  server.handle(rpc.reviewerChoices, ({ target }) =>
    ready(() => {
      const { recent, login } = attention.reviewers(target.repo);
      return answers.reviewerChoices(target, recent, login);
    }),
  );
  // Bitbucket's one write, from a sheet I confirmed [PRS-16, SAFE-02].
  const bkContext = async () => (await store.loadConfig()).bitbucket.context;
  server.handle(rpc.askReviewAgain, async ({ key, target, accountIds, message }) => {
    let commentId = 0;
    const view = await act(key, async () => void (commentId = await askReviewAgain(target, accountIds, message, await bkContext())), chip("asked again", "good"));
    return { view, commentId };
  });
  server.handle(rpc.withdrawAskAgain, ({ key, target, commentId }) => act(key, async () => deleteAskComment(target, commentId, await bkContext()), null));
  server.handle(rpc.react, ({ key, subjectIds, on }) => act(key, () => react(subjectIds, on), on ? chip("acknowledged", "neutral", "thumbUp") : null));
  server.handle(rpc.rerunFailed, ({ key, repo, runIds }) => act(key, () => rerunFailed(repo, runIds), chip("rerunning")));
  server.handle(rpc.itemDetails, ({ subject, target, checks }) => answers.itemDetails(subject, target, checks));
  // A Bitbucket code repo, "bitbucket.org/workspace/slug", asks Bitbucket for its main branch [SRC-04, SES-07].
  server.handle(rpc.defaultBranch, async ({ repo }) => {
    const place = codeRepoPlace(repo);
    if (place.forge === "bitbucket" && !FIXTURE) return { name: await bitbucketMainBranch(place.repo, (await store.loadConfig()).bitbucket.context).catch(() => null) };
    return { name: await answers.defaultBranch(place.repo) };
  });
  server.handle(rpc.feedbackInfo, () => feedbackInfo());
  // [UPD-01]
  server.handle(rpc.checkUpdate, () => ready(async () => {
    const notice = await updates.get();
    return notice && notice.latest !== attention.skippedUpdate ? notice : null;
  }));
  server.handle(rpc.applyUpdate, ({ latest }) => updates.apply(latest).then(() => ({ ok: true as const })));
  server.handle(rpc.skipUpdate, ({ latest }) => ready(() => attention.skipUpdate(latest)).then(() => ({ ok: true as const })));
  // The server's Paseo connection expands the snapshot; the app's may not (getpaseo compact snapshots) [SES-06].
  server.handle(rpc.readyProviders, async (_input, { paseo }) => ({ providers: readyProviders((await paseo.providers.snapshot()).entries) }));
  server.handle(rpc.sessionContext, async ({ kind, target }) => ({
    context:
      target.forge === "jira"
        ? FIXTURE
          ? ""
          : await jiraContext(`${target.repo}-${target.number}`)
        : target.forge === "bitbucket" && !FIXTURE
          ? await bitbucketContext(kind, target, (await store.loadConfig()).bitbucket.context)
          : await answers.sessionContext(kind, target),
  }));

  return () => attention.stop();
}
