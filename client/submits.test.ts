import { QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { gitHub } from "../server/github/fake";
import { paseoCli, settle } from "../server/test-harness";
import { feedbackStart, newIssueStart } from "./starts";
import { type App, app } from "./test-app";
import { updateActions, updateQuery } from "./update-notice";

// What the sheets with a Start send, and the update notice's Update and Not now: what reached Paseo and the plugin's server,
// and what the screen shows once each is done [ISS-01, FB-01, UPD-01].

let site = gitHub({ now: Date.now });
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  // gh is the made-up GitHub's; Paseo's CLI is a test's script.
  return { ...real, spawn: (command: string, args: string[], options: object) => (command === "gh" ? site.spawn(args) : real.spawn(command, args, options)) };
});

beforeEach(() => {
  site = gitHub({ now: Date.now });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const opened = (a: App) => a.paseo.agents.filter((agent) => a.opened.includes(agent.id));

describe("New issue", () => {
  const sheet = (a: App, request: { workspaceId?: string; agentId?: string } = {}) =>
    newIssueStart(a.paseo.api as never, a.calls, {
      view: a.view(),
      repo: "acme/shop",
      codeRepo: "acme/shop",
      checkout: { repo: "acme/shop", projectId: "project-acme/shop", rootPath: "/src/acme/shop" },
      message: "Export fails when a month has no entries",
      profile: null,
      request,
      from: null,
      withContext: true,
    });

  it("ISS-01, FRESH-04: Start opens a session in my checkout of the repository, with my words, opens it, and the next sheet starts from that repository", async () => {
    site.repo("acme/shop");
    site.repo("acme/web");
    const a = await app({ config: { repos: ["acme/shop", "acme/web"] } });
    expect(await a.actions.startElsewhere(sheet(a))).toBe(true);
    const [agent] = opened(a);
    expect(a.paseo.workspaces.find((workspace) => workspace.id === agent.workspaceId)?.workspaceDirectory).toBe("/src/acme/shop");
    expect(agent.prompt).toContain("Export fails when a month has no entries");
    expect(agent.prompt).toContain("acme/shop");
    expect(a.view().newIssue).toMatchObject({ repo: "acme/shop", profileId: null });
  });

  it("ISS-01: a start Paseo refuses says why, opens nothing, and leaves the sheet open", async () => {
    const a = await app();
    a.paseo.api.workspaces.open = async () => {
      throw new Error("Paseo is restarting");
    };
    expect(await a.actions.startElsewhere(sheet(a))).toBe(false);
    expect([a.opened, a.errors()]).toEqual([[], ["Starting the session failed: Paseo is restarting"]]);
  });
});

describe("feedback", () => {
  it("FB-01: Start opens a session in a scratch folder of its own, told what I wrote and where it came from, and opens it", async () => {
    const a = await app();
    const make = feedbackStart(a.paseo.api as never, a.calls, {
      kind: "problem",
      title: "Feedback: Something's wrong",
      screen: { device: "desktop", platform: "web", theme: "dark", tab: "waiting", refreshError: null },
      message: "Waiting still shows a PR I merged",
      config: a.view().config,
    });
    expect(await a.actions.startElsewhere(make)).toBe(true);
    const [agent] = opened(a);
    expect(agent.prompt).toContain("Waiting still shows a PR I merged");
    expect(a.paseo.workspaces.find((workspace) => workspace.id === agent.workspaceId)?.workspaceDirectory).toMatch(/attention-span-feedback-/);
  });
});

describe("the update notice", () => {
  // The app with 0.5.0 on offer, its notice shown as the screen shows it.
  async function offered() {
    const a = await app();
    const cli = await paseoCli(a.server.dir);
    await cli.answers([{ id: "attention-span", outcome: "update", current: { currentRevision: "0.4.3", identity: { kind: "npm" } }, target: { kind: "npm", version: "0.5.0" } }]);
    const shown = new QueryObserver(a.queryClient, updateQuery(a.queryClient, a.calls, false));
    onTestFinished(shown.subscribe(() => {}));
    await vi.waitFor(() => expect(shown.getCurrentResult().data).toMatchObject({ latest: "0.5.0" }));
    return { ...a, cli, notice: () => shown.getCurrentResult().data, does: updateActions(a.queryClient, a.calls) };
  }

  it("UPD-01, FRESH-04: Not now hides it once it's done, and a check asked before can't bring it back", async () => {
    const a = await offered();
    // A check the server answered before, still on its way.
    const release = a.hold("update.check", "answered");
    void a.queryClient.refetchQueries({ queryKey: ["attention-span", "update"] });
    await settle();
    await a.does.notNow("0.5.0");
    expect(a.notice()).toBeNull();
    release();
    await settle();
    expect(a.notice()).toBeNull();
  });

  it("UPD-01, SAFE-01: Update asks Paseo to install the version on offer; one no longer on offer is refused", async () => {
    const a = await offered();
    await a.does.update("0.5.0");
    await vi.waitFor(async () => expect(await a.cli.asked()).toContainEqual(expect.stringMatching(/^plugin update attention-span .*0\.5\.0/)));
    await expect(a.does.update("0.4.9")).rejects.toThrow("0.4.9 isn't the update on offer any more. Check again.");
  });
});
