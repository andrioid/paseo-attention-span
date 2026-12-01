import { describe, expect, it } from "vitest";
import { changeKeyOfUrl, issueName, issueNames, itemKey, parseKey, repoOf, repoOfProject, repoOfRemote, repoPlace } from "./identity";

describe("identity", () => {
  it.each([
    ["acme/shop#12", { host: "github.com", path: "acme/shop" }, "#", 12],
    ["gitlab.com/group/app!12", { host: "gitlab.com", path: "group/app" }, "!", 12],
    ["gitlab.com/group/app#12", { host: "gitlab.com", path: "group/app" }, "#", 12],
    ["git.example.com/group/sub/deep/app!7", { host: "git.example.com", path: "group/sub/deep/app" }, "!", 7],
    ["acme.atlassian.net/OPS-87", { host: "acme.atlassian.net", path: "OPS" }, "-", 87],
  ] as const)("%s says the host, path and number it was made from", (key, place, sigil, number) => {
    expect(itemKey(repoOf(place), number, sigil)).toBe(key);
    const parsed = parseKey(key)!;
    expect(parsed).toEqual({ repo: repoOf(place), sigil, number });
    expect(repoPlace(parsed.repo)).toEqual(place);
  });

  it.each(["", "12", "acme#12", "acme/shop", "acme/shop#", "acme/shop#12x", "see acme/shop#12", "acme/shop-12", "acme/OPS-12", "OPS-12", "jira.example.com/a/OPS-12"])("%j isn't a key", (key) => {
    expect(parseKey(key)).toBeNull();
  });

  it.each([
    ["jira.example.com/OPS-87", "OPS-87"],
    ["acme/shop#87", null],
    ["gitlab.com/group/OPS-1!87", null],
  ])("ATT-03: the issue %s is called %s in a branch or title", (key, name) => {
    expect(issueName(key)).toBe(name);
  });

  it.each([
    ["feature/OPS-87-nightly-import", ["OPS-87"]],
    ["OPS-87_OPS-88 and WEB_2-1, OPS-87 again", ["OPS-87", "OPS-88", "WEB_2-1"]],
    ["ops-87 Ops-87 oOPS-87 OPS-87a OPS-x OPS_87 OPS87 8OPS-87", []],
    ["fix: rounding (OPS-87)", ["OPS-87"]],
    ["feature/OPS-87-fix, OPS-88: title, fix-OPS-89", ["OPS-87", "OPS-88", "OPS-89"]],
    ["CVE-2024-1234 OPS-87-2 _A-1 xMY_A-2 MY-A-3", []],
  ])("ATT-03: %j names %j", (text, names) => {
    expect(issueNames(text)).toEqual(names);
  });

  it("keeps hosts apart that have the same path and number", () => {
    const keys = ["github.com", "gitlab.com", "git.example.com"].map((host) => itemKey(repoOf({ host, path: "acme/shop" }), 1));
    expect(new Set(keys).size).toBe(3);
  });

  it.each([
    ["git@github.com:acme/shop.git", "acme/shop"],
    ["https://github.com/acme/shop", "acme/shop"],
    ["https://github.com/acme/shop.git/", "acme/shop"],
    ["https://me:token@github.com/acme/shop.git", "acme/shop"],
    ["ssh://git@github.com/acme/shop.git", "acme/shop"],
    ["https://GitHub.com/Acme/Shop", "Acme/Shop"],
    ["git@gitlab.com:group/sub/app.git", "gitlab.com/group/sub/app"],
    ["ssh://git@git.example.com:2222/group/app.git", "git.example.com/group/app"],
    ["https://git.example.com:8443/group/app.git", "git.example.com/group/app"],
    ["ssh://git@ssh.github.com:443/acme/shop.git", "acme/shop"],
    ["ssh://git@altssh.gitlab.com:443/group/app.git", "gitlab.com/group/app"],
    ["ssh://git@altssh.bitbucket.org:443/acme/shop.git", "bitbucket.org/acme/shop"],
  ])("SES-08: the remote %s is %s", (remote, repo) => {
    expect(repoOfRemote(remote)).toBe(repo);
  });

  it.each([null, undefined, "", "/srv/git/shop.git", "shop", "https://github.com/acme"])("the remote %j is no repository", (remote) => {
    expect(repoOfRemote(remote)).toBeNull();
  });

  it("SES-05: tells a Paseo project's repository, and whether it's on GitHub", () => {
    expect(repoOfProject("remote:github.com/acme/shop")).toBe("acme/shop");
    expect(repoOfProject("remote:gitlab.com/group/app")).toBe("gitlab.com/group/app");
    expect(repoOfProject("remote:git.example.com:2222/group/sub/app")).toBe("git.example.com/group/sub/app");
    expect(repoOfProject("remote:ssh.github.com/acme/shop")).toBe("acme/shop");
    expect(repoOfProject("remote:ssh.bitbucket.org/acme/shop")).toBe("bitbucket.org/acme/shop");
    expect(repoOfProject("path:/home/me/shop")).toBeNull();
  });

  it("SES-08: tells a pull request from its URL", () => {
    expect(changeKeyOfUrl("https://github.com/acme/shop/pull/12/files")).toBe("acme/shop#12");
    expect(changeKeyOfUrl("https://github.com/acme/shop/pull/12")).toBe("acme/shop#12");
    expect(changeKeyOfUrl("https://github.com/acme/shop/issues/12")).toBeNull();
    expect(changeKeyOfUrl("https://gitlab.com/acme/shop/pull/1")).toBeNull();
  });

  it.each([
    ["https://gitlab.com/group/app/-/merge_requests/12", "gitlab.com/group/app!12"],
    ["https://gitlab.com/Group/sub/team/my.app/-/merge_requests/12/diffs#note_3", "gitlab.com/Group/sub/team/my.app!12"],
    ["http://Git.Example.com:8443/group/app/-/merge_requests/12?tab=commits", "git.example.com/group/app!12"],
    ["https://gitlab.com/group/app/-/issues/12", null],
    ["https://gitlab.com/group/app/-/merge_requests", null],
    ["https://gitlab.com/group/app/-/merge_requests/12abc", null],
    ["https://gitlab.com/group/app/-/blob/main/-/merge_requests/12", null],
    ["https://gitlab.com/group/-/merge_requests/12", null],
    ["https://github.com/acme/shop/-/merge_requests/12", null],
    ["see https://gitlab.com/group/app/-/merge_requests/12", null],
  ])("SES-08: tells a merge request from its URL on any host: %s", (url, key) => {
    expect(changeKeyOfUrl(url)).toBe(key);
  });
});
