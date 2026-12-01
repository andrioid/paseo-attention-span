import { afterEach, describe, expect, it, vi } from "vitest";
import { hostLines, hostRows } from "../shared/hosts";
import { gitLabHosts } from "./gitlab-source";
import { NoGlab, type GlabAnswer, type RunGlab } from "./glab";
import { harness, now } from "./test-harness";

// Which GitLab hosts are listed and what Settings says of them, with a made-up glab.

const SELF = "git.example.com";
type Host = Record<string, unknown> & { host: string; state: string };
const signedIn = (host: string, user = "me"): Host => ({ host, state: "success", user, token_source: "keyring", api_endpoint: `https://${host}/api/v4/` });
const failed = (host: string, error: string, token_source = "keyring"): Host => ({ host, state: "error", error, token_source });
const json = (body: unknown, code = 0): GlabAnswer => ({ code, stdout: JSON.stringify(body), stderr: "" });
const none = json({ error: { message: "no GitLab instances have been authenticated with glab; run `glab auth login` to authenticate" } }, 1);

// glab as it's signed in: a test changes `hosts`, or `broken` to what every call comes to. Each token's scopes by its host.
function machine(...hosts: Host[]) {
  const glab = { hosts, broken: null as Error | GlabAnswer | null, scopes: {} as Record<string, string[]> };
  const run: RunGlab = async (args) => {
    if (glab.broken instanceof Error) throw glab.broken;
    if (glab.broken) return glab.broken;
    const named = args.indexOf("--hostname");
    const host = named < 0 ? null : args[named + 1];
    if (args[0] === "auth") {
      const found = glab.hosts.filter((of) => !host || of.host === host);
      return found.length ? json({ hosts: found }, found.every(({ state }) => state === "success") ? 0 : 1) : none;
    }
    if (host && args.includes("personal_access_tokens/self") && glab.scopes[host]) return json({ scopes: glab.scopes[host] });
    return json({ message: "404 Not Found" }, 1);
  };
  return { glab, run };
}

async function started({ run }: ReturnType<typeof machine>, options: { state?: unknown; config?: Record<string, unknown> } = {}) {
  const h = harness(options.config, undefined, { adapters: [gitLabHosts(run)], state: options.state });
  await h.start();
  return h;
}
type Started = Awaited<ReturnType<typeof started>>;
const listed = async ({ service }: Pick<Started, "service">) => (await service.hosts()).map(({ host }) => host);
const row = async ({ service }: Pick<Started, "service">, host: string) => hostRows(await service.hosts(), { orgs: [], repos: [] }, new Set()).find((of) => of.host === host);

afterEach(() => vi.restoreAllMocks());
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

describe("GitLab hosts", () => {
  it("SRC-01, SRC-07: every host glab is signed in to is listed beside GitHub, as who I am there, and one that never was isn't", async () => {
    quiet();
    const h = await started(machine(signedIn("gitlab.com"), signedIn(SELF, "me-there"), failed("old.example.com", "401 Unauthorized")));
    expect(await listed(h)).toEqual(["github.com", "gitlab.com", SELF]);
    expect((await row(h, SELF))!.text).toContain("Signed in as me-there with glab");
    expect((await now(h.service)).hosts).toMatchObject({ "gitlab.com": { provider: "gitlab" }, [SELF]: { provider: "gitlab" } });
  });

  it("SRC-07: GitHub's own host isn't taken for GitLab's, whatever glab has in its config", async () => {
    quiet();
    expect(await listed(await started(machine(signedIn("github.com"))))).toEqual(["github.com"]);
  });

  it.each<[string, Error | GlabAnswer]>([
    ["isn't installed", new NoGlab()],
    ["isn't signed in anywhere", none],
  ])("SET-01: where glab %s and never was, GitLab isn't mentioned", async (_how, broken) => {
    quiet();
    const on = machine();
    on.glab.broken = broken;
    const h = await started(on);
    expect(await listed(h)).toEqual(["github.com"]);
    expect((await now(h.service)).feeds.live.error).toBeNull();
  });

  it.each<[string, (on: ReturnType<typeof machine>) => void, RegExp]>([
    ["signed out", (on) => void (on.glab.hosts = [signedIn("gitlab.com")]), /Sign in to git\.example\.com.*glab auth login --hostname git\.example\.com/],
    ["turned away", (on) => void (on.glab.hosts = [signedIn("gitlab.com"), failed(SELF, "401 Unauthorized")]), /Sign in to git\.example\.com.*401 Unauthorized/],
    ["left without glab", (on) => void (on.glab.broken = new NoGlab()), /Install the GitLab CLI/],
  ])("SET-01, SRC-07: a self-managed host %s stays listed and says so, after a restart too, and GitHub's lists go on", async (_how, change, says) => {
    quiet();
    const on = machine(signedIn("gitlab.com"), signedIn(SELF));
    const before = await started(on);
    const state = () => JSON.parse(JSON.stringify(before.saved.at(-1)));
    change(on);
    await before.service.look();
    for (const h of [before, await started(on, { state: state() })]) {
      expect(await listed(h)).toContain(SELF);
      expect(await row(h, SELF)).toMatchObject({ on: true, text: expect.stringMatching(says) });
      const setup = hostLines({ hosts: await h.service.hosts(), config: {} as never });
      expect(setup.some(({ key, state: is }) => key.startsWith(SELF) && is === "missing")).toBe(true);
      expect((await now(h.service)).doing.length).toBeGreaterThan(0);
    }
  });

  it("SRC-01: a saved host that isn't known to be GitLab's isn't listed as one", async () => {
    quiet();
    const h = await started(machine(signedIn("gitlab.com")), { state: { hosts: { "jira.example.com": {} } } });
    expect(await listed(h)).toEqual(["github.com", "gitlab.com"]);
  });

  it.each<[string, Error | GlabAnswer]>([
    ["times out", new Error("GitLab didn't answer within 10 s")],
    ["answers with something else", { code: 1, stdout: "", stderr: "panic" }],
  ])("SRC-01: a check that %s changes nothing, neither while running nor after a restart", async (_how, broken) => {
    quiet();
    const on = machine(signedIn("gitlab.com"), signedIn(SELF));
    const h = await started(on);
    on.glab.broken = broken;
    await h.service.look();
    expect(await listed(h)).toEqual(["github.com", "gitlab.com", SELF]);
    const again = await started(on, { state: JSON.parse(JSON.stringify(h.saved.at(-1))) });
    expect(await listed(again)).toEqual(["github.com", "gitlab.com", SELF]);
  });

  it("SRC-07: one switched off before glab was last seen stays off, and is still there to switch on", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"));
    const h = await started(on, { config: { hostsOff: ["gitlab.com"] } });
    on.glab.broken = new NoGlab();
    await h.service.look();
    expect((await h.service.hosts()).find(({ host }) => host === "gitlab.com")).toMatchObject({ off: true });
  });
});

describe("what Settings says of a GitLab sign-in", () => {
  it("SET-01: a token the daemon can't get at reads as signed out, and may be in a keyring; keeping it in plain text isn't suggested", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"));
    const h = await started(on);
    on.glab.hosts = [failed("gitlab.com", "401 Unauthorized", "none")];
    const { text, help } = (await row(h, "gitlab.com"))!;
    expect(text).toMatch(/Sign in to GitLab.*keyring/);
    expect(text).not.toContain("insecure");
    expect(help).toMatchObject({ command: "glab auth login --hostname gitlab.com" });
  });

  it.each([
    [["read_api", "read_user"], true],
    [["api"], false],
    [["read_api", "api"], false],
    [["granular"], false],
    [undefined, false],
  ])("SET-01, SAFE-01: a token with scopes %j is said to read only: %s", async (scopes, said) => {
    quiet();
    const on = machine(signedIn("gitlab.com"));
    if (scopes) on.glab.scopes["gitlab.com"] = scopes;
    const { text } = (await row(await started(on), "gitlab.com"))!;
    expect(text).toContain("Signed in as me");
    expect(text.includes("can read but not write")).toBe(said);
  });

  it("SET-01: one host that's down doesn't keep another's row from saying how it is", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"), signedIn(SELF));
    const h = await started(on);
    on.glab.hosts = [signedIn("gitlab.com"), failed(SELF, "dial tcp: connection refused")];
    expect((await row(h, "gitlab.com"))!.text).toContain("Signed in as me");
    expect((await row(h, SELF))!.text).toContain("connection refused");
  });
});
