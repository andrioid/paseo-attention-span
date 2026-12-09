import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateNotice } from "../shared/update";
import { paseoCli, plugin } from "../server/test-harness";
import { feedbackStart } from "./starts";
import { app } from "./test-app";

// Feedback from the bottom of a tab, and the update notice [FB-01, UPD-01].

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()));

describe("feedback", () => {
  it("FB-01: Start opens a session in a scratch folder, told to ask until clear and post only once I approve, my words, the screen, and a failed refresh without whose repository or host", async () => {
    const a = await app({ has: {} });
    const screen = { device: "phone" as const, platform: "ios", theme: "dark" as const, tab: "waiting" as const, refreshError: "git.example.com: GitHub left something out of acme/shop#1." };
    const make = feedbackStart(a.paseo.api as never, a.calls, { kind: "problem", title: "Feedback", screen, message: "Waiting shows a PR\nthat I merged", config: a.view().config });
    expect(await a.actions.startElsewhere(make)).toBe(true);
    const agent = a.paseo.agents.find((one) => a.opened.includes(one.id))!;
    expect(a.paseo.workspaces.find((workspace) => workspace.id === agent.workspaceId)?.workspaceDirectory).toMatch(/attention-span-feedback-/);
    expect(agent.prompt).toContain("> Waiting shows a PR\n> that I merged");
    expect(agent.prompt).toMatch(/phone \(ios\), dark theme, opened from the waiting tab, the last refresh failed: …/);
    for (const rule of [/one question at a time/, /post only after/]) expect(agent.prompt).toMatch(rule);
    expect(agent.prompt!.replaceAll("andrioid/", "")).not.toMatch(/acme|shop|example\.com/);
  });

  it("FB-01: the session reads the plugin's source where Paseo installed it, a copy found by its manifest, else from GitHub", async () => {
    const h = await plugin();
    expect(await h.ask("feedback.info")).toMatchObject({ source: null });
    await paseoCli(h.dir, "attention-span-dev");
    expect(await h.ask("feedback.info")).toMatchObject({ source: `${h.dir}/paseo-home/attention-span-dev` });
  });
});

describe("the update notice", () => {
  const HOUR = 3_600_000;
  const offer = (current: string, target: object, outcome = "update", kind = "npm") => [{ id: "attention-span", outcome, current: { currentRevision: current, identity: { kind } }, target }];
  // The plugin installed in Paseo from npm, with Paseo's CLI made up, on a clock that moves only when told.
  async function installed() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-14T12:00:00Z"));
    const h = await plugin();
    const cli = await paseoCli(h.dir);
    return { ...h, ...cli, notice: () => h.ask<UpdateNotice | null>("update.check") };
  }

  it("UPD-01: a newer version is offered with what changed, and none when I'm current or Paseo installed from a directory", async () => {
    const h = await installed();
    const [old, next] = ["0c6bc21d884cc5e430a70d30ca112e71d6828277", "476d3e5aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];
    const compare = `https://github.com/andrioid/paseo-attention-span/compare/${old}...${next}`;
    await h.answers([{ ...offer(old, { kind: "git", commit: next }, "update", "git")[0], links: [compare] }]);
    expect(await h.notice()).toMatchObject({ current: "0c6bc21", latest: "476d3e5", notes: compare });
    for (const [answer, ms] of [
      [offer("0.4.3", { kind: "npm", version: "0.4.3" }, "current"), 12 * HOUR],
      [offer("0.4.3", { kind: "npm", version: "0.5.0" }, "local"), 12 * HOUR],
    ] as const) {
      await h.answers(answer);
      vi.setSystemTime(Date.now() + ms);
      expect(await h.notice()).toBeNull();
    }
  });

  it("UPD-01, SAFE-01: Update installs the version on offer, pinned to it; one no longer on offer is refused", async () => {
    const h = await installed();
    await h.answers(offer("0.4.3", { kind: "npm", version: "0.5.0" }));
    await h.notice();
    await expect(h.ask("update.apply", { latest: "0.4.9" })).rejects.toThrow("0.4.9 isn't the update on offer any more. Check again.");
    await h.ask("update.apply", { latest: "0.5.0" });
    await vi.waitFor(async () => expect((await h.asked()).filter((line) => !line.includes("--check"))).toEqual([expect.stringMatching(/^plugin update attention-span --version 0\.5\.0 /)]));
  });

  it("UPD-01: Not now hides it, also after a restart, until a newer one", async () => {
    const h = await installed();
    await h.answers(offer("0.4.3", { kind: "npm", version: "0.5.0" }));
    await h.ask("update.skip", { latest: "0.5.0" });
    const again = await plugin({ dir: h.dir });
    expect([await h.notice(), await again.ask("update.check")]).toEqual([null, null]);
    await h.answers(offer("0.4.3", { kind: "npm", version: "0.6.0" }));
    vi.setSystemTime(Date.now() + 12 * HOUR);
    expect(await again.ask("update.check")).toMatchObject({ latest: "0.6.0" });
  });
});
