import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { blocks } from "../shared/hosts";
import type { CliStatus, HostStatus, SetupStatus } from "../shared/setup";
import { GH } from "./github/setup";
import { setupStatus } from "./setup-status";
import { createStore, type Store } from "./store";

// A store in a folder of its own; gh's status as each test says.
let dir: string;
let store: Store;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "attention-span-setup-"));
  store = createStore(dir);
});

const github = (status: CliStatus | null): HostStatus => ({ host: "github.com", provider: "github", off: !status, cli: GH, status, covers: true });
const status = (gh: Partial<CliStatus>, error: string | null = null): SetupStatus => ({
  hosts: [github({ found: true, login: "me", error: null, ...gh })],
  config: { error, orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: [] }, fields: {}, followThreads: false, onlyQuestionsWait: false },
});

describe("setup", () => {
  it("SET-01: blocks while gh is missing or signed out, or config.json is broken", () => {
    expect(blocks(status({}))).toBe(false);
    expect(blocks(status({ found: false, login: null }))).toBe(true);
    expect(blocks(status({ login: null, error: "gh auth login" }))).toBe(true);
    expect(blocks(status({}, "config.json is invalid"))).toBe(true);
    // GitHub switched off isn't needed while another is on; alone, the checklist says so.
    expect(blocks({ ...status({}), hosts: [github(null), { ...github({ found: true, login: "me", error: null }), host: "git.example.com" }] })).toBe(false);
    expect(blocks({ ...status({}), hosts: [github(null)] })).toBe(true);
    // Nor is it while another is signed in.
    const signedOut = github({ found: true, login: null, error: "gh auth login" });
    expect(blocks({ ...status({}), hosts: [signedOut, { ...github({ found: true, login: "me", error: null }), host: "git.example.com" }] })).toBe(false);
    expect(blocks({ ...status({}), hosts: [signedOut, { ...github(null), host: "git.example.com" }] })).toBe(true);
  });

  it("SET-01: reports a broken config.json with the reason", async () => {
    await writeFile(join(dir, "config.json"), "{ not json");
    const result = await setupStatus(store, async () => ({ hosts: [github({ found: true, login: "me", error: null })] }));
    expect(result.hosts[0].status?.login).toBe("me");
    expect(result.config.error).toMatch(/Can't read .*config\.json/);
  });
});
