import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { blocks } from "../shared/hosts";
import { GITHUB_HOST } from "../shared/identity";
import type { SetupStatus } from "../shared/setup";
import { type MockAdapter, mockAdapter, mockHost } from "./mock/source";
import { HOST, plugin } from "./test-harness";

// Whether the setup checklist stands in the way, as the app asks for it [SET-01].

type Signed = "me" | null | "missing";
// The checklist's status with gh signed in as `github` says, missing, or signed out, and a GitLab at HOST beside it where
// `gitlab` says; these switched off.
async function checklist(github: Signed, { gitlab, off = [] }: { gitlab?: Signed; off?: string[] } = {}) {
  const made = (provider: "github" | "gitlab", host: string, signed: Signed): MockAdapter => {
    const adapter = mockAdapter(provider, Date.now, { hosts: [mockHost(provider, host, Date.now, { has: { login: signed === "missing" ? null : signed } })] });
    return signed === "missing" ? { ...adapter, source: (at) => ({ ...adapter.source(at), cliStatus: async () => ({ found: false, login: null, error: null }) }) } : adapter;
  };
  const h = await plugin({ config: { hostsOff: off }, adapters: [made("github", GITHUB_HOST, github), ...(gitlab === undefined ? [] : [made("gitlab", HOST, gitlab)])] });
  return { ...h, status: () => h.ask<SetupStatus>("setup.status") };
}
const due = async (...args: Parameters<typeof checklist>) => blocks(await (await checklist(...args)).status());

describe("the setup checklist", () => {
  it.each<[string, Signed, Parameters<typeof checklist>[1], boolean]>([
    ["signed in to GitHub", "me", {}, false],
    ["without gh", "missing", {}, true],
    ["signed out of GitHub", null, {}, true],
    ["with GitHub switched off and another on", "me", { gitlab: "me", off: [GITHUB_HOST] }, false],
    ["with GitHub switched off alone", "me", { off: [GITHUB_HOST] }, true],
    ["signed out of GitHub and in to another", null, { gitlab: "me" }, false],
    ["signed out of GitHub, with the other switched off", null, { gitlab: "me", off: [HOST] }, true],
  ])("SET-01: %s, it's due: %s", async (_what, github, beside, shown) => {
    expect(await due(github, beside)).toBe(shown);
  });

  it("SET-01: with config.json broken it's due, saying why, and still says who I am on GitHub", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // as the refreshes fail for it
    const h = await checklist("me");
    await writeFile(join(h.dir, "config.json"), "{ not json");
    const status = await h.status();
    expect(blocks(status)).toBe(true);
    expect(status.config.error).toMatch(/Can't read .*config\.json/);
    expect(status.hosts[0].status?.login).toBe("me");
  });
});
