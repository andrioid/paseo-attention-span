import { describe, expect, it } from "vitest";
import type { Hosts, Target } from "../shared/attention";
import { AttentionConfig } from "../shared/config";
import { paseoAgent, paseoWorkspace } from "../shared/test-builders";
import type { SessionSource, WorkspaceCreateOptions } from "./session-source";
import { findCheckout, projectsFor, startSession } from "./sessions";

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
    ["git.example.com/group/sub/app", "remote:git.example.com:2222/group/sub/app"],
    ["acme/shop", "remote:ssh.github.com/acme/shop"],
    ["bitbucket.org/acme/shop", "remote:ssh.bitbucket.org/acme/shop"],
  ])("SES-05: %s's is %s", async (repo, key) => {
    expect(await projectOf(repo, "remote:other.example.com/acme/shop", "path:/src/shop", key)).toBe(key);
  });

  it("SES-05: the same path on another host, or a nested one's parent or child, is another repository", async () => {
    expect(await projectOf("acme/shop", "remote:gitlab.com/acme/shop", "remote:git.example.com:2222/acme/shop")).toBeNull();
    expect(await projectOf("gitlab.com/group/sub/app", "remote:gitlab.com/group/sub", "remote:gitlab.com/group/sub/app/more", "remote:gitlab.com/sub/app", "remote:github.com/sub/app")).toBeNull();
  });

  it("SES-07, NXT-08: the projects to choose from are GitHub's only for a new issue, and the issue's own host's for where its code lives", async () => {
    const host = paseo("remote:gitlab.com/group/app", "remote:github.com/acme/shop", "path:/src");
    expect((await projectsFor(host, "acme/issues")).map((project) => project.repo)).toEqual(["acme/shop"]);
    expect((await projectsFor(host, "gitlab.com/group/issues")).map((project) => project.repo)).toEqual(["gitlab.com/group/app"]);
    // A Jira project's code may be on any host that's on, which a session can start from.
    const on = (...hosts: string[]): Hosts => Object.fromEntries(hosts.map((name) => [name, { provider: name === "gitlab.com" ? "gitlab" : "github", supports: [] }]));
    const offered = async (hosts: Hosts) => (await projectsFor(host, "acme.atlassian.net/OPS", hosts)).map((project) => project.repo);
    expect(await offered(on("github.com", "gitlab.com"))).toEqual(["gitlab.com/group/app", "acme/shop"]);
    expect(await offered(on("github.com"))).toEqual(["acme/shop"]);
  });
});

describe("a start's checkout", () => {
  // Starts a review on a PR in `repo`, which has a project; answers with the worktree asked for.
  async function checkedOut(repo: string, key: string, hosts?: Hosts, head = "feature") {
    const asked: WorkspaceCreateOptions[] = [];
    const source = {
      createWorkspace: async (options) => (asked.push(options), paseoWorkspace("w1", "feature")),
      createAgent: async () => paseoAgent("a1"),
      readyProviders: async () => [{ provider: "p", label: "P", defaultModel: "m" }],
    } as Partial<SessionSource> as SessionSource;
    const host = paseo(key);
    const target = { ...pr(repo), headRefName: head };
    const checkout = await findCheckout(host, config, target, async () => null);
    await startSession(host, source, { itemKey: `${repo}#7`, kind: "review", target, prompt: "", config, hosts, fetchProviders: async () => [], checkout });
    return { ...asked[0].source, title: asked[0].title };
  }

  it("SES-01: is of the PR, at its repository's provider", async () => {
    expect(await checkedOut("acme/shop", "remote:github.com/acme/shop")).toMatchObject({ action: "checkout", checkoutSource: { kind: "change_request", forge: "github", number: 7 } });
    const listed = { "git.example.com": { provider: "gitlab" as const, supports: [] } };
    expect(await checkedOut("git.example.com/group/app", "remote:git.example.com/group/app", listed)).toMatchObject({ checkoutSource: { kind: "change_request", forge: "gitlab", number: 7 } });
    // Bitbucket's by its branch, which Paseo checks out of any host.
    const bitbucket = { "bitbucket.org": { provider: "bitbucket" as const, supports: [] } };
    const byBranch = await checkedOut("bitbucket.org/acme/shop", "remote:bitbucket.org/acme/shop", bitbucket);
    expect(byBranch).toMatchObject({ action: "checkout", refName: "feature" });
    expect(byBranch).not.toHaveProperty("checkoutSource");
    // A fork's branch isn't one of the repository's, so none is checked out in its place.
    await expect(checkedOut("bitbucket.org/acme/shop", "remote:bitbucket.org/acme/shop", bitbucket, "bob/shop:feature")).rejects.toThrow(/fork/);
  });

  it("SES-09: names the session and its workspace as its provider does", async () => {
    expect((await checkedOut("acme/shop", "remote:github.com/acme/shop")).title).toBe("Review PR 7: T");
    const listed = { "git.example.com": { provider: "gitlab" as const, supports: [] } };
    expect((await checkedOut("git.example.com/group/app", "remote:git.example.com/group/app", listed)).title).toBe("Review MR 7: T");
  });

  it("ATT-03, SES-07: an issue's branch starts where its code lives, and a Jira issue's leads with its name, so its pull request goes under it", async () => {
    const branch = async (repo: string, number: number) => {
      const asked: WorkspaceCreateOptions[] = [];
      const source = {
        createWorkspace: async (options) => (asked.push(options), paseoWorkspace("w1", "b")),
        createAgent: async () => paseoAgent("a1"),
        readyProviders: async () => [{ provider: "p", label: "P", defaultModel: "m" }],
      } as Partial<SessionSource> as SessionSource;
      const host = paseo("remote:github.com/acme/shop");
      const target: Target = { kind: "issue", repo, number, title: "Fix login: timeout", url: "u", defaultBranch: "main" };
      const mapped = AttentionConfig.parse({ codeRepos: { "acme.atlassian.net/OPS": "acme/shop" } });
      const checkout = await findCheckout(host, mapped, target, async () => "trunk");
      await startSession(host, source, { itemKey: "k", kind: "start", target, prompt: "", config: mapped, fetchProviders: async () => [], checkout });
      return asked[0].source;
    };
    expect(await branch("acme.atlassian.net/OPS", 87)).toMatchObject({ action: "branch-off", baseBranch: "trunk", branchName: "OPS-87-fix-login-timeout" });
    expect(await branch("acme/shop", 87)).toMatchObject({ baseBranch: "main", branchName: "issue-87-fix-login-timeout" });
  });

  it("SES-01: never takes another host's number for a GitHub PR", async () => {
    await expect(checkedOut("gitlab.com/group/app", "remote:gitlab.com/group/app")).rejects.toThrow("Attention Span doesn't work with gitlab.com yet.");
  });
});
