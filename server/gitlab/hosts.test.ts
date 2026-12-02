import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostLines, hostRows, uncheckedLines } from "../../shared/hosts";
import { item } from "../../shared/test-builders";
import { type CliAnswer, NoAnswer } from "../cli";
import { gitLabHost } from "./source";
import { NoGlab, type RunGlab, runGlab } from "./glab";
import { at, doing, harness, MINUTE, never, now } from "../test-harness";

// Which GitLab host is listed and what Settings says of it, with a made-up glab.

const SELF = "git.example.com";
type Host = Record<string, unknown> & { host: string; state: string };
const signedIn = (host: string, user = "me"): Host => ({ host, state: "success", user, token_source: "keyring", api_endpoint: `https://${host}/api/v4/` });
const failed = (host: string, error: string, token_source = "keyring"): Host => ({ host, state: "error", error, token_source });
const json = (body: unknown, code = 0): CliAnswer => ({ code, stdout: JSON.stringify(body), stderr: "" });
const none = json({ error: { message: "not authenticated with glab; run `glab auth login` to authenticate" } }, 1);

// glab as it's signed in, for the first of them: a test changes `host` and `hosts`, or `broken` to what every call but that for
// its host comes to. Each token's scopes by its host.
function machine(...hosts: Host[]) {
  const glab = { host: hosts[0]?.host ?? "gitlab.com", hosts, missing: false, broken: null as Error | CliAnswer | null, scopes: {} as Record<string, string[]> };
  const run: RunGlab = async (args) => {
    if (glab.missing) throw new NoGlab();
    if (args[0] === "config") return { code: 0, stdout: `${glab.host}\n`, stderr: "" };
    if (glab.broken instanceof Error) throw glab.broken;
    if (glab.broken) return glab.broken;
    const named = args.indexOf("--hostname");
    if (named < 0) throw new Error(`Asked of every host: ${args.join(" ")}`);
    const host = args[named + 1];
    if (args[0] === "auth") {
      const found = glab.hosts.filter((of) => of.host === host);
      return found.length ? json({ hosts: found }, found.every(({ state }) => state === "success") ? 0 : 1) : none;
    }
    if (args.includes("personal_access_tokens/self") && glab.scopes[host]) return json({ scopes: glab.scopes[host] });
    return json({ message: "404 Not Found" }, 1);
  };
  return { glab, run };
}

async function started({ run }: { run: RunGlab }, options: { state?: unknown; config?: Record<string, unknown> } = {}) {
  const h = harness(options.config, undefined, { adapters: [gitLabHost(run)], state: options.state });
  await h.start();
  return h;
}
type Started = Awaited<ReturnType<typeof started>>;
const saved = (h: Started) => JSON.parse(JSON.stringify(h.saved.at(-1)));
const listed = async ({ service }: Pick<Started, "service">) => (await service.hosts()).map(({ host }) => host);
const row = async ({ service }: Pick<Started, "service">, host: string) => hostRows(await service.hosts(), { orgs: [], repos: [] }, new Set()).find((of) => of.host === host);
// What Settings and the checklist say besides the hosts' rows.
const unchecked = ({ service }: Started) => uncheckedLines(service);
// What was saved of a host listed before, with one merge request.
const before = (host: string) => ({
  provider: "gitlab",
  account: "me",
  live: { fetchedAt: at(-MINUTE), attention: { login: "me", items: [item(`${host}/acme/shop!7`, "ci")], assigned: [], unclaimed: [], projects: [] } },
});

afterEach(() => (vi.restoreAllMocks(), vi.unstubAllEnvs()));
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

describe("GitLab's host", () => {
  it.each(["gitlab.com", SELF])("SRC-01, SRC-07: %s is listed beside GitHub where glab is for it, as who I am there, and no other it's signed in to", async (host) => {
    quiet();
    const others = ["gitlab.com", SELF, "old.example.com"].filter((other) => other !== host);
    const h = await started(machine(signedIn(host, "me-there"), ...others.map((other) => signedIn(other))));
    expect(await listed(h)).toEqual(["github.com", host]);
    expect((await row(h, host))!.text).toContain("Signed in as me-there with glab");
    expect((await now(h.service)).hosts).toMatchObject({ [host]: { provider: "gitlab" } });
  });

  it.each([
    [`https://${SELF}/`, SELF],
    ["Git.Example.com", SELF],
    ["github.com", null],
    [`https://${SELF}:8443`, null],
  ])("SRC-07: glab's host set as %s lists %s", async (set, host) => {
    quiet();
    const on = machine(signedIn(SELF), signedIn("github.com"));
    on.glab.host = set;
    const h = await started(on);
    expect(await listed(h)).toEqual(["github.com", ...(host ? [host] : [])]);
    expect(unchecked(h)).toEqual([]);
  });

  it("SRC-07: glab is asked outside any repository, whose own host it would go by", async () => {
    const bin = mkdtempSync(join(tmpdir(), "attention-span-glab-"));
    try {
      writeFileSync(join(bin, "glab"), `#!/bin/sh\n[ -e "$PWD/.git" ] && echo repo.example.com || echo ${SELF}\n`);
      chmodSync(join(bin, "glab"), 0o755);
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      expect((await runGlab(["config", "get", "host"], { timeoutMs: 10_000 })).stdout.trim()).toBe(SELF);
    } finally {
      rmSync(bin, { recursive: true });
    }
  });

  it.each<[string, (on: ReturnType<typeof machine>) => void]>([
    ["isn't installed", (on) => void (on.glab.missing = true)],
    ["isn't signed in there", (on) => void (on.glab.hosts = [signedIn("old.example.com")])],
    ["was turned away there", (on) => void (on.glab.hosts = [failed("gitlab.com", "401 Unauthorized")])],
    ["has no token for it", (on) => void (on.glab.hosts = [failed("gitlab.com", "no token found", "none")])],
  ])("SET-01: where glab %s and never was, GitLab isn't mentioned", async (_how, change) => {
    quiet();
    const on = machine();
    change(on);
    const h = await started(on);
    expect(await listed(h)).toEqual(["github.com"]);
    expect(unchecked(h)).toEqual([]);
    expect((await now(h.service)).feeds.live.error).toBeNull();
  });

  it.each<[string, (on: ReturnType<typeof machine>) => void, RegExp]>([
    ["signed out", (on) => void (on.glab.hosts = [signedIn("gitlab.com")]), /Sign in to git\.example\.com.*glab auth login --hostname git\.example\.com/],
    ["turned away", (on) => void (on.glab.hosts = [failed(SELF, "401 Unauthorized")]), /Sign in to git\.example\.com.*401 Unauthorized/],
    ["left without glab", (on) => void (on.glab.missing = true), /Install the GitLab CLI/],
  ])("SET-01, SRC-07: a self-managed host %s stays listed and says so, after a restart too, and GitHub's lists go on", async (_how, change, says) => {
    quiet();
    const on = machine(signedIn(SELF));
    const first = await started(on);
    change(on);
    await first.service.look();
    for (const h of [first, await started(on, { state: saved(first) })]) {
      expect(await listed(h)).toEqual(["github.com", SELF]);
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

  it("SRC-07: one switched off before it was ever fetched is still there to switch on once signed out, after a restart too, GitHub off as well", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"));
    const config = { hostsOff: ["gitlab.com", "github.com"] };
    const first = await started(on, { config });
    on.glab.hosts = [];
    await first.service.look();
    for (const h of [first, await started(on, { config, state: saved(first) })]) expect((await h.service.hosts()).find(({ host }) => host === "gitlab.com")).toMatchObject({ off: true });
  });

  it("SRC-01, PRIV-01: another host glab is for since is listed instead, after a restart too, and what was saved of the last is there when it's back", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"), signedIn(SELF));
    const h = await started(on, { state: { hosts: { "gitlab.com": before("gitlab.com") } } });
    const shows = async (of: Started) => doing(await now(of.service)).filter((key) => key.includes("/acme/shop!"));
    expect(await shows(h)).toEqual(["gitlab.com/acme/shop!7"]);
    on.glab.host = SELF;
    await h.advance(61 * MINUTE);
    on.glab.missing = true;
    for (const of of [h, await started(on, { state: saved(h) })]) {
      expect(await listed(of)).toEqual(["github.com", SELF]);
      expect(await shows(of)).toEqual([]);
    }
    Object.assign(on.glab, { host: "gitlab.com", missing: false, broken: new Error("GitLab didn't answer within 10 s") });
    await h.service.look();
    expect(await listed(h)).toEqual(["github.com", "gitlab.com"]);
    expect(await shows(h)).toEqual(["gitlab.com/acme/shop!7"]);
  });
});

describe("a glab that can't tell", () => {
  it("FRESH-01, SRC-01: one that doesn't answer keeps nothing waiting: GitHub shows, and what was saved of GitLab", async () => {
    const h = await started({ run: never }, { state: { hosts: { "gitlab.com": before("gitlab.com") } } });
    expect(doing(await now(h.service))).toContain("gitlab.com/acme/shop!7");
    expect(doing(await now(h.service)).length).toBeGreaterThan(1);
  });

  const ways: [string, Error | CliAnswer][] = [
    ["times out", new Error("GitLab didn't answer within 10 s")],
    ["answers with something else", { code: 1, stdout: "", stderr: "panic:\n  nil" }],
    ["answers with no JSON", { code: 0, stdout: "Logged in", stderr: "" }],
    ["can't reach it", json({ hosts: [failed(SELF, "dial tcp: connection refused")] }, 1)],
  ];
  it.each(ways)("SRC-01: one that %s changes nothing once a host is listed, neither while running nor after a restart", async (_how, broken) => {
    quiet();
    const on = machine(signedIn(SELF));
    const first = await started(on);
    on.glab.broken = broken;
    await first.service.look();
    for (const h of [first, await started(on, { state: saved(first) })]) {
      expect(await listed(h)).toEqual(["github.com", SELF]);
      expect(unchecked(h)).toEqual([]);
    }
  });

  it.each(ways)("SET-01: one that %s is said in one line where nothing is known, with no host, until it can tell on the schedule", async (_how, broken) => {
    quiet();
    const on = machine(signedIn(SELF));
    on.glab.broken = broken;
    const h = await started(on, { config: { refreshMinutes: 60 } });
    expect(await listed(h)).toEqual(["github.com"]);
    const [line] = unchecked(h);
    expect(line).toMatch(/^GitLab couldn't be checked: ./);
    expect(line).not.toMatch(/\n|exited with 0/);
    const checklist = async () => hostLines({ hosts: await h.service.hosts(), unchecked: h.service.unchecked, config: {} as never }).map(({ title }) => title);
    expect(await checklist()).toContain(line);
    on.glab.broken = null;
    await h.advance(61 * MINUTE);
    expect(await listed(h)).toEqual(["github.com", SELF]);
    expect(await checklist()).not.toContain(line);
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

  it.each([new NoAnswer("GitLab", 10_000), json({ hosts: [failed("gitlab.com", "dial tcp: i/o timeout")] }, 1)])(
    "SET-01: a check that timed out isn't said to be a sign-in that's missing",
    async (broken) => {
      quiet();
      const on = machine(signedIn("gitlab.com"));
      const h = await started(on);
      on.glab.broken = broken;
      const { text, help } = (await row(h, "gitlab.com"))!;
      expect([text, help]).toEqual([expect.stringMatching(/^GitLab couldn't be checked: .*(didn't answer|timeout)/), null]);
    },
  );

  it("SET-01, GH-01: its sign-in is asked no more than once each time Settings opens, and as it's now", async () => {
    quiet();
    const on = machine(signedIn("gitlab.com"));
    let asked = 0;
    const h = await started({ run: (args, options) => ((asked += Number(args[0] === "auth")), on.run(args, options)) });
    for (const user of ["me", "other"]) {
      on.glab.hosts = [signedIn("gitlab.com", user)];
      asked = 0;
      const { hosts } = await h.service.setup();
      expect(asked).toBeLessThanOrEqual(1);
      expect(hosts.find(({ host }) => host === "gitlab.com")?.status?.login).toBe(user);
    }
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
});
