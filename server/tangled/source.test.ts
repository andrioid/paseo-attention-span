import { execFileSync } from "node:child_process";
import { join } from "node:path";
import * as rpc from "../../shared/rpc";
import type { AttentionView } from "../../shared/attention";
import { expect, it } from "vitest";
import { tangledSite } from "./source";
import { me, repo, tangled, ticket } from "./fake";
import { at, harness, now, plugin } from "../test-harness";

async function start(...items: ReturnType<typeof ticket>[]) {
  const { site, run } = tangled(items);
  const h = harness({}, { gitHub: false, adapters: [tangledSite(run)] });
  await h.start();
  const view = await now(h.service);
  return { site, view, source: h.service.source(repo), cards: view.doing.flatMap((s) => s.items) };
}

it("SRC-04: an assigned issue and a pull on a later page appear with their Tangled discussion", async () => {
  const pull = ticket(3, "pull", me);
  pull.status = "";
  const issue = ticket(2, "issue", "someone", [me]);
  issue.comments.push({ editor: "someone", createdAt: at(-10), uri: "comment", body: { text: "Try the new URL" } });
  const { cards, view, source } = await start(ticket(4, "pull", me), pull, issue, ticket(1, "issue", me));
  const item = cards.find((i) => i.url === `https://${repo}/pulls/3`)!;
  expect(item.section).toBe("drafts");
  expect(item.actions).not.toContain("merge");
  expect(view.assigned.map((i) => i.url)).toEqual([`https://${repo}/issues/2`]);
  expect((await source.itemDetails({ kind: "issue", repo, number: 2 }, undefined, false)).description).toMatch(/Broken link[\s\S]*Try the new URL/);
});

it("PRS-04: a new Tangled round with the same commit invalidates the displayed merge", async () => {
  const pr = ticket(5, "pull", me);
  const { site, cards, source } = await start(pr);
  expect(cards[0].actions).toContain("merge");
  pr.round = "new";
  await expect(source.merge!(cards[0].target)).rejects.toThrow(/different round/);
  expect(site.merged).toBe("");
});

it("PRS-01, PRS-04: failed workflows need fixing and a checked passing round can merge", async () => {
  const failed = ticket(6, "pull", me);
  failed.status = "failed";
  failed.head = "c".repeat(40);
  const ready = ticket(7, "pull", me);
  const { cards, site, source } = await start(failed, ready);
  expect(cards.find((c) => c.number === 6)?.section).toBe("ci");
  await source.merge!(cards.find((c) => c.number === 7)!.target);
  expect(site.merged).toBe(ready.head);
});

it("HIS-01: an old pull merged this week and an assigned issue closed this week both count", async () => {
  const merged = ticket(8, "pull", me);
  merged.value.createdAt = "2024-01-01T00:00:00Z";
  merged.state = "completed";
  const closed = ticket(9, "issue", "other", [me]);
  closed.state = "closed";
  const { view } = await start(merged, closed);
  expect(view.history.map((row) => row.number).sort((a, b) => a - b)).toEqual([8, 9]);
});

it("SRC-04, MEN-01: an assigned pull is distinguished from a direct mention on my own pull", async () => {
  const pr = ticket(10, "pull", me);
  pr.comments.push({ editor: "other", createdAt: at(-100), uri: "comment", body: { text: "@me.example look?", mentions: [{ handle: "me.example", did: me }] } });
  const { cards } = await start(pr, ticket(11, "pull", "other", [me]));
  expect(cards.find((c) => c.number === 10)?.section).toBe("reply");
  expect(cards.find((c) => c.number === 11)?.section).toBe("assigned_pr");
});

it("SES-01, SRC-04: a fork review checks out the submitted commit even after the source branch moved", async () => {
  const pr = ticket(12, "pull", "other", [me]);
  pr.fork = true;
  const { run } = tangled([pr]);
  const server = await plugin({ adapters: [tangledSite(run)] });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const remote = join(server.dir, "remote");
  const project = join(server.dir, "project");
  git(server.dir, "init", "-q", remote);
  git(server.dir, "init", "-q", project);
  const commit = () => git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "work");
  commit();
  pr.head = git(remote, "rev-parse", "HEAD");
  commit();
  git(project, "config", `url.file://${remote}.insteadOf`, `https://${repo}`);
  const paseo = { projects: { list: async () => ({ projects: [{ projectId: "shop", projectKey: "remote:" + repo, projectRootPath: project }] }) } };
  const view = await server.ask<AttentionView>(rpc.getAttention.name, { refresh: "live" }, paseo);
  const target = view.doing.flatMap((s) => s.items)[0].target;
  const branch = await server.ask<string>(rpc.checkoutRound.name, { target, projectId: "shop" }, paseo);
  expect(git(project, "rev-parse", branch)).toBe(pr.head);
});

it("NXT-11, SAFE-01: an issue closes with the comment I wrote and Undo reopens it without deleting my words", async () => {
  const issue = ticket(13, "issue", "other", [me]);
  const { source, view } = await start(issue);
  const target = { ...view.assigned[0], kind: "issue" as const };
  await source.closeIssue!(target, undefined, "Fixed in production");
  expect(issue.state).toBe("closed");
  await source.reopenIssue!(target);
  expect(issue.state).toBe("open");
  expect((await source.itemDetails(target, undefined, false)).description).toContain("Fixed in production");
});

it("PRS-09: a retry starts the failed workflow on the pipeline the sheet showed", async () => {
  const pr = ticket(14, "pull", me);
  pr.status = "failed";
  const { source, cards } = await start(pr);
  const { target } = cards[0];
  const { failing } = await source.itemDetails(target, target, true);
  await source.rerunFailed!(target, failing);
  expect(pr.status).toBe("running");
});

it("NXT-07: choosing a repository offers unclaimed work I can take and give back", async () => {
  const issue = ticket(15, "issue", "other");
  const { run } = tangled([issue]);
  const h = harness({ tangled: { repositories: ["team.example/shop"] } }, { gitHub: false, adapters: [tangledSite(run)] });
  await h.start();
  const view = await now(h.service);
  const target = { ...view.unclaimed[0], kind: "issue" as const };
  const source = h.service.source(repo);
  await source.claim!(target);
  expect(issue.value.assignees).toContain(me);
  await source.unclaim!(target);
  expect(issue.value.assignees).not.toContain(me);
});

it("PRIV-01: switching the active Tangled account leaves the displayed issue untouched", async () => {
  const issue = ticket(16, "issue", "other", [me]);
  const { site, source, view } = await start(issue);
  site.login = "did:plc:other";
  await expect(source.closeIssue!({ ...view.assigned[0], kind: "issue" }, undefined, "Done")).rejects.toThrow(/account/i);
  expect(issue.state).toBe("open");
  expect(issue.comments).toEqual([]);
});

it("NXT-16: turning suggestions off keeps my assigned Tangled issues and hides unclaimed ones even with a saved list", async () => {
  const { run } = tangled([ticket(17, "issue", "other"), ticket(18, "issue", "other", [me])]);
  const repositories = ["team.example/shop"];
  const h = harness({ tangled: { repositories, nextUp: { mode: "off", repositories } } }, { gitHub: false, adapters: [tangledSite(run)] });
  await h.start();
  const view = await now(h.service);
  expect(view.assigned.map((i) => i.number)).toEqual([18]);
  expect(view.unclaimed).toEqual([]);
});
