import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findCheckout } from "../client/sessions";
import type { AttentionView, Target } from "../shared/attention";
import { plugin } from "./test-harness";

// Where an issue's code lives, as Start asks the first time and the plugin remembers in config.json [SES-05, SES-07].

const issue: Target = { kind: "issue", repo: "acme/issues", number: 7, title: "Export breaks", url: "u", defaultBranch: "trunk" };
// Paseo with a project for each of these remotes.
const paseo = (...keys: string[]) => ({ projects: { list: async () => ({ projects: keys.map((key, i) => ({ projectId: `p${i}`, projectKey: key, projectRootPath: `/src/${i}` })) }) } }) as never;
// What GitHub says each repo's default branch is.
const branches = async (repo: string) => (repo === "acme/shop" ? "main" : null);
// Where Start on `target` would check out, with the config the app has from the plugin's last view.
const checkout = (view: AttentionView, target: Target, ...keys: string[]) => findCheckout(paseo(...keys), view.config, target, branches);

describe("an issue's code repo", () => {
  it("SES-07: once chosen, an issue starts in that repo's checkout, from its default branch, whatever the case it was said in", async () => {
    const h = await plugin();
    const view = await h.ask<AttentionView>("config.set-code-repo", { issueRepo: "Acme/Issues", codeRepo: "acme/shop" });
    expect(await checkout(view, issue, "remote:github.com/acme/shop")).toEqual({ repo: "acme/shop", project: { repo: "acme/shop", projectId: "p0", rootPath: "/src/0" }, baseBranch: "main" });
  });

  it("SES-05: until it's chosen, an issue starts in its own repo from its own default branch, and none is found where Paseo has no project", async () => {
    const view = await (await plugin()).ask<AttentionView>("attention.get", { cached: true });
    expect(await checkout(view, issue, "remote:github.com/acme/issues")).toMatchObject({ repo: "acme/issues", project: { projectId: "p0" }, baseBranch: "trunk" });
    expect(await checkout(view, issue, "remote:github.com/acme/shop")).toMatchObject({ repo: "acme/issues", project: null });
  });

  it("SES-05: a pull request keeps its own repo, though its repo's issues are elsewhere", async () => {
    const view = await (await plugin()).ask<AttentionView>("config.set-code-repo", { issueRepo: "acme/issues", codeRepo: "acme/shop" });
    expect((await checkout(view, { ...issue, kind: "pr" }, "remote:github.com/acme/issues")).repo).toBe("acme/issues");
  });

  it("SES-07: choosing one keeps the rest of config.json, replaces the old choice whatever its case, and is there after a restart", async () => {
    const h = await plugin();
    const path = join(h.dir, "config.json");
    await writeFile(path, JSON.stringify({ orgs: ["acme"], codeRepos: { "ACME/ISSUES": "acme/old", "acme/other": "acme/x" }, extra: 1 }));
    await h.ask("config.set-code-repo", { issueRepo: "acme/issues", codeRepo: "acme/shop" });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ orgs: ["acme"], codeRepos: { "acme/other": "acme/x", "acme/issues": "acme/shop" }, extra: 1 });
    const again = await (await plugin({ dir: h.dir })).ask<AttentionView>("attention.get", { cached: true });
    expect((await checkout(again, issue, "remote:github.com/acme/shop")).repo).toBe("acme/shop");
  });
});
