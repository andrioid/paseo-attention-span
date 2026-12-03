import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FeedbackInfo } from "../shared/feedback";
import { plugin } from "./test-harness";

// What a feedback session is told of this install: where its source is and which version it is [FB-01].

// The plugin, with Paseo's config.json listing these plugin sources, each a folder with a manifest of the given ID and,
// where given, a package.json of that version.
async function installedAs(plugins: Record<string, string | [id: string, version: string]>) {
  const h = await plugin();
  const home = join(h.dir, "paseo-home");
  const dirs: Record<string, string> = {};
  for (const [name, said] of Object.entries(plugins)) {
    const [id, version] = typeof said === "string" ? [said] : said;
    dirs[name] = join(home, "src", name);
    mkdirSync(dirs[name], { recursive: true });
    writeFileSync(join(dirs[name], "paseo-plugin.json"), JSON.stringify({ id }));
    if (version) writeFileSync(join(dirs[name], "package.json"), JSON.stringify({ version }));
  }
  if (Object.keys(plugins).length)
    writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: Object.fromEntries(Object.entries(dirs).map(([name, path]) => [name, { source: "directory", path }])) }));
  return { info: await h.ask<FeedbackInfo>("feedback.info"), dirs };
}

describe("a feedback session", () => {
  it("FB-01: is told this plugin's source in Paseo's config.json, and its version, in a scratch folder of its own", async () => {
    const { info, dirs } = await installedAs({ other: ["other-plugin", "9.9.9"], "attention-span": ["attention-span", "0.5.0"] });
    expect(info).toMatchObject({ source: dirs["attention-span"], version: "0.5.0" });
    expect(existsSync(info.cwd)).toBe(true);
  });

  it("FB-01: is told of a copy installed under another ID, by its manifest", async () => {
    const { info, dirs } = await installedAs({ "attention-span-dev": "attention-span", other: "other-plugin" });
    expect(info.source).toBe(dirs["attention-span-dev"]);
  });

  it("FB-01: is told of the install under its own ID before a copy", async () => {
    const { info, dirs } = await installedAs({ "attention-span-dev": "attention-span", "attention-span": "attention-span" });
    expect(info.source).toBe(dirs["attention-span"]);
  });

  it("FB-01: is told nothing of either where Paseo has no config", async () => {
    expect((await installedAs({})).info).toMatchObject({ source: null, version: null });
  });
});
