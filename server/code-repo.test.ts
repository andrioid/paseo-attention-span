import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { findCheckout } from "../client/sessions";
import type { Target } from "../shared/attention";
import { AttentionConfig, bitbucketRepoOf, codeRepoFor, githubRepoOf } from "../shared/config";
import { createStore, type Store } from "./store";

let dir: string;
let store: Store;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "attention-span-"));
  store = createStore(dir);
});

const issue: Target = { kind: "issue", repo: "acme/issues", number: 7, title: "Export breaks", url: "u", defaultBranch: "trunk" };
const paseo = (keys: string[]) =>
  ({ projects: { list: async () => ({ projects: keys.map((key, i) => ({ projectId: `p${i}`, projectKey: key, projectRootPath: `/src/${i}` })) }) } }) as never;
const branches = async (repo: string) => (repo === "acme/shop" ? "main" : null);

describe("code repos", () => {
  it("SES-07: maps an issue repo to the repo its code lives in, ignoring case", () => {
    const config = AttentionConfig.parse({ codeRepos: { "Acme/Issues": "acme/shop" } });
    expect(codeRepoFor(config, "acme/issues")).toBe("acme/shop");
    expect(codeRepoFor(config, "acme/shop")).toBe("acme/shop");
  });

  it("SES-07: starts an issue in the mapped repo's checkout, from that repo's default branch", async () => {
    const config = AttentionConfig.parse({ codeRepos: { "acme/issues": "acme/shop" } });
    const checkout = await findCheckout(paseo(["remote:github.com/acme/shop"]), config, issue, branches);
    expect(checkout).toEqual({ repo: "acme/shop", project: { repo: "acme/shop", projectId: "p0", rootPath: "/src/0" }, baseBranch: "main" });
  });

  it("SES-05: reads a project's GitHub repo from its project key", () => {
    expect(githubRepoOf("remote:github.com/acme/shop")).toBe("acme/shop");
    expect(githubRepoOf("remote:ssh.github.com/acme/shop")).toBe("acme/shop");
    expect(githubRepoOf("remote:gitlab.com/acme/shop")).toBeNull();
    expect(githubRepoOf(null)).toBeNull();
  });

  it("SRC-03, SES-05: a Bitbucket PR's checkout is the project with its Bitbucket remote, never a GitHub one of the same name", async () => {
    expect(bitbucketRepoOf("remote:bitbucket.org/acme/billing")).toBe("acme/billing");
    expect(bitbucketRepoOf("remote:bitbucket.org/acme/billing.git")).toBe("acme/billing");
    expect(bitbucketRepoOf("remote:ssh.bitbucket.org/acme/billing")).toBe("acme/billing");
    expect(bitbucketRepoOf("remote:altssh.bitbucket.org/acme/billing")).toBe("acme/billing");
    expect(bitbucketRepoOf("remote:evilbitbucket.org/acme/billing")).toBeNull();
    expect(bitbucketRepoOf("remote:github.com/acme/billing")).toBeNull();
    const pr = { forge: "bitbucket" as const, kind: "pr" as const, repo: "acme/billing", number: 4, title: "T", url: "u", headRefName: "feature" };
    const keys = ["remote:github.com/acme/billing", "remote:bitbucket.org/acme/billing"];
    const checkout = await findCheckout(paseo(keys), AttentionConfig.parse({}), pr, branches);
    expect(checkout.project).toMatchObject({ projectId: "p1" });
    expect((await findCheckout(paseo(keys.slice(0, 1)), AttentionConfig.parse({}), pr, branches)).project).toBeNull();
  });

  it("SES-05: without a mapping, uses the item's own repo and default branch", async () => {
    const checkout = await findCheckout(paseo(["remote:github.com/acme/issues"]), AttentionConfig.parse({}), issue, branches);
    expect(checkout).toMatchObject({ repo: "acme/issues", project: { projectId: "p0" }, baseBranch: "trunk" });
    const missing = await findCheckout(paseo(["remote:github.com/acme/shop"]), AttentionConfig.parse({}), issue, branches);
    expect(missing).toMatchObject({ repo: "acme/issues", project: null });
  });

  it("SES-05: pull requests keep their own repo even when it is mapped", async () => {
    const pr: Target = { ...issue, kind: "pr", repo: "acme/issues" };
    const config = AttentionConfig.parse({ codeRepos: { "acme/issues": "acme/shop" } });
    expect((await findCheckout(paseo(["remote:github.com/acme/issues"]), config, pr, branches)).repo).toBe("acme/issues");
  });

  it("SES-07: saving a mapping keeps the rest of config.json", async () => {
    const path = join(dir, "config.json");
    await writeFile(path, JSON.stringify({ orgs: ["acme"], codeRepos: { "ACME/ISSUES": "acme/old", "acme/other": "acme/x" }, extra: 1 }));
    const config = await store.saveCodeRepo("acme/issues", "acme/shop");
    expect(config.codeRepos).toEqual({ "acme/other": "acme/x", "acme/issues": "acme/shop" });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ orgs: ["acme"], codeRepos: { "acme/other": "acme/x", "acme/issues": "acme/shop" }, extra: 1 });
  });
});
