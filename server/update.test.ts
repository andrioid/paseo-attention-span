import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateNotice } from "../shared/update";
import { plugin } from "./test-harness";

// The update notice, as the app asks for it, from what Paseo's CLI says it would install [UPD-01].

const HOUR = 3_600_000;
// What `paseo plugin update attention-span --check --json` says: `outcome` for this plugin, from 0.4.3 to `latest` on npm.
const checked = (latest: string, outcome = "update", id = "attention-span") => [
  { id: "other-plugin", outcome: "update", current: { currentRevision: "1.0.0" }, target: { kind: "npm", version: "2.0.0" } },
  { id, outcome, current: { currentRevision: "0.4.3", identity: { kind: "npm" } }, target: { kind: "npm", version: latest } },
];

// The plugin, installed in Paseo from npm under `id`, with Paseo's CLI made up: it answers a check with what `answers` says now,
// and an update with what `installs` says; each time it's run it notes what it was asked.
async function installed(id = "attention-span") {
  const h = await plugin();
  const home = join(h.dir, "paseo-home");
  await mkdir(join(home, id), { recursive: true });
  await writeFile(join(home, id, "paseo-plugin.json"), JSON.stringify({ id: "attention-span" }));
  await writeFile(join(home, "config.json"), JSON.stringify({ plugins: { [id]: { source: "npm", path: join(home, id) } } }));
  const cli = join(h.dir, "paseo");
  const file = (name: string) => join(h.dir, `cli-${name}`);
  await writeFile(
    cli,
    `#!/bin/sh
case " $* " in
  *" --check "*) echo "$*" >> "${file("asked")}"; cat "${file("check")}"; exit "$(cat "${file("check-exit")}")";;
  *) echo "$*" >> "${file("asked")}"; cat "${file("install")}"; exit "$(cat "${file("install-exit")}")";;
esac
`,
  );
  await chmod(cli, 0o755);
  const answers = async (output: unknown, exit = 0) => (await writeFile(file("check"), typeof output === "string" ? output : JSON.stringify(output)), writeFile(file("check-exit"), String(exit)));
  const installs = async (output: unknown, exit = 0) => (await writeFile(file("install"), typeof output === "string" ? output : JSON.stringify(output)), writeFile(file("install-exit"), String(exit)));
  const asked = async () => (await readFile(file("asked"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  await installs([{ id: "attention-span", outcome: "updated" }]);
  const notice = () => h.ask<UpdateNotice | null>("update.check");
  return { ...h, answers, installs, asked, checks: async () => (await asked()).filter((line) => line.includes("--check")).length, notice };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-11-14T12:00:00Z"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("the update notice", () => {
  it("UPD-01: offers what Paseo would install, with the command to run, asking Paseo once for callers at the same time and at most every 12 hours", async () => {
    const h = await installed();
    await h.answers(checked("0.5.0"));
    const [a, b] = await Promise.all([h.notice(), h.notice()]);
    expect([a, b]).toEqual([expect.objectContaining({ current: "0.4.3", latest: "0.5.0", command: "paseo plugin update attention-span" }), expect.objectContaining({ latest: "0.5.0" })]);
    expect(await h.checks()).toBeLessThanOrEqual(1);
    await h.answers(checked("0.6.0"));
    later(11 * HOUR);
    expect((await h.notice())?.latest).toBe("0.5.0");
    later(HOUR);
    expect((await h.notice())?.latest).toBe("0.6.0");
  });

  it("UPD-01, FB-01: names the ID a copy is installed under", async () => {
    const h = await installed("attention-span-dev");
    await h.answers(checked("0.5.0", "update", "attention-span-dev"));
    expect(await h.notice()).toMatchObject({ latest: "0.5.0", command: "paseo plugin update attention-span-dev" });
  });

  it.each([
    ["already up to date", checked("0.4.3", "current")],
    ["installed from a directory, which Paseo never updates", checked("0.5.0", "local")],
  ])("UPD-01: there's none when it's %s", async (_what, answer) => {
    const h = await installed();
    await h.answers(answer);
    expect(await h.notice()).toBeNull();
  });

  it("UPD-01: a check that fails shows none and is tried again after an hour", async () => {
    const h = await installed();
    await h.answers("Error: connect ECONNREFUSED", 1);
    expect(await h.notice()).toBeNull();
    await h.answers(checked("0.5.0"));
    later(HOUR - 1);
    expect(await h.notice()).toBeNull();
    later(1);
    expect((await h.notice())?.latest).toBe("0.5.0");
    expect(await h.checks()).toBeLessThanOrEqual(2);
  });

  it("UPD-01: Not now on one hides it, also after a restart, until a newer one", async () => {
    const h = await installed();
    await h.answers(checked("0.5.0"));
    await h.ask("update.skip", { latest: "0.5.0" });
    expect(await h.notice()).toBeNull();
    const again = await plugin({ dir: h.dir });
    expect(await again.ask("update.check")).toBeNull();
    await h.answers(checked("0.6.0"));
    later(12 * HOUR);
    expect(await again.ask("update.check")).toMatchObject({ latest: "0.6.0" });
  });
});

describe("Update", () => {
  it("SAFE-01, UPD-01: installs only the version on offer, pinned to it", async () => {
    const h = await installed();
    await h.answers(checked("0.5.0"));
    await expect(h.ask("update.apply", { latest: "0.4.9" })).rejects.toThrow("0.4.9 isn't the update on offer any more. Check again.");
    await h.ask("update.apply", { latest: "0.5.0" });
    await vi.waitFor(async () => expect((await h.asked()).filter((line) => !line.includes("--check"))).toEqual([expect.stringMatching(/^plugin update attention-span --version 0\.5\.0 --json/)]));
  });

  it.each([
    [
      "Paseo's reason for this plugin",
      [{ id: "attention-span", outcome: "error", links: [], error: "Registry updates use only the reviewed registry pin" }],
      1,
      "Registry updates use only the reviewed registry pin",
    ],
    ["the last line it printed", "npm ERR! network\nnpm ERR! request to registry.npmjs.org failed\n", 1, "npm ERR! request to registry.npmjs.org failed"],
    ["how it exited, where it printed nothing", "", 2, "paseo plugin update exited with 2"],
  ])("UPD-01: one that fails is said on the notice by %s, until it's tried again", async (_what, output, exit, error) => {
    const h = await installed();
    await h.answers(checked("0.5.0"));
    await h.installs(output, exit);
    await h.ask("update.apply", { latest: "0.5.0" });
    await vi.waitFor(async () => expect(await h.notice()).toMatchObject({ latest: "0.5.0", error }));
    await h.installs([{ id: "attention-span", outcome: "updated" }]);
    await h.ask("update.apply", { latest: "0.5.0" });
    expect((await h.notice())?.error).toBeUndefined();
  });
});
