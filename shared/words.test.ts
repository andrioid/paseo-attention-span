import { describe, expect, it } from "vitest";
import type { Item } from "./attention";
import { issueUrl } from "./identity";
import { openLabels, sheetPlan } from "./item-view";
import { agent, item, viewMeta } from "./test-builders";
import { wrapItems } from "./wrap-up";
import { asReason, closeReasons, numberOf } from "./words";
import { providerAt, wordsAt } from "./systems";

const hosts = { "git.example.com": { provider: "gitlab" as const, supports: [] } };
const viewer = { login: "me", hosts };
const GITLAB = "git.example.com/acme/shop";
const gitLab = (key: string, section: Item["section"], fields: Partial<Item> = {}) => item(`${GITLAB}${key}`, section, fields);

// Everything an item's sheet says its actions will do, as one text.
const said = (of: Item) =>
  sheetPlan(of, [], viewer)
    .map((step) => ("detail" in step ? step.detail : ""))
    .join("\n");

describe("an item in its provider's words", () => {
  it("ATT-06: a merge request's actions are said as GitLab's, a pull request's as GitHub's", () => {
    const actions: Item["actions"] = ["review", "update", "automerge", "merge", "got_it", "reply"];
    const gitLabSays = said(gitLab("!12", "review", { actions }));
    expect(gitLabSays).toMatch(/reviews the MR /);
    expect(gitLabSays).toContain("Merges !12");
    expect(gitLabSays).not.toMatch(/GitHub|\bPR\b|#12/);
    const gitHubSays = said(item("acme/shop#12", "review", { actions }));
    expect(gitHubSays).toContain("Merges #12");
    expect(gitHubSays).not.toMatch(/GitLab|\bMR\b|!12/);
  });

  it("ATT-12: opens where it is, an issue with its change beside it, at another host too", () => {
    expect(openLabels(gitLab("!12", "ready"), undefined, hosts)).toMatchObject({ label: "Open MR on GitLab", detail: `${GITLAB}!12`, copy: { label: "Copy link to !12" } });
    expect(openLabels(item("acme/shop#12", "ready"), undefined, hosts)).toMatchObject({ label: "Open PR on GitHub", detail: "acme/shop#12", copy: { label: "Copy link to #12" } });
    const issue = gitLab("#5", "reply", { kind: "issue" });
    expect(openLabels(issue, { number: 12, url: "u", key: `${GITLAB}!12` }, hosts).beside).toMatchObject({ label: "Open MR", detail: "!12", accessibilityLabel: "Open MR !12 on GitLab" });
    expect(openLabels(issue, { number: 12, url: "u", repo: "acme/shop" }, hosts)).toMatchObject({
      accessibilityLabel: "Open issue #5 on GitLab",
      beside: { label: "Open PR", accessibilityLabel: "Open PR #12 on GitHub" },
    });
  });

  it("ATT-24: merge requests that merged under an issue are told by their own numbers", () => {
    const row = (number: number) => ({ key: `${GITLAB}!${number}`, number, title: "t", url: "u", draft: false, chips: [], attention: false });
    const ask = { key: `${GITLAB}#5`, repo: GITLAB, number: 5, title: "t", url: "u", prs: [row(7), row(8)], mergedAt: "2026-11-13T10:00:00Z" };
    const [asked] = wrapItems({ ...viewMeta(), history: [], doing: [], waiting: [], closeAsks: [ask], hosts }, [agent("a", "acme/shop#1")]);
    expect(asked.wrap.finish).toMatch(/^!7 and !8 merged/);
  });

  it("NXT-11: an issue is closed for a reason on GitHub, and just closed on GitLab", () => {
    expect([...closeReasons("acme/shop", hosts), undefined].map(asReason)).toEqual([" as completed", " as not planned", ""]);
    expect(closeReasons(GITLAB, hosts)).toEqual([]);
  });

  it("ATT-20: an issue with a name of its own is called by it, and any other by its number", () => {
    const called = (kind: "pr" | "issue", repo: string) => numberOf({ kind, repo, number: 87 }, hosts);
    expect(called("issue", "acme.atlassian.net/OPS")).toBe("OPS-87");
    expect([called("issue", "acme/shop"), called("pr", "acme/shop"), called("issue", GITLAB), called("pr", GITLAB)]).toEqual(["#87", "#87", "#87", "!87"]);
  });

  it("SES-11: an issue known only by its key opens at its provider", () => {
    const url = (repo: string) => issueUrl({ repo, number: 5 }, providerAt(repo, hosts));
    expect(url(GITLAB)).toBe("https://git.example.com/acme/shop/-/issues/5");
    expect(url("acme/shop")).toBe("https://github.com/acme/shop/issues/5");
    expect(issueUrl({ repo: "acme.atlassian.net/OPS", number: 5 }, "jira")).toBe("https://acme.atlassian.net/browse/OPS-5");
    // Nobody knows what runs there, so it's named and not linked.
    expect(url("other.example.com/acme/shop")).toBeNull();
    expect(wordsAt("other.example.com/acme/shop", hosts).provider).toBe("other.example.com");
    expect(numberOf({ kind: "issue", repo: "other.example.com/acme/shop", number: 5 }, hosts)).toBe("#5");
  });
});
