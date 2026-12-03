import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../shared/attention";
import { GITHUB_HOST } from "../shared/identity";
import { EMPTY_LEDGER } from "./changes";
import { REPO } from "./mock/preview-github";
import { mockAdapter, mockHost } from "./mock/source";
import { STATE_VERSION } from "./store";
import { fixtureHas, noted, notedOn, plugin, settle, START } from "./test-harness";

// A session Attention Span started, archived in Paseo itself: History's notes on its work are acknowledged once no other
// session is open on it [HIS-07, ATT-22].

const AT = "2026-11-14T12:00:00.000Z";
const [PR, ISSUE, OTHER] = [103, 90, 104].map((number) => `${REPO}#${number}`); // my PR #103 for issue #90, as is #104
const labelled = (itemKey: string, marker = "attention-span") => ({ [marker]: "1", [`${marker}-item`]: itemKey });

interface Agent {
  id: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}

// Paseo's agents as the daemon gives them to plugins: label filters, archived ones only when asked for, two a page; with
// `fails`, lookups and lists that fail.
type Fails = { refresh?: boolean; list?: boolean };
function paseoWith(agents: Agent[], fails: Fails = {}) {
  return {
    projects: { list: async () => ({ projects: [] }) },
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (fails.refresh) throw new Error("offline");
          const agent = agents.find((other) => other.id === id);
          return agent ? { agent } : null;
        },
      }),
      list: async ({ filter, page }: { filter?: { labels?: Record<string, string>; includeArchived?: boolean }; page?: { cursor?: string } } = {}) => {
        if (fails.list) throw new Error("offline");
        const matching = agents.filter((agent) => (filter?.includeArchived || !agent.archivedAt) && Object.entries(filter?.labels ?? {}).every(([key, value]) => agent.labels?.[key] === value));
        const start = Number(page?.cursor ?? 0);
        const next = start + 2;
        return { entries: matching.slice(start, next).map((agent) => ({ agent })), pageInfo: { hasMore: next < matching.length, nextCursor: next < matching.length ? String(next) : null } };
      },
    },
  };
}

// The plugin on the made-up GitHub, where History notes bob reopened my PR #103, which is for issue #90, and dave merged #183.
async function watching() {
  const [reopened, merged] = noted.events;
  const onPr = { ...reopened, id: `reopened:F_103:${AT}`, subjectId: "F_103", key: PR, number: 103, title: "PR 103", url: `https://github.com/${PR}` };
  const github = mockHost("github", GITHUB_HOST, Date.now, { has: fixtureHas(GITHUB_HOST, new Date(START)) });
  const h = await plugin({
    adapters: [mockAdapter("github", Date.now, { hosts: [github] })],
    state: { version: STATE_VERSION, hosts: { [GITHUB_HOST]: { changes: { ...EMPTY_LEDGER, events: [onPr, merged] } } } },
  });
  const notes = async (paseo: unknown = paseoWith([])) => notedOn(await h.ask<AttentionView>("attention.get", { cached: true }, paseo));
  // Once the start's refreshes are in.
  await vi.waitFor(async () =>
    expect((await h.ask<AttentionView>("attention.get", { cached: true }, paseoWith([]))).feeds).toMatchObject({ live: { refreshing: false }, history: { refreshing: false } }),
  );
  expect(await notes()).toEqual(expect.arrayContaining([PR, `${REPO}#183`]));
  return {
    notes,
    // Paseo saying session "a", as it has it now, was archived at AT, with these other sessions about; once it's dealt with.
    // Paseo can't find it yet without `found`; or Paseo is `paseo`.
    async archived(
      session: Omit<Agent, "id">,
      others: Agent[] = [],
      { parent = null, fails = {}, found = true, paseo }: { parent?: string | null; fails?: Fails; found?: boolean; paseo?: unknown } = {},
    ) {
      h.emit("agent.archived", { agent: { id: "a", parentAgentId: parent }, archivedAt: AT }, paseo ?? paseoWith([...(found ? [{ id: "a", ...session }] : []), ...others], fails));
      await settle();
      return notes();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

describe("which archives acknowledge", () => {
  it.each([
    ["a session Attention Span started", true, labelled(PR), AT],
    ["one on the issue its work is for", true, labelled(ISSUE), AT],
    ["one started under the plugin's old name", true, labelled(PR, "github-inbox"), AT],
    ["a sub-agent", false, { ...labelled(PR), "paseo.parent-agent-id": "p" }, AT],
    ["a session without an item", false, {}, AT],
    ["a restored session", false, labelled(PR), null],
    ["a session archived again since", false, labelled(PR), "2026-11-14T13:00:00.000Z"],
  ])("HIS-07, ATT-22: %s, archived, acknowledges: %s", async (_what, acknowledges, labels, archivedAt) => {
    const h = await watching();
    expect((await h.archived({ labels, archivedAt })).includes(PR)).toBe(!acknowledges);
  });

  it("HIS-07, ATT-22: only that work's notes go", async () => {
    const h = await watching();
    expect(await h.archived({ labels: labelled(PR), archivedAt: AT })).toEqual([`${REPO}#183`]);
  });

  it.each([
    ["on another part of its work, whatever its case", false, [{ id: "b", labels: labelled("Acme/Shop#104"), archivedAt: null }]],
    ["on a later page", false, [...["x", "y", "z"].map((id) => ({ id, labels: labelled(`${REPO}#183`), archivedAt: null })), { id: "b", labels: labelled(OTHER), archivedAt: null }]],
    ["archived too", true, [{ id: "b", labels: labelled(OTHER), archivedAt: AT }]],
    ["on other work", true, [{ id: "b", labels: labelled("acme/other#9"), archivedAt: null }]],
  ])("ATT-22: with another session %s, it acknowledges: %s", async (_what, acknowledges, others) => {
    const h = await watching();
    expect((await h.archived({ labels: labelled(PR), archivedAt: AT }, others)).includes(PR)).toBe(!acknowledges);
  });

  it("ATT-22: a sub-agent's archive is never looked up", async () => {
    const h = await watching();
    expect(await h.archived({ labels: labelled(PR), archivedAt: AT }, [], { parent: "p", fails: { refresh: true, list: true } })).toContain(PR);
    expect(await h.notes(paseoWith([{ id: "a", labels: labelled(PR), archivedAt: AT }]))).toContain(PR);
  });
});

describe("an archive that can't be looked up yet", () => {
  it("HIS-07, ATT-22: one Paseo can't find, or can't list for, is tried again with the next request for the list", async () => {
    for (const found of [{ found: false }, { fails: { list: true } }]) {
      const h = await watching();
      const agents = [{ id: "a", labels: labelled(PR), archivedAt: AT }];
      expect(await h.archived(agents[0], [], found)).toContain(PR);
      await h.notes(paseoWith(agents));
      await vi.waitFor(async () => expect(await h.notes()).not.toContain(PR));
    }
  });

  it("HIS-07, ATT-22: one restored meanwhile is let go", async () => {
    const h = await watching();
    expect(await h.archived({ labels: labelled(PR), archivedAt: AT }, [], { fails: { list: true } })).toContain(PR);
    await h.notes(paseoWith([{ id: "a", labels: labelled(PR), archivedAt: null }]));
    await settle();
    await h.notes(paseoWith([{ id: "a", labels: labelled(PR), archivedAt: AT }]));
    await settle();
    expect(await h.notes()).toContain(PR);
  });

  it("ATT-22: one restored while it's decided holds it back", async () => {
    const h = await watching();
    const agents: Agent[] = [{ id: "a", labels: labelled(PR), archivedAt: AT }];
    const paseo = paseoWith(agents);
    const ref = paseo.agents.ref;
    paseo.agents.ref = (id) => ({
      refresh: async () => {
        const found = await ref(id).refresh();
        agents[0] = { ...agents[0], archivedAt: null }; // restored right after the lookup
        return found;
      },
    });
    expect(await h.archived(agents[0], [], { paseo })).toContain(PR);
  });
});
