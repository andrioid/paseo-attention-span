import { describe, expect, it } from "vitest";
import type { Hosts, Target } from "../shared/attention";
import { AttentionConfig } from "../shared/config";
import { paseoAgent, paseoWorkspace } from "../shared/test-builders";
import type { SessionSource, WorkspaceCreateOptions } from "./session-source";
import { findCheckout, githubProjects, projectsOn, startSession } from "./sessions";

const config = AttentionConfig.parse({});
// Paseo with a project per key, as its daemon makes them: host, port unless it's the usual one, and path.
const paseo = (...keys: string[]) =>
  ({
    projects: { list: async () => ({ projects: keys.map((projectKey) => ({ projectId: projectKey, projectKey, projectRootPath: "/src" })) }) },
    config: { get: async () => ({ config: {} }) },
  }) as never;
const pr = (repo: string): Target => ({ kind: "pr", repo, number: 7, title: "T", url: "u", headRefName: "feature" });
const projectOf = async (repo: string, ...keys: string[]) => (await findCheckout(paseo(...keys), config, pr(repo), async () => null)).project?.projectId ?? null;

describe("an item's project", () => {
  it.each([
    ["acme/shop", "remote:github.com/acme/shop"],
    ["Acme/Shop", "remote:github.com/acme/shop"],
    ["gitlab.com/group/sub/app", "remote:gitlab.com/group/sub/app"],
    ["git.example.com/group/app", "remote:git.example.com:2222/group/app"],
  ])("SES-05: %s's is %s", async (repo, key) => {
    expect(await projectOf(repo, "remote:other.example.com/acme/shop", "path:/src/shop", key)).toBe(key);
  });

  it("SES-05: the same path on another host, or a nested one's parent or child, is another repository", async () => {
    expect(await projectOf("acme/shop", "remote:gitlab.com/acme/shop", "remote:git.example.com:2222/acme/shop")).toBeNull();
    expect(await projectOf("gitlab.com/group/sub/app", "remote:gitlab.com/group/sub", "remote:gitlab.com/group/sub/app/more", "remote:gitlab.com/sub/app", "remote:github.com/sub/app")).toBeNull();
  });

  it("SES-07, NXT-08: the projects to choose from are GitHub's only for a new issue, and the issue's own host's for where its code lives", async () => {
    const host = paseo("remote:gitlab.com/group/app", "remote:github.com/acme/shop", "path:/src");
    expect((await githubProjects(host)).map((project) => project.repo)).toEqual(["acme/shop"]);
    expect((await projectsOn(host, "gitlab.com")).map((project) => project.repo)).toEqual(["gitlab.com/group/app"]);
  });
});

describe("a start's checkout", () => {
  // Starts a review on a PR in `repo`, which has a project; answers with the worktree asked for.
  async function checkedOut(repo: string, key: string, hosts?: Hosts) {
    const asked: WorkspaceCreateOptions[] = [];
    const source = {
      createWorkspace: async (options) => (asked.push(options), paseoWorkspace("w1", "feature")),
      createAgent: async () => paseoAgent("a1"),
      readyProviders: async () => [{ provider: "p", label: "P", defaultModel: "m" }],
    } as Partial<SessionSource> as SessionSource;
    const host = paseo(key);
    const target = pr(repo);
    const checkout = await findCheckout(host, config, target, async () => null);
    await startSession(host, source, { itemKey: `${repo}#7`, kind: "review", target, prompt: "", config, hosts, fetchProviders: async () => [], checkout });
    return { ...asked[0].source, title: asked[0].title };
  }

  it("SES-01: is of the PR, at its repository's provider", async () => {
    expect(await checkedOut("acme/shop", "remote:github.com/acme/shop")).toMatchObject({ action: "checkout", checkoutSource: { kind: "change_request", forge: "github", number: 7 } });
    const listed = { "git.example.com": { provider: "gitlab" as const, supports: [] } };
    expect(await checkedOut("git.example.com/group/app", "remote:git.example.com/group/app", listed)).toMatchObject({ checkoutSource: { kind: "change_request", forge: "gitlab", number: 7 } });
  });

  it("SES-09: names the session and its workspace as its provider does", async () => {
    expect((await checkedOut("acme/shop", "remote:github.com/acme/shop")).title).toBe("Review PR 7: T");
    const listed = { "git.example.com": { provider: "gitlab" as const, supports: [] } };
    expect((await checkedOut("git.example.com/group/app", "remote:git.example.com/group/app", listed)).title).toBe("Review MR 7: T");
  });

  it("SES-01: never takes another host's number for a GitHub PR", async () => {
    await expect(checkedOut("gitlab.com/group/app", "remote:gitlab.com/group/app")).rejects.toThrow("Attention Span doesn't work with gitlab.com yet.");
  });
});
