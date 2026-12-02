import { describe, expect, it, vi } from "vitest";
import { type AttentionView, itemSessions } from "../shared/attention";
import { GITHUB_HOST } from "../shared/identity";
import { withInProgress } from "../shared/in-progress";
import { agent, changeModel, conversationModel, endedModel, issueModel, mergedChangeModel, messageModel, paseoAgent, personAt, startedAgent } from "../shared/test-builders";
import { wrapItems } from "../shared/wrap-up";
import type { Change, LiveData, Message } from "./model";
import { type MockHas, mockHost, type MockHost } from "./mock/source";
import { at, doing, finished, harness, HOST, issuesHost, MINUTE, now, only, ours, settle, SETTLES, START } from "./test-harness";
import { SETTLE_MS } from "./view";

// Issues at one source leading changes at another: GitHub's pull requests, and a made-up Jira's issues (#81). Where they've
// conversations that are on me, a made-up GitLab stands in, as no system has both those and issues named like Jira's yet.

const JIRA = "jira.example.com";
const REPO = "acme/shop";
const ops = (number: number) => `${JIRA}/OPS-${number}`;
const key = (number: number) => `${REPO}#${number}`;
const daysAgo = (days: number) => at(-days * 86_400_000);
const [alice, bob] = [personAt("alice"), personAt("bob")];
// A PR of mine on GitHub, on a branch named `feature/<named>`, pushed a day ago and waiting for review unless `fields` says
// otherwise.
const pr = (number: number, named = `branch-${number}`, fields: Partial<Change> = {}, checks: Change["checks"] = "passing"): Change =>
  changeModel(key(number), personAt("me"), {
    id: `PR_${number}`,
    title: `PR ${number}`,
    head: named.startsWith("branch-") ? named : `feature/${named}`,
    lastCommitAt: daysAgo(1),
    pushedAt: daysAgo(1),
    decision: "undecided",
    checks,
    ...fields,
  });
const [A, B] = [101, 102];
const closes = { linkedIssues: [{ key: key(90), repo: REPO, number: 90, title: "I", url: `https://github.com/${REPO}/issues/90` }] };
const failing = (number: number, named: string, fields = {}) => pr(number, named, fields, "failing");
const assigned = (...numbers: number[]): Partial<LiveData> => ({ assigned: numbers.map((number) => issueModel(ops(number))) });
const [me, carol] = [personAt("me", JIRA), personAt("carol", JIRA)];
const said = (author: typeof me, fields: Partial<Message> = {}): Message => ({ id: "c", author, createdAt: at(-MINUTE), url: "u", body: "hi", ...fields });
const mentioned: Partial<LiveData> = { mentions: [conversationModel(ops(87), carol, [said(carol, { mention: { text: "@me", at: 0 } })])] };
const answered: Partial<LiveData> = { involved: [conversationModel(ops(87), me, [said(carol)])] };
const asking: Partial<LiveData> = { involved: [conversationModel(ops(87), me, [said(me, { asks: true, tags: [carol] })])] };

type Found = MockHas["live"];
type Options = { state?: unknown; config?: Record<string, unknown>; mocks?: (clock: () => number) => MockHost[] };
// A mock GitHub with what it `first` found, and any other `mocks`, refreshed only as a test says.
async function onGitHub(first: Found, { state = {}, config = {}, mocks }: Options = {}) {
  const hosts = (clock: () => number, has: (host: MockHost | undefined) => Partial<MockHas>, others: MockHost[]) => [mockHost("github", GITHUB_HOST, clock, { has: has(undefined) }), ...others];
  const h = harness(Object.assign(config, { refreshMinutes: 600 }), undefined, { gitHub: false, state, mocks: (clock) => hosts(clock, () => ({ live: first }), mocks?.(clock) ?? []) });
  const [github] = h.mocks;
  const serve = (found: Found) => void (github.has.live = found);
  await h.start();
  return {
    ...h,
    github,
    serve,
    async refresh(found: Found) {
      serve(found);
      h.jump(1000);
      return h.service.get("live");
    },
    // The server started again from what was saved, while no fetch answers.
    async again() {
      const quiet = (clock: () => number) =>
        h.mocks.map(({ provider, host, has }) => {
          const mock = mockHost(provider, host, clock, { has });
          for (const feed of ["live", "history"] as const) mock.hold(feed);
          return mock;
        });
      const next = harness({}, undefined, { gitHub: false, state: JSON.parse(JSON.stringify(h.saved.at(-1))), mocks: quiet });
      void next.service.start();
      await settle();
      return now(next.service);
    },
  };
}
type OnGitHub = Awaited<ReturnType<typeof onGitHub>>;
async function grouped(mine: Change[], facts: Partial<LiveData> = assigned(87), options: Options & { found?: Found } = {}) {
  const provider = facts.mentions || facts.involved ? "gitlab" : "jira";
  const h = await onGitHub({ mine, ...options.found }, { ...options, mocks: (clock) => [issuesHost(JIRA, facts, clock, provider), ...(options.mocks?.(clock) ?? [])] });
  const [, jira] = h.mocks;
  // Its refreshes from now on, to count no more than.
  const live = vi.spyOn(jira.source, "live");
  return { ...h, jira, live };
}
const cards = (view: AttentionView) => [...view.doing.flatMap(({ items }) => items), ...view.waiting.flatMap(({ items }) => items)];
const card = (view: AttentionView, of: string) => cards(view).find((item) => item.key === of);
const beneath = (view: AttentionView, of: string) => card(view, of)?.children.map((child) => child.key);
const nextUp = (view: AttentionView) => [...view.assigned, ...view.unclaimed].map((issue) => issue.key).sort();
const shown = async (h: Pick<OnGitHub, "service">) => doing(await now(h.service));

describe("what a card led from elsewhere offers", () => {
  it("SAFE-01, ATT-03: is what can be done where its changes are, and to a mention where that is", async () => {
    const h = await onGitHub(
      { mine: [pr(A, "OPS-87")] },
      {
        mocks: (clock) =>
          [issuesHost(JIRA, assigned(87, 88), clock, "gitlab"), issuesHost(HOST, { mine: [changeModel(ours(key(A)), personAt("me", HOST), { head: "OPS-88" })] }, clock, "gitlab")].map(
            (mock) => (Object.assign(mock.source, only()), mock),
          ),
      },
    );
    const [, jira] = h.mocks;
    const offered = (view: AttentionView) => [87, 88].map((number) => card(view, ops(number))?.actions);
    const view = await now(h.service);
    expect(beneath(view, ops(88))).toEqual([ours(key(A))]);
    expect(offered(view)).toEqual([["request_review", "merge"], []]);
    jira.has.live = mentioned;
    h.jump(MINUTE);
    expect(offered(await h.service.get("live"))[0]).toEqual(["reply"]); // a 👍 would be Jira's
  });
});

describe("who leads", () => {
  it.each([
    ["its branch names", [pr(A, "OPS-87-import")]],
    ["its title names", [pr(A, "import", { title: "OPS-87: import" })]],
    ["its branch names first, not a later one or the title's", [pr(A, "OPS-87-OPS-88", { title: "OPS-88 import" })]],
    ["its branch names, when the title names another", [pr(A, "x/OPS-87", { title: "OPS-88 import" })]],
    ["it names first of those that are known", [pr(A, "UTF-8-OPS-87")]],
    ["its description names", [pr(A, "import", { describes: ["OPS-87"] })]],
    ["its description names first, not a later one", [pr(A, "import", { describes: ["OPS-87", "OPS-88"] })]],
    ["its title names, when the description names another", [pr(A, "import", { title: "OPS-87 import", describes: ["OPS-88"] })]],
    ["its stack names above the bottom", [pr(A, "import"), pr(B, "OPS-87", { base: "feature/import" })]],
  ])("ATT-03: an issue elsewhere that %s", async (_what, mine) => {
    const view = await now((await grouped(mine, assigned(87, 88))).service);
    expect(doing(view)).toEqual([ops(87)]);
    expect(beneath(view, ops(87))).toEqual(mine.map(({ number }) => key(number)));
  });

  it.each([
    ["in lower case", pr(A, "ops-87", { title: "Ops-87 import" })],
    ["by a name its source doesn't know", pr(A, "OPS-99")],
    ["on someone else's change that asks for my review", pr(A, "OPS-87", { author: bob })],
  ])("ATT-03: none that's only named %s", async (_what, found) => {
    const view = await now((await (found.author?.login === "bob" ? grouped([], assigned(87), { found: { reviews: [found] } }) : grouped([found]))).service);
    expect(doing(view)).toEqual([key(A)]);
    expect(nextUp(view)).toEqual([ops(87)]);
  });

  it("ATT-03: a link of its own provider's leads, and an issue named besides is listed as related, with the sessions and the place it has", async () => {
    const h = await grouped([pr(A, "OPS-87", closes), pr(B, "OPS-88", closes)], assigned(87, 88));
    const view = await now(h.service);
    expect(doing(view)).toEqual([key(90)]);
    const item = card(view, key(90))!;
    expect([item.children.map((child) => child.key), item.related?.map((row) => row.key)]).toEqual([
      [key(A), key(B)],
      [ops(87), ops(88)],
    ]);
    expect(nextUp(view)).toEqual([ops(87), ops(88)]);
    const session = agent("a", ops(87), { kind: "start" });
    expect(itemSessions([session], item)).toEqual([]);
    expect(withInProgress(view, [session], []).started.map((started) => started.key)).toEqual([ops(87)]);
  });

  it("ATT-03: what else a branch, title or description names shows beneath as related", async () => {
    const view = await now((await grouped([pr(A, "OPS-87-OPS-88", { title: "OPS-89 OPS-87", describes: ["OPS-90"] })], assigned(87, 88, 89, 90))).service);
    expect(card(view, ops(87))!.related?.map((row) => row.key)).toEqual([ops(88), ops(89), ops(90)]);
    expect(nextUp(view)).toEqual([ops(88), ops(89), ops(90)]);
  });

  it("ATT-03: an issue its source only looked up leads; one another source called the same makes neither lead", async () => {
    expect(await shown(await grouped([pr(A, "OPS-87")], { issues: { x: issueModel(ops(87)) } }))).toEqual([ops(87)]);
    const h = await grouped([pr(A, "OPS-87")], assigned(87), { mocks: (clock) => [issuesHost("jira.example.org", { unclaimed: [issueModel("jira.example.org/OPS-87")] }, clock)] });
    expect(await shown(h)).toEqual([key(A)]);
    expect(nextUp(await now(h.service))).toEqual([ops(87), "jira.example.org/OPS-87"]);
  });

  it("ATT-03: changes of several sources naming one issue are one card, most urgent first, with its actions and chips", async () => {
    const gitlab = (clock: () => number) => [issuesHost(HOST, { mine: [changeModel(ours(`${REPO}#7`), personAt("me", HOST), { head: "OPS-87" })] }, clock, "gitlab")];
    const view = await now((await grouped([pr(A, "OPS-87"), failing(B, "OPS-87")], assigned(87), { mocks: gitlab })).service);
    expect(doing(view)).toEqual([ops(87)]);
    expect(card(view, ops(87))).toMatchObject({ section: "ci", actions: ["fix", "rerun"], kind: "issue", target: { repo: REPO, number: B } });
    expect(card(view, ops(87))!.chips.map((chip) => chip.text)).toEqual(expect.arrayContaining([`PR #${B}`, "CI failing"]));
    expect(beneath(view, ops(87))!.sort()).toEqual([key(A), key(B), ours(`${REPO}#7`)].sort());
    expect(view.count).toBe(1);
  });

  it("ATT-03, NXT-06: the issue leaves Next up, assigned or not, and is back once its change is gone", async () => {
    const h = await grouped([pr(A, "OPS-87"), pr(B, "OPS-88")], { ...assigned(87), unclaimed: [issueModel(ops(88)), issueModel(ops(89))] });
    expect(nextUp(await now(h.service))).toEqual([ops(89)]);
    expect(nextUp(await h.refresh({}))).toEqual([ops(87), ops(88), ops(89)]);
  });
});

describe("an issue with something of its own on me", () => {
  it.each([
    ["a mention", mentioned, "reply"],
    ["an answer", answered, "answered"],
  ])("ATT-16, MEN-01: %s leads its card, whose changes are still beneath", async (_what, facts, section) => {
    const view = await now((await grouped([failing(A, "OPS-87")], facts)).service);
    expect(card(view, ops(87))).toMatchObject({ section, actions: ["reply", "acknowledge"], person: { login: "carol" }, repo: `${JIRA}/OPS` });
    expect(beneath(view, ops(87))).toEqual([key(A)]);
    expect(card(view, ops(87))!.person!.key).toBe(ops(87)); // answered where the issue is
  });

  it("ATT-16: my own question on it doesn't, as its changes say how the work goes", async () => {
    const view = await now((await grouped([failing(A, "OPS-87")], asking)).service);
    expect(cards(view).map((item) => [item.key, item.section])).toEqual([[ops(87), "ci"]]);
  });

  it("MEN-07: a mention on its change is answered at the change's source", async () => {
    const { complete: _, ...talk } = conversationModel(key(A), alice, [messageModel(alice, "@me look", daysAgo(0.1))], {
      kind: "pr",
      opening: { author: alice, body: "no mention here", createdAt: daysAgo(5), mention: null },
    });
    const found = { mentions: [talk] };
    const h = await grouped([pr(A, "OPS-87")], assigned(87), { found });
    const before = card(await now(h.service), ops(87))!;
    expect(before).toMatchObject({ section: "reply", person: { login: "alice", key: key(A) } });
    const view = await h.service.act(ops(87), async () => {}, { kind: "chip", chip: { text: "acknowledged", tone: "neutral" } }, { key: before.person!.key!, repo: REPO });
    expect(card(view, ops(87))!.chips.map((chip) => chip.text)).toContain("acknowledged");
    await h.advance(SETTLES);
    expect((await now(h.service)).pending).toBe(1);
    await h.advance(SETTLE_MS);
    expect((await now(h.service)).pending).toBe(0);
  });

  it("FRESH-02: what I did to the issue shows on the card, until its own source's next fetch", async () => {
    const h = await grouped([pr(A, "OPS-87")], mentioned);
    const view = await h.service.act(ops(87), async () => {}, { kind: "chip", chip: { text: "acknowledged", tone: "neutral" } }, { key: ops(87), repo: `${JIRA}/OPS` });
    expect(card(view, ops(87))!.chips.map((chip) => chip.text)).toContain("acknowledged");
    await h.advance(SETTLES);
    expect((await now(h.service)).pending).toBe(0);
  });
});

describe("a source failing, starting or off", () => {
  it.each(["GitHub", "the issues'"])("FRESH-01: %s failing keeps the grouping, also after a restart, before any fetch", async (which) => {
    const h = await grouped([pr(A, "OPS-87")]);
    if (which === "GitHub") h.github.has.down.live = "down";
    else h.jira.has.down.live = "down";
    expect(doing(await h.service.get("live"))).toEqual([ops(87)]);
    const again = await h.again();
    expect([doing(again), nextUp(again)]).toEqual([[ops(87)], []]);
  });

  it("FRESH-01: one that's starting groups once it has answered, and what it then no longer knows doesn't lead", async () => {
    const h = await grouped([pr(A, "OPS-87")]);
    const state = { ...JSON.parse(JSON.stringify(h.saved.at(-1))), hosts: {} };
    const facts = assigned(87);
    const next = await grouped([pr(A, "OPS-87")], facts, { state });
    expect(await shown(next)).toEqual([ops(87)]);
    facts.assigned = [];
    next.jump(MINUTE);
    expect(doing(await next.service.get("live"))).toEqual([key(A)]);
    const quiet = (clock: () => number) => {
      const jira = issuesHost(JIRA, assigned(87), clock);
      jira.hold();
      return [jira];
    };
    const silent = await onGitHub({ mine: [pr(A, "OPS-87")] }, { state, mocks: quiet });
    expect(await shown(silent)).toEqual([key(A)]);
  });

  it("SRC-01, ATT-03: switched off, its issues lead nothing, and on again they do", async () => {
    const config: Record<string, unknown> = {};
    const h = await grouped([pr(A, "OPS-87")], assigned(87), { config });
    for (const [hostsOff, expected] of [
      [[JIRA], key(A)],
      [[], ops(87)],
      [["github.com"], undefined],
    ] as const) {
      config.hostsOff = hostsOff;
      await h.service.get("live");
      await settle();
      expect((await shown(h))[0]).toBe(expected);
    }
  });
});

describe("grouping isn't closing", () => {
  it("ATT-24, HIS-01: merging the change asks nothing about the issue, and History has the change by itself", async () => {
    const h = await grouped([pr(A, "OPS-87")]);
    const view = await h.service.act(ops(87), async () => {}, { kind: "finished" }, { key: key(A), repo: REPO });
    expect([doing(view), finished(view), nextUp(view), view.closeAsks]).toEqual([[], [key(A)], [ops(87)], []]);
    expect(wrapItems(view, [], new Date(START))).toEqual([]);
    h.github.has.history = { merged: [mergedChangeModel(key(A), at(0), { title: "t", url: "u", head: "feature/OPS-87", mergedBy: personAt("me") })] };
    await h.refresh({});
    const after = await h.service.get("history");
    expect([finished(after), after.history[0].children, after.closeAsks]).toEqual([[key(A)], [], []]);
  });
});

describe("what I do to a card led from elsewhere", () => {
  const target = { key: key(A), repo: REPO };

  it("SAFE-01, FRESH-02: is done at the target's source, which alone is fetched for it and ends it", async () => {
    const h = await grouped([pr(A, "OPS-87")]);
    const fetches = h.live.mock.calls.length;
    const view = await h.service.act(ops(87), async () => {}, { kind: "chip", chip: { text: "updating", tone: "neutral" } }, target);
    expect(card(view, ops(87))!.chips.map((chip) => chip.text)).toContain("updating");
    h.serve({ mine: [failing(A, "OPS-87")] });
    await h.advance(SETTLES);
    expect((await now(h.service)).pending).toBe(1);
    await h.advance(SETTLE_MS);
    expect(card(await now(h.service), ops(87))!.section).toBe("ci");
    expect((await now(h.service)).pending).toBe(0);
    expect(h.live.mock.calls.length).toBeLessThanOrEqual(fetches);
  });

  it.each([
    ["while the issue still leads it", true],
    ["once it no longer does", false],
  ])("FRESH-02, ATT-14: Undo finds it %s", async (_what, leads) => {
    const facts = assigned(87);
    const h = await grouped([pr(A, undefined, { head: "OPS-87", draft: true }), pr(B, "x")], facts);
    const draft = (view: AttentionView) =>
      cards(view)
        .find(({ number, key: of }) => number === A || of === ops(87))!
        .chips.map((chip) => chip.text);
    await h.service.act(ops(87), async () => {}, { kind: "chip", chip: { text: "ready for review", tone: "good" } }, target);
    if (!leads) facts.assigned = [];
    h.jump(1000);
    expect(draft(await h.service.get("live"))).toContain("ready for review");
    expect(draft(await h.service.act(ops(87), async () => {}, null, target))).not.toContain("ready for review");
  });

  it("FRESH-02: merging one of several keeps the rest of the card", async () => {
    const h = await grouped([pr(A, "OPS-87"), pr(B, "OPS-87")]);
    const view = await h.service.act(ops(87), async () => {}, { kind: "finished" }, target);
    expect([doing(view), beneath(view, ops(87))]).toEqual([[ops(87)], [key(B)]]);
  });

  it("ATT-08: dismissing it dismisses all of it: still so once ungrouped, until news, and Undo takes it all back", async () => {
    const facts = mentioned;
    const h = await grouped([pr(A, "OPS-87"), pr(B, "OPS-87")], { ...facts });
    const dismissed = await h.service.dismiss(ops(87));
    expect([doing(dismissed), dismissed.dismissed.doing]).toEqual([[], 1]);
    expect(doing(await h.again())).toEqual([]);
    expect(doing(await h.refresh({ mine: [pr(A, "OPS-87"), pr(B, "OPS-87", { comments: [messageModel(alice, "x", at(0))] })] }))).toEqual([ops(87)]);
    await h.refresh({ mine: [pr(A, "OPS-87"), pr(B, "OPS-87")] });
    expect(doing(await h.service.undismiss(ops(87)))).toEqual([ops(87)]);
  });

  it("ATT-08: a change dismissed before stays so under the issue, and one that wasn't brings it back", async () => {
    const facts: Partial<LiveData> = { assigned: [] };
    const h = await grouped([pr(A, "OPS-87")], facts);
    await h.service.dismiss(key(A));
    Object.assign(facts, assigned(87));
    h.jump(1000);
    expect(doing(await h.service.get("live"))).toEqual([]);
    expect(doing(await h.refresh({ mine: [pr(A, "OPS-87"), pr(B, "OPS-87")] }))).toEqual([ops(87)]);
    expect(doing(await h.refresh({ mine: [pr(A, "OPS-87")] }))).toEqual([]);
    expect(doing(await h.service.restoreDismissed("doing"))).toEqual([ops(87)]);
  });

  it("SES-03, SES-08: has the sessions of the issue and of each change, whichever started them", async () => {
    const view = await now((await grouped([pr(A, "OPS-87"), pr(B, "OPS-87")])).service);
    const agents = [agent("issue", ops(87)), agent("change", key(B)), agent("none", ops(88))];
    expect(
      itemSessions(agents, card(view, ops(87))!)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["change", "issue"]);
    expect(withInProgress(view, [agent("issue", ops(87), { kind: "start" })], []).started).toEqual([]);
  });

  it("FRESH-04: a turn in a session on the issue refreshes its change's source too", async () => {
    const h = await grouped([pr(A, "OPS-87")]);
    vi.mocked(h.paseo.sessions).mockResolvedValue({ agents: [startedAgent("a", ops(87)), paseoAgent("b")], workspaces: [] });
    await h.service.turnEnded({} as never, { id: "a", parentAgentId: null });
    h.serve({ mine: [failing(A, "OPS-87")] });
    await h.advance(SETTLE_MS);
    expect(card(await now(h.service), ops(87))!.section).toBe("ci");
  });

  it("ATT-22: a merged change's session stays out of Wrap up while the issue's other change is open, also after a restart", async () => {
    const h = await grouped([pr(A, "OPS-87"), pr(B, "OPS-87")]);
    const ended = endedModel(key(A), personAt("me"), { id: `PR_${A}`, title: `PR ${A}`, url: pr(A).url, head: `branch-${A}`, mergedAt: at(0), closedAt: at(0) });
    const found = (mine: Change[]): Found => ({ mine, ended: [ended] });
    const rows = (view: AttentionView) => wrapItems(view, [agent("a", key(A))], new Date(START)).map((item) => item.wrap.itemKey);
    // GitHub answered first at the start, before the issue led anything; its next refresh, with both open, has them grouped.
    await h.refresh({ mine: [pr(A, "OPS-87"), pr(B, "OPS-87")] });
    expect(rows(await h.refresh(found([pr(B, "OPS-87")])))).toEqual([]);
    expect(rows(await h.again())).toEqual([]);
    expect(rows(await h.refresh(found([])))).toEqual([key(A)]);
  });
});

describe("GitHub alone", () => {
  it("ATT-03: is shown as it is, whatever its branches and titles name, and with another source beside it that knows none of them", async () => {
    const found = [pr(A, "OPS-87", { title: "OPS-88", ...closes }), failing(B, "OPS-87", closes)];
    const alone = await now((await onGitHub({ mine: found })).service);
    const beside = await now((await grouped(found, {})).service);
    const plain = await now((await onGitHub({ mine: found.map((of) => ({ ...of, head: of.head.toLowerCase() })) })).service);
    expect(JSON.parse(JSON.stringify(alone.doing).replaceAll("OPS-87", "ops-87"))).toEqual(plain.doing);
    expect(beside.doing).toEqual(alone.doing);
  });
});
