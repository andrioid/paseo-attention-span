import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView } from "../../shared/attention";
import { feedLine } from "../../shared/hosts";
import { closeQuestion } from "../../shared/item-view";
import { bitbucketCloud } from "./source";
import { at, harness, MINUTE, now, START } from "../test-harness";
import { HOST, HOUR, type Made, bitbucket, key, made, reviewer, me, bob, carol } from "./fake";

// What only Bitbucket Cloud does, from what bkt answers to what's shown, and what reaches Bitbucket from a tap.

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
// Bitbucket with these pull requests, and the merge checks that block each of them.
async function started(prs: Made[], config: Record<string, unknown> = {}, blocking: ReturnType<typeof bitbucket>["site"]["blocking"] = []) {
  const { site, run } = bitbucket();
  site.prs = prs;
  site.blocking = blocking;
  const h = harness({ refreshMinutes: 600, ...config }, { gitHub: false, adapters: [bitbucketCloud(run, () => START)] });
  await h.start();
  const refresh = async (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed));
  return { ...h, site, refresh, view: await now(h.service) };
}
const card = (view: AttentionView, of: string) => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === of);
const SHOP1 = key("acme/shop", 1);

describe("Bitbucket's lists", () => {
  it("SRC-06, PRS-01, PRS-03: failing builds, nobody asked and no approvals wanted, and asked, each where GitHub's would be", async () => {
    const failing = made("acme/shop", 1, me);
    failing.statuses = [{ key: "build", name: "Build", state: "FAILED" }];
    const { view } = await started([failing, made("acme/shop", 2, me, { reviewers: [bob], participants: [reviewer(bob)] }), made("acme/tools", 3, me)]);
    const shown = [SHOP1, key("acme/shop", 2), key("acme/tools", 3)].map((of) => [card(view, of)?.section, card(view, of)?.actions.includes("merge")]);
    expect(shown).toEqual([
      ["ci", false],
      ["wait_review", false],
      ["ready", true],
    ]);
  });

  it("PRS-03, PRS-12: a check for approvals is a review required: unasked, it needs a reviewer; one only suggested isn't, so it's ready", async () => {
    const approvals = { type: "standard_merge_check", check: { kind: "minimum_approvals" } };
    const shown = async (check: typeof approvals & { blocking?: boolean; required?: boolean }) => {
      const found = card((await started([made("acme/shop", 1, me)], {}, [check])).view, SHOP1);
      return [found?.section, found?.actions[0]];
    };
    expect(await shown(approvals)).toEqual(["needs_reviewer", "request_review"]);
    expect(await shown({ ...approvals, blocking: false, required: false })).toEqual(["ready", "merge"]);
  });

  it("FRESH-01, PRS-04: builds that can't be read are those read before, so it's still failing, and that's said (#112)", async () => {
    const pr = made("acme/shop", 1, me);
    pr.statuses = [{ key: "build", name: "Build", state: "FAILED" }];
    const h = await started([pr]);
    h.site.failing.set("acme/shop/pullrequests/1", 500);
    const view = await h.refresh();
    expect([card(view, SHOP1)?.section, feedLine(view.feeds.live)?.problems.join()]).toEqual(["ci", expect.stringMatching(/Couldn't read all of acme\/shop#1/)]);
  });

  it("SRC-01, REV-01: the workspaces and repositories chosen are asked, each repository for reviews asking me, in History too", async () => {
    const asking = made("other/shop", 7, bob, { reviewers: [me], participants: [reviewer(me)] });
    const merged = made("other/shop", 3, me, { state: "MERGED", updated_on: at(-HOUR) });
    const h = await started([made("acme/shop", 1, me), made("third/x", 2, me), asking, merged], { bitbucket: { workspaces: ["acme"], repositories: ["other/shop"] } });
    const shown = [...h.view.doing, ...h.view.waiting].flatMap(({ items }) => items).map((item) => [item.key, item.section]);
    expect(shown.sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [SHOP1, "ready"],
      [key("other/shop", 7), "review"],
    ]);
    expect((await h.refresh("history")).history.map((item) => item.key)).toContain(key("other/shop", 3));
  });

  it("PRS-02: changes asked for are mine until I push after them, as Bitbucket noted the push", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "changes_requested", at(-2 * HOUR))] });
    const h = await started([pr]);
    pr.pushes.push({ at: at(-HOUR), head: "head-1b" });
    Object.assign(pr.pr, { source: { ...pr.pr.source, commit: { hash: "head-1b" } }, updated_on: at(-HOUR) });
    expect([card(h.view, SHOP1)?.section, card(await h.refresh(), SHOP1)?.section]).toEqual(["changes", "wait_reviewer"]);
  });
});

describe("what a tap sends Bitbucket", () => {
  it("PRS-04, SAFE-01: Merge refuses a head I haven't seen and what Bitbucket's checks block, in plain words; else merges by the branch's strategy", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "approved", at(-HOUR))] });
    const h = await started([pr]);
    const { target } = card(h.view, SHOP1)!;
    const source = h.service.source(`${HOST}/acme/shop`, "merge");
    pr.pr.source.commit = { hash: "head-1b" };
    await expect(source.merge(target)).rejects.toThrow(/haven't seen/);
    pr.pr.source.commit = { hash: "head-1" };
    h.site.blocking = [{ type: "standard_merge_check", check: { kind: "resolved_tasks" } }];
    await expect(source.merge(target)).rejects.toThrow("Bitbucket won't merge it: it has open tasks.");
    h.site.blocking = [];
    await source.merge(target);
    expect(h.site.merged).toEqual([{ id: 1, strategy: "squash" }]);
  });

  it("PRS-16, ATT-14: Close declines it with my reason, warning first that it can't be undone, as Bitbucket can't reopen a declined one", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob] });
    const h = await started([pr]);
    const item = card(h.view, SHOP1)!;
    expect(closeQuestion(item, h.view).text).toMatch(/can't be undone/);
    await h.service.source(`${HOST}/acme/shop`, "close").close(item.target, "Not needed");
    expect([pr.pr.state, pr.comments.at(-1)?.content.raw]).toEqual(["DECLINED", "Not needed"]);
  });

  it("PRS-12, ATT-14: reviewers are asked by account, keeping who's asked, and taken off for Undo; a name nobody has is refused", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [carol] });
    const h = await started([pr]);
    const source = h.service.source(`${HOST}/acme/shop`, "requestReviewers");
    const { target } = card(h.view, SHOP1)!;
    const asked = () => pr.pr.reviewers?.map(({ display_name }) => display_name);
    await source.requestReviewers(target, [bob.account_id!], true);
    const both = asked();
    await source.requestReviewers(target, ["bob"], false);
    expect([both, asked()]).toEqual([["Bob", "Carol"], ["Carol"]]);
    await expect(source.requestReviewers(target, ["nobody"], true)).rejects.toThrow("nobody isn't someone in acme on Bitbucket.");
  });
});
