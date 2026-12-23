import { archiveWorkspaces } from "./server/archive";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { checkoutRound } from "./server/tangled/checkout";
import { ArchivedInPaseo } from "./server/archived";
import { feedbackInfo } from "./server/feedback";
import { fixtureDismissKept, fixturePort, fixtureView } from "./server/mock/preview";
import { FIXTURE } from "./server/fixture-mode";
import { realPort } from "./server/port";
import { configStatus, setupStatus } from "./server/setup-status";
import { AttentionService, type Change } from "./server/service";
import type { Facts } from "./server/view";
import { contextText } from "./server/session-context";
import type { Able, Source } from "./server/source";
import { createStore, DIR, OLD_DIR } from "./server/store";
import { fixtureUpdates, paseoUpdates, UpdateCheck } from "./server/update";
import type { AttentionView, Chip, SourceAction, Target } from "./shared/attention";
import { GITHUB_HOST, itemKey } from "./shared/identity";
import { paseoAgent, paseoDefault, readyProviders } from "./shared/providers";
import * as rpc from "./shared/rpc";
import { ACTION_AT } from "./shared/sidebar";
import { watchAttention } from "./shared/watch";

export default function contribute(server: PluginServerContext) {
  // Previews run on made-up data and never reach GitHub; which one is picked here, once.
  const store = createStore(DIR, OLD_DIR);
  const attention = new AttentionService(FIXTURE ? fixturePort(store, DIR) : realPort(store));
  const updates = new UpdateCheck(FIXTURE ? fixtureUpdates : paseoUpdates);
  // Each view the screen gets; previews add their made-up sessions [ATT-22].
  const shown: (view: AttentionView) => AttentionView = FIXTURE ? fixtureView(DIR) : (view) => view;
  const archived = new ArchivedInPaseo({ groupKeysOf: (itemKey) => attention.groupKeysOf(itemKey), acknowledge: (keys, upTo) => attention.acknowledge(keys, upTo) });
  const started = attention.start().catch((error) => console.error("Attention Span failed to start:", error));
  const ready = <T>(work: () => Promise<T>) => started.then(work);

  // A change at the source `target` is on, answered with the list after it; what it does to the card shows right away
  // [FRESH-02]. A preview's does nothing and succeeds, so its shots can show what follows, as Claim & investigate's.
  const act = <A extends SourceAction>(key: string, target: Pick<Target, "repo"> & Partial<Target>, does: A, work: (source: Able<A>) => Promise<void>, change: Change | ((source: Source) => Change)) =>
    ready(() => attention.act(key, async () => work(attention.source(target.repo, does)), typeof change === "function" ? change(attention.source(target.repo)) : change, target)).then(shown);
  // Merge, Update branch and auto-merge go ahead only on the head I saw, so a target without one is refused [PRS-04].
  const seen = (target: Target): Target => {
    if (!target.headRefOid) throw new Error(`Attention Span doesn't know the latest commit of ${itemKey(target.repo, target.number)}. Refresh and try again.`);
    return target;
  };
  // A setting's host; an app from before every host had settings leaves GitHub's unnamed.
  const orGitHub = (host: string | undefined) => host ?? GITHUB_HOST;
  const tag = (text: string, tone: Chip["tone"] = "neutral", icon?: Chip["icon"]): Chip => ({ text, tone, ...(icon ? { icon } : {}) });
  const chip = (...of: Parameters<typeof tag>): Change => ({ kind: "chip", chip: tag(...of) });
  // What the tap changed on the change, its card sorted again with it, and what's said meanwhile where that can't be [FRESH-04].
  const facts = (changed: Facts, said?: Chip): Change => ({ kind: "facts", facts: [changed], ...(said ? { chip: said } : {}) });

  // The app asks for the list on load and every few minutes; its Paseo connection lets refreshes see my projects [NXT-08],
  // and its time zone sets History's weeks [HIS-01].
  server.handle(rpc.getAttention, ({ refresh, cached, timeZone, opened }, { paseo }) =>
    ready(() => {
      attention.connect(paseo);
      if (archived.waiting) void archived.notice(paseo);
      return attention.get(refresh, cached, timeZone, opened);
    }).then(shown),
  );
  // The screen and the sidebar's count follow the view as it changes [FRESH-01, FRESH-04]. Not returned, as a promise that
  // settles would end the subscription.
  server.handle(watchAttention, (_input, watcher) => {
    void ready(async () => {
      if (watcher.signal.aborted) return;
      attention.connect(watcher.paseo);
      const stop = attention.watch((view) => void watcher.push(shown(view)).catch(() => {}));
      watcher.signal.addEventListener("abort", stop, { once: true });
    });
  });
  server.handle(rpc.dismissItem, ({ key }) => ready(() => attention.dismiss(key)).then(shown));
  server.handle(rpc.keepOpen, ({ key, on }) => ready(() => attention.keepOpen(key, on)).then(shown));
  server.handle(rpc.undismissItem, ({ key }) => ready(() => attention.undismiss(key)).then(shown));
  server.handle(rpc.gotIt, ({ ids, on }) => ready(() => attention.gotIt(ids, on)).then(shown));
  server.handle(rpc.gotItHost, ({ host }) => ready(() => attention.gotItHost(host)).then(shown));
  server.handle(rpc.setHistoryFilter, ({ filter }) => ready(() => attention.setHistoryFilter(filter)).then(shown));
  // A session Attention Span started, archived in Paseo itself, even with Attention Span closed [HIS-07, ATT-22]. Each
  // event, and each request for the list, also tries again the ones that failed, as both bring a Paseo connection.
  server.addHook("agent.archive.after", async ({ agent, archivedAt }, { paseo }) => {
    const event = { agentId: agent.id, parentAgentId: agent.parentAgentId, archivedAt };
    void ready(() => archived.notice(paseo, event));
  });
  // A turn in one of my items' sessions may have changed it on GitHub: the live feed follows [FRESH-04].
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (!agent.parentAgentId && outcome.kind === "canceled" && /interrupt|user/i.test(outcome.reason))
      void paseo.agents
        .ref(agent.id)
        .setMetadata({ [ACTION_AT]: new Date().toISOString() })
        .catch(() => {});
    if (archived.waiting) void ready(() => archived.notice(paseo));
    void ready(() => attention.turnEnded(paseo, agent));
  });
  // Messages already carry their own timestamp. A permission decision also advances or stops work [NAV-07].
  server.addHook("agent.permission.after", async ({ agent }, { paseo }) => {
    if (!agent.parentAgentId)
      await paseo.agents
        .ref(agent.id)
        .setMetadata({ [ACTION_AT]: new Date().toISOString() })
        .catch(() => {});
  });
  server.handle(rpc.archiveWorkspaces, (request, { paseo }) => archiveWorkspaces(paseo, request, (keys, at) => ready(() => attention.acknowledge(keys, at))));
  server.handle(rpc.archiveSessions, ({ targets, confirm, terminals }, { paseo }) =>
    ready(() => attention.archive(paseo, targets, confirm, terminals)).then((outcome) => ({ ...outcome, view: shown(outcome.view) })),
  );
  server.handle(rpc.takeBackStart, ({ agentId, item }, { paseo }) => ready(() => attention.takeBack(paseo, agentId, item)).then((outcome) => ({ ...outcome, view: shown(outcome.view) })));
  server.handle(rpc.archiveWorktree, ({ workspaceId, confirm, terminals }, { paseo }) =>
    ready(() => attention.archiveWorktree(paseo, workspaceId, confirm, terminals)).then((outcome) => ({ ...outcome, view: shown(outcome.view) })),
  );
  server.handle(rpc.dismissKept, ({ workspaceId }) => {
    if (FIXTURE) fixtureDismissKept(workspaceId);
    return ready(() => attention.dismissKept(workspaceId)).then(shown);
  });
  server.addHook("workspace.archive.after", async ({ workspace }) => void ready(() => attention.forgetKept(workspace.id)));
  server.handle(rpc.restoreDismissed, ({ tab }) => ready(() => attention.restoreDismissed(tab)).then(shown));
  server.handle(rpc.setCodeRepo, ({ issueRepo, codeRepo, remove }) => ready(() => attention.setCodeRepo(issueRepo, codeRepo, remove)).then(shown));
  server.handle(rpc.codeRepoSuggestions, ({ source }) => ready(async () => ({ suggestions: attention.codeRepoSuggestions(source) })));
  server.handle(rpc.setupStatus, () => ready(() => setupStatus(store, () => attention.setup())));
  server.handle(rpc.setHost, ({ host, on }) => ready(() => attention.setHost(host, on)).then((switched) => ({ ...switched, view: shown(switched.view) })));
  server.handle(rpc.getCoverage, () => configStatus(store)); // the hosts are asked for apart
  server.handle(rpc.checkCoverage, ({ host, kind, name }) =>
    ready(async () => (await attention.sourceAt(orGitHub(host)).checkCoverage?.(kind, name)) ?? { name: null, error: "It can't be checked there yet" }),
  );
  server.handle(rpc.setCoverage, ({ host, orgs, repos }) => ready(() => attention.setCoverage(orgs, repos, orGitHub(host))).then(() => ({ ok: true as const })));
  server.handle(rpc.setNextUpSources, ({ host, ...sources }) => ready(() => attention.setNextUpSources(sources, orGitHub(host))).then(() => ({ ok: true as const })));
  server.handle(rpc.issueFields, ({ host }) => ready(async () => ({ fields: await attention.issueFields(orGitHub(host)) })));
  server.handle(rpc.setNextUpMode, ({ host, mode }) => ready(() => attention.setNextUpMode(mode, orGitHub(host))).then(() => ({ ok: true as const })));
  server.handle(rpc.setNextUpFields, ({ host, ...fields }) => ready(() => attention.setNextUpFields(fields, orGitHub(host))).then(() => ({ ok: true as const })));
  server.handle(rpc.setFollowThreads, ({ on }) => ready(() => attention.setFollowThreads(on)).then(() => ({ ok: true as const })));
  server.handle(rpc.setOnlyQuestionsWait, ({ on }) => ready(() => attention.setOnlyQuestionsWait(on)).then(() => ({ ok: true as const })));
  server.handle(rpc.setProfile, ({ role, profileId }) => ready(() => attention.setProfile(role, profileId)).then(() => ({ ok: true as const })));
  server.handle(rpc.findProjects, ({ host, query }) => ready(async () => ({ projects: (await attention.sourceAt(orGitHub(host)).findProjects?.(query)) ?? [] })));
  server.handle(rpc.myOrgs, ({ host }) => ready(async () => ({ orgs: (await attention.sourceAt(orGitHub(host)).myOrgs?.()) ?? [] })));
  server.handle(rpc.setScopes, ({ scopes }) => ready(() => attention.setScopes(scopes)).then(shown));
  server.handle(rpc.setSources, ({ sources }) => ready(() => attention.setSources(sources)).then(shown));
  server.handle(rpc.setProjectFilter, ({ projects }) => ready(() => attention.setProjectFilter(projects)).then(shown));
  server.handle(rpc.setUnclaimedByRepo, ({ on }) => ready(() => attention.setUnclaimedByRepo(on)).then(shown));
  server.handle(rpc.setNewIssueChoice, ({ repo, profileId }) => ready(() => attention.setNewIssueChoice(repo, profileId)).then(shown));
  server.handle(rpc.projectsAccess, () => ready(() => attention.projectsAccess(true)));
  server.handle(rpc.updateBranch, ({ key, target }) =>
    act(
      key,
      target,
      "updateBranch",
      (at) => at.updateBranch(seen(target)),
      (at) => (at.followsUpdates ? { kind: "fetched" } : chip("updating")),
    ),
  );
  server.handle(rpc.mergePullRequest, async ({ key, target, includeDownstack }) => {
    try {
      return await act(key, target, "merge", (at) => at.merge(seen(target), includeDownstack), { kind: "finished" });
    } catch (error) {
      if (error instanceof Error && "mergeNotice" in error) {
        const { mergeNotice } = error;
        if (mergeNotice === "confirmStack" || mergeNotice === "pending" || mergeNotice === "enqueued") return mergeNotice;
      }
      throw error;
    }
  });
  server.handle(rpc.closePullRequest, ({ key, target, comment }) => act(key, target, "close", (at) => at.close(target, comment), { kind: "gone" }));
  server.handle(rpc.reopenPullRequest, ({ key, target }) => act(key, target, "reopen", (at) => at.reopen(target), null));
  server.handle(rpc.claimIssue, ({ key, target }) => act(key, target, "claim", (at) => at.claim(target), { kind: "claimed" }));
  server.handle(rpc.unclaimIssue, ({ key, target }) => act(key, target, "claim", (at) => at.unclaim(target), { kind: "unclaimed" }));
  server.handle(rpc.closeIssue, ({ key, target, reason, comment }) =>
    act(key, target, "closeIssue", (at) => at.closeIssue(target, reason, comment), { kind: "finished", notPlanned: reason === "not_planned" }),
  );
  server.handle(rpc.reopenIssue, ({ key, target }) => act(key, target, "closeIssue", (at) => at.reopenIssue(target), null));
  server.handle(rpc.setReady, ({ key, target, ready }) =>
    act(key, target, "setReady", (at) => at.setReady(target, ready), facts({ draft: !ready }, ready ? tag("ready for review", "good") : undefined)),
  );
  server.handle(rpc.setAutoMerge, ({ key, target, on }) =>
    act(key, target, "setAutoMerge", (at) => at.setAutoMerge(on ? seen(target) : target, on), facts({ autoMerge: on }, on ? tag("auto-merge on", "good") : undefined)),
  );
  server.handle(rpc.requestReviewers, ({ key, target, reviewers, on }) =>
    act(key, target, "requestReviewers", (at) => at.requestReviewers(target, reviewers, on), facts({ reviewers: { logins: reviewers, on } }, on ? tag("review requested", "good") : undefined)),
  );
  server.handle(rpc.reviewerChoices, ({ target }) =>
    ready(async () => {
      const { recent, login } = attention.reviewers(target.repo);
      return attention.source(target.repo, "requestReviewers").reviewerChoices(target, recent, login);
    }),
  );
  server.handle(rpc.react, ({ key, target, subjectIds, on }) => act(key, target, "react", (at) => at.react(subjectIds, on), on ? chip("acknowledged", "neutral", "thumbUp") : null));
  server.handle(rpc.rerunFailed, ({ key, target, failing }) => act(key, target, "rerunFailed", (at) => at.rerunFailed(target, failing), chip("rerunning")));
  server.handle(rpc.itemDetails, ({ subject, target, checks }) =>
    ready(async () => {
      const at = attention.source(subject.repo);
      // One request asks for both.
      if (target && attention.source(target.repo) !== at) throw new Error(`${subject.repo} and ${target.repo} aren't on the same host.`);
      return at.itemDetails(subject, target, checks);
    }),
  );
  server.handle(rpc.defaultBranch, ({ repo }) => ready(async () => ({ name: await attention.source(repo).defaultBranch(repo) })));
  server.handle(rpc.feedbackInfo, () => feedbackInfo());
  // [UPD-01]
  server.handle(rpc.checkUpdate, () =>
    ready(async () => {
      const notice = await updates.get();
      return notice && notice.latest !== attention.skippedUpdate ? notice : null;
    }),
  );
  server.handle(rpc.applyUpdate, ({ latest }) => updates.apply(latest).then(() => ({ ok: true as const })));
  server.handle(rpc.skipUpdate, ({ latest }) => ready(() => attention.skipUpdate(latest)).then(() => ({ ok: true as const })));
  // The server's Paseo connection expands the snapshot; the app's may not (getpaseo compact snapshots) [SES-06].
  server.handle(rpc.readyProviders, async (_input, { paseo }) => ({ providers: readyProviders((await paseo.providers.snapshot()).entries) }));
  server.handle(rpc.agentChoices, async (_input, { paseo }) => {
    const [{ config }, { entries }] = await Promise.all([paseo.config.get(), paseo.providers.snapshot()]);
    const ready = readyProviders(entries);
    return { profiles: (config.agentProfiles ?? []).map(({ id, name }) => ({ id, name })), paseoDefault: paseoDefault(ready), paseoAgent: paseoAgent(ready) };
  });
  server.handle(rpc.checkoutRound, ({ target, projectId }, { paseo }) =>
    ready(async () => {
      const source = attention.source(target.repo);
      if (!source.revision || FIXTURE) throw new Error("This source can't prepare a revision.");
      const head = await source.revision(target);
      return checkoutRound(paseo, projectId, target.repo, target.number, head);
    }),
  );
  server.handle(rpc.sessionContext, ({ kind, target }) => ready(async () => ({ context: contextText(await attention.source(target.repo).sessionContext(kind, target)) })));

  return () => attention.stop();
}
