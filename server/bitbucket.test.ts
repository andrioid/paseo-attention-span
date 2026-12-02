import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionView, Item } from "../shared/attention";
import { feedLine } from "../shared/hosts";
import { changeKeyOfUrl } from "../shared/identity";
import { AttentionConfig } from "../shared/config";
import { renderPrompt } from "../shared/prompts";
import type { Comment, Participant, PullRequest, Status, Task, User } from "./bitbucket-adapter";
import { bitbucketCloud } from "./bitbucket-source";
import type { CliAnswer } from "./cli";
import { contextText } from "./session-context";
import { at, harness, MINUTE, now, START } from "./test-harness";
import type { RunBkt } from "./bkt";

// Bitbucket Cloud, from what it answers to what the screen shows. Bitbucket and bkt are made up, and answer as the real ones did
// in a test repository.

const HOST = "bitbucket.org";
const HOUR = 60 * MINUTE;
const user = (name: string): User => ({
  uuid: `{${name}}`,
  account_id: `557058:${name}`,
  display_name: name[0].toUpperCase() + name.slice(1),
  links: { avatar: { href: `https://avatars.example/${name}` } },
});
const [me, bob, carol] = [user("me"), user("bob"), user("carol")];
const key = (repo: string, id: number) => `${HOST}/${repo}#${id}`;

interface Made {
  pr: PullRequest;
  comments: Comment[];
  tasks: Task[];
  statuses: Status[];
  // When each head was pushed, oldest first.
  pushes: { at: string; head: string }[];
  conflict?: boolean;
}

// A pull request in `repo`, opened by `author` two days ago, with nothing on it unless `fields` says otherwise.
function made(repo: string, id: number, author: User, fields: Partial<PullRequest> = {}): Made {
  const head = `head-${id}`;
  return {
    pr: {
      id,
      title: `Change ${id}`,
      description: `About change ${id}.`,
      state: "OPEN",
      draft: false,
      created_on: at(-48 * HOUR),
      updated_on: at(-24 * HOUR),
      comment_count: 0,
      task_count: 0,
      author,
      source: { branch: { name: `branch-${id}` }, commit: { hash: head }, repository: { full_name: repo } },
      destination: { branch: { name: "main" }, commit: { hash: "main" }, repository: { full_name: repo, uuid: `{${repo}}` } },
      links: { html: { href: `https://${HOST}/${repo}/pull-requests/${id}` } },
      participants: [],
      reviewers: [],
      ...fields,
    },
    comments: [],
    tasks: [],
    statuses: [],
    pushes: [{ at: at(-48 * HOUR), head }],
  };
}
const reviewer = (who: User, state: Participant["state"] = null, when: string | null = null): Participant => ({ user: who, role: "REVIEWER", state, participated_on: when });
let ids = 0;
const comment = (by: User, raw: string, when: string, fields: Partial<Comment> = {}): Comment => ({
  id: ++ids,
  created_on: when,
  content: { raw },
  user: by,
  links: { html: { href: `https://${HOST}/c/${ids}` } },
  ...fields,
});

// Bitbucket as bkt reaches it, by path; every request is kept.
function bitbucket() {
  const site = {
    signedIn: me as User | null,
    workspaces: ["acme"],
    repositories: ["acme/shop", "acme/tools"],
    prs: [] as Made[],
    // Repositories that answer with this status.
    failing: new Map<string, number>(),
    asked: [] as string[],
    missing: false,
    // The workspace's members, the branch's default strategy, merges asked with which, and whether a merge meets a moved ref.
    members: [me, bob, carol],
    strategy: "squash",
    merged: [] as { id: number; strategy?: string }[],
    moves: false,
    blocking: [] as { type: string; check?: { kind: string } }[],
    // Its merge checks answered without the checks; a change answered with nothing and not made.
    noChecks: false,
    ignores: false,
    // How many requests ran at once, at most.
    running: 0,
    most: 0,
  };
  const error = (status: number, said: string): CliAnswer => ({ code: 1, stdout: "", stderr: `Error: ${status} ${said}` });
  const run: RunBkt = async (args, options) => {
    site.running++;
    site.most = Math.max(site.most, site.running);
    try {
      await Promise.resolve();
      return await respond(args, options);
    } finally {
      site.running--;
    }
  };
  const respond: RunBkt = async (args) => {
    if (site.missing) throw new (await import("./bkt")).NoBkt();
    const path = args[1];
    const param = (name: string) => {
      const at = args.findIndex((arg, index) => args[index - 1] === "--param" && arg.startsWith(`${name}=`));
      return at < 0 ? undefined : args[at].slice(name.length + 1);
    };
    // A page of a list, as asked for, newest first where that's asked.
    const answer = (body: unknown): CliAnswer => {
      const values = (body as { values?: { created_on?: string }[] }).values;
      if (!values) return { code: 0, stdout: JSON.stringify(body), stderr: "" };
      const sorted = param("sort") === "-created_on" ? values.toSorted((a, b) => (b.created_on ?? "").localeCompare(a.created_on ?? "")) : values;
      const size = Number(param("pagelen") ?? 50);
      const page = Number(param("page") ?? 1);
      const shown = sorted.slice((page - 1) * size, page * size);
      return { code: 0, stdout: JSON.stringify({ values: shown, ...(page * size < sorted.length ? { next: "more" } : {}) }), stderr: "" };
    };
    site.asked.push(path);
    if (!site.signedIn) return { code: 1, stdout: "", stderr: "Error: no active context; run `bkt context use <name>`" };
    if (path === "/user") return answer(site.signedIn);
    const method = args[args.indexOf("--method") + 1] ?? "GET";
    const body = args.includes("--input") ? JSON.parse(args[args.indexOf("--input") + 1]) : undefined;
    if (/^\/workspaces\/[^/]+\/members$/.test(path)) return answer({ values: site.members.map((user) => ({ user })) });
    if (path.endsWith("/effective-default-reviewers")) return answer({ values: [{ user: carol }] });
    if (/\/refs\/branches\//.test(path)) return answer({ default_merge_strategy: site.strategy });
    if (path === "/user/workspaces") return answer({ values: site.workspaces.map((slug) => ({ workspace: { slug } })) });
    // A repository's requests fail, or a workspace's list of repositories.
    for (const [repo, status] of site.failing) if (repo.includes("/") ? path.startsWith(`/repositories/${repo}/`) : path === `/repositories/${repo}`) return error(status, "Something went wrong");
    const q = param("q") ?? "";
    const mine = /^\/workspaces\/([^/]+)\/pullrequests\/(.+)$/.exec(path);
    if (mine) {
      const states = [...q.matchAll(/state = "(\w+)"/g)].map(([, state]) => state);
      const since = /updated_on > (\S+?)\)*$/.exec(q)?.[1];
      return answer({
        values: site.prs
          .map(({ pr }) => pr)
          .filter(
            (pr) =>
              pr.author?.uuid === mine[2] && pr.destination.repository.full_name.startsWith(`${mine[1]}/`) && states.includes(pr.state) && (pr.state === "OPEN" || !since || pr.updated_on > since),
          ),
      });
    }
    const recent = /^\/repositories\/([^/]+)$/.exec(path);
    if (recent) return answer({ values: site.repositories.filter((repo) => repo.startsWith(`${recent[1]}/`)).map((full_name) => ({ full_name })) });
    const repository = /^\/repositories\/([^/]+\/[^/]+)$/.exec(path);
    if (repository) return site.repositories.includes(repository[1]) ? answer({ full_name: repository[1], mainbranch: { name: "main" } }) : error(404, "Not Found");
    const list = /^\/repositories\/([^/]+\/[^/]+)\/pullrequests$/.exec(path);
    if (list) {
      const uuid = /reviewers\.uuid = "([^"]+)"/.exec(q)?.[1];
      return answer({
        values: site.prs.map(({ pr }) => pr).filter((pr) => pr.destination.repository.full_name === list[1] && pr.state === "OPEN" && (pr.reviewers ?? []).some((one) => one.uuid === uuid)),
      });
    }
    const one = /^\/repositories\/([^/]+\/[^/]+)\/pullrequests\/(\d+)(?:\/([\w/]+))?$/.exec(path);
    const pr = one && site.prs.find(({ pr }) => pr.destination.repository.full_name === one[1] && pr.id === Number(one[2]));
    if (one && !pr) return error(404, "Not Found");
    if (pr) {
      const part = one[3];
      if (!part && method === "PUT") {
        if (site.ignores) return answer({});
        if (body.draft !== undefined) pr.pr.draft = body.draft;
        if (body.reviewers) pr.pr.reviewers = site.members.filter((user) => body.reviewers.some((one: User) => one.uuid === user.uuid));
        return answer(pr.pr);
      }
      if (!part) return answer(pr.pr);
      if (part === "merge" && method === "POST") {
        if (site.moves) return error(409, "Conflict");
        site.merged.push({ id: pr.pr.id, strategy: body.merge_strategy });
        Object.assign(pr.pr, { state: "MERGED", closed_by: site.signedIn, closed_on: at(0) });
        return answer(pr.pr);
      }
      if (part === "decline" && method === "POST") return answer(Object.assign(pr.pr, { state: "DECLINED", closed_by: site.signedIn, closed_on: at(0) }));
      if (part === "comments" && method === "POST") {
        pr.comments.push(comment(site.signedIn, body.content.raw, at(0)));
        return answer(pr.comments.at(-1));
      }
      if (part === "comments") return answer({ values: pr.comments });
      if (part === "tasks") return answer({ values: pr.tasks });
      if (part === "statuses") return answer({ values: pr.statuses });
      if (part === "activity") return answer({ values: pr.pushes.toReversed().map(({ at: date, head }) => ({ update: { date, source: { commit: { hash: head } } } })) });
      if (part === "diffstat") return answer({ values: [{ lines_added: 3, lines_removed: 1 }] });
      if (part === "mergeability/checks" && site.noChecks) return answer({});
      if (part === "mergeability/checks")
        return answer({
          values: [
            { type: "pullrequest_state_check", status: "PASSED", blocking: false },
            { type: "git_mergeability_check", status: pr.conflict ? "FAILED" : "PASSED", reason: pr.conflict ? "conflicts" : "clean", blocking: !!pr.conflict },
            ...site.blocking.map((check) => ({ ...check, status: "FAILED", blocking: true })),
          ],
        });
    }
    return error(404, `Not Found: ${path}`);
  };
  return { site, run };
}

async function started(prs: Made[], config: Record<string, unknown> = {}) {
  const { site, run } = bitbucket();
  site.prs = prs;
  const h = harness({ refreshMinutes: 600, ...config }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
  await h.start();
  const refresh = async (feed: "live" | "history" = "live") => (h.jump(MINUTE), h.service.get(feed));
  return { ...h, site, refresh };
}
const cards = (view: AttentionView): Item[] => view.doing.flatMap(({ items }) => items);
const card = (view: AttentionView, of: string) => [...cards(view), ...view.waiting.flatMap(({ items }) => items)].find((item) => item.key === of);
const sectionOf = (view: AttentionView, of: string) => card(view, of)?.section;

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("my pull requests on Bitbucket", () => {
  it("SRC-01, PRS-01, PRS-12: failing builds, nobody asked, and asked, each where GitHub's would be", async () => {
    const failing = made("acme/shop", 1, me);
    failing.statuses = [
      { key: "build", name: "Build", state: "FAILED", url: "https://ci.example/1" },
      { key: "lint", state: "SUCCESSFUL" },
    ];
    const asked = made("acme/shop", 2, me, { reviewers: [bob], participants: [reviewer(bob)] });
    const alone = made("acme/tools", 3, me);
    const view = await now((await started([failing, asked, alone])).service);
    expect([sectionOf(view, key("acme/shop", 1)), sectionOf(view, key("acme/shop", 2)), sectionOf(view, key("acme/tools", 3))]).toEqual(["ci", "wait_review", "needs_reviewer"]);
    expect(card(view, key("acme/shop", 1))?.chips.map(({ text }) => text)).toContain("CI failing");
    expect(card(view, key("acme/shop", 2))?.waitingOn?.map(({ login, name }) => [login, name])).toEqual([[bob.account_id, "Bob"]]);
    // Merge where nobody reviews and nothing blocks it, and not while its builds fail [PRS-12].
    expect(card(view, key("acme/tools", 3))?.actions).toContain("merge");
    expect(card(view, key("acme/shop", 1))?.actions).not.toContain("merge");
  });

  it("PRS-02: an open thread in the code or an open task is left to address; a resolved one isn't", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, null, at(-HOUR))], comment_count: 1 });
    pr.comments = [comment(bob, "Rename this", at(-HOUR), { inline: { path: "a.ts", to: 3 } })];
    const h = await started([pr]);
    let view = await now(h.service);
    expect([sectionOf(view, key("acme/shop", 1)), card(view, key("acme/shop", 1))?.chips.map(({ text }) => text)]).toEqual(["changes", expect.arrayContaining(["1 unresolved"])]);
    // Resolving moves only its time, which is enough to read it again.
    pr.comments[0].resolution = { created_on: at(0) };
    pr.pr.updated_on = at(0);
    pr.tasks = [{ id: 1, created_on: at(0), state: "UNRESOLVED", content: { raw: "Add a test" }, creator: bob }];
    pr.pr.task_count = 1;
    view = await h.refresh();
    expect(card(view, key("acme/shop", 1))?.chips.map(({ text }) => text)).toContain("1 unresolved");
    pr.tasks[0].state = "RESOLVED";
    pr.pr.task_count = 0;
    pr.pr.updated_on = at(MINUTE);
    view = await h.refresh();
    expect(sectionOf(view, key("acme/shop", 1))).toBe("wait_review");
  });

  it("PRS-02: changes asked for are mine until I push after them, as Bitbucket noted the push", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "changes_requested", at(-2 * HOUR))] });
    const h = await started([pr]);
    expect(sectionOf(await now(h.service), key("acme/shop", 1))).toBe("changes");
    pr.pushes.push({ at: at(-HOUR), head: "head-1b" });
    pr.pr.source.commit = { hash: "head-1b" };
    pr.pr.updated_on = at(-HOUR);
    const view = await h.refresh();
    expect(sectionOf(view, key("acme/shop", 1))).toBe("wait_reviewer");
    expect(card(view, key("acme/shop", 1))?.waitingOn?.map(({ name }) => name)).toEqual(["Bob"]);
  });

  it("MEN-01, MEN-02: someone who tags me is waiting, by name, until I reply", async () => {
    const pr = made("acme/shop", 1, me, { comment_count: 1 });
    pr.comments = [comment(carol, `@{${me.account_id}} can you check the numbers?`, at(-HOUR))];
    const h = await started([pr]);
    let view = await now(h.service);
    expect(card(view, key("acme/shop", 1))?.person).toMatchObject({ login: carol.account_id, name: "Carol", snippet: expect.stringContaining("@Me can you check") });
    expect(sectionOf(view, key("acme/shop", 1))).toBe("reply");
    pr.comments.push(comment(me, "Done", at(0)));
    pr.pr.comment_count = 2;
    view = await h.refresh();
    expect(sectionOf(view, key("acme/shop", 1))).not.toBe("reply");
  });

  it("UPS-01: a conflict Bitbucket found is said, once it's near merging", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "approved", at(-HOUR))] });
    pr.conflict = true;
    const view = await now((await started([pr])).service);
    expect(card(view, key("acme/shop", 1))?.chips.map(({ text }) => text)).toContain("conflicts");
  });

  it("GH-01: what hasn't changed isn't read again, and a new comment, which moves only their count, is", async () => {
    const pr = made("acme/shop", 1, me);
    const h = await started([pr]);
    const comments = () => h.site.asked.filter((path) => path.endsWith("/comments")).length;
    const before = comments();
    await h.refresh();
    expect(comments()).toBeLessThanOrEqual(before);
    pr.comments = [comment(carol, `@{${me.account_id}} ping`, at(0))];
    pr.pr.comment_count = 1;
    const view = await h.refresh();
    expect(sectionOf(view, key("acme/shop", 1))).toBe("reply");
  });
});

describe("a long conversation, and many at once", () => {
  it("MEN-01, FRESH-01: past the comments read, the newest are what's read, and that's said", async () => {
    const pr = made("acme/shop", 1, me);
    pr.comments = Array.from({ length: 520 }, (_, n) => comment(carol, `Note ${n}`, at(-1000 * MINUTE + n * MINUTE)));
    pr.comments.push(comment(carol, `@{${me.account_id}} the last word`, at(0)));
    pr.pr.comment_count = pr.comments.length;
    const view = await now((await started([pr])).service);
    expect(card(view, key("acme/shop", 1))?.person?.snippet).toMatch(/the last word/);
    expect(feedLine(view.feeds.live)?.problems.join()).toMatch(/Only the last 500 comments/);
  });

  it("SES-04: an Address session on a conversation that's cut says so, and not that nothing is left", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "changes_requested", at(-HOUR))] });
    pr.comments = [comment(bob, "An old thread", at(-2000 * MINUTE), { inline: { path: "a.ts", to: 1 } })];
    pr.comments.push(...Array.from({ length: 520 }, (_, n) => comment(bob, `Resolved ${n}`, at(-1000 * MINUTE + n * MINUTE), { inline: { path: "b.ts", to: 1 }, resolution: { created_on: at(0) } })));
    pr.pr.comment_count = pr.comments.length;
    const h = await started([pr]);
    const target = card(await now(h.service), key("acme/shop", 1))!.target;
    const prompt = contextText(await h.service.source(target.repo).sessionContext("address", target));
    expect(prompt).toMatch(/Only the last 500 comments/);
    expect(prompt).not.toMatch(/No unresolved review threads/);
  });

  it("GH-01: no more than six requests to Bitbucket run at once", async () => {
    const prs = Array.from({ length: 12 }, (_, n) => made("acme/shop", n + 1, me, { task_count: 1 }));
    const h = await started(prs);
    expect(h.site.most).toBeLessThanOrEqual(6);
  });
});

describe("others' pull requests asking for my review", () => {
  const asking = (fields: Partial<PullRequest> = {}) => made("acme/shop", 7, bob, { reviewers: [me], participants: [reviewer(me)], ...fields });

  it("REV-01: one in a repository of mine or of my pull requests shows, and once I've decided, it's gone", async () => {
    const theirs = asking();
    const h = await started([made("acme/shop", 1, me), theirs]);
    expect(sectionOf(await now(h.service), key("acme/shop", 7))).toBe("review");
    theirs.pr.participants = [reviewer(me, "approved", at(0))];
    theirs.pr.updated_on = at(0);
    expect(card(await h.refresh(), key("acme/shop", 7))).toBeUndefined();
  });

  it("REV-01, GH-01: one in another recently active repository shows within a few refreshes, as those are asked in turn", async () => {
    const { site, run } = bitbucket();
    site.prs = [asking({ destination: { ...asking().pr.destination, repository: { full_name: "acme/far", uuid: "{far}" } } })];
    site.repositories = [...Array.from({ length: 9 }, (_, n) => `acme/r${n}`), "acme/far"];
    const started = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
    await started.start();
    const h = { site, refresh: async () => (started.jump(MINUTE), started.service.get("live")) };
    const shown = [];
    for (let refresh = 0; refresh < 4; refresh++) shown.push(!!card(await h.refresh(), key("acme/far", 7)));
    expect(shown).toContain(true);
    // Once found, it stays while the others take their turn.
    expect(shown.slice(shown.indexOf(true))).not.toContain(false);
    // No refresh asks more than a few repositories beyond those it knows.
    expect(new Set(h.site.asked.filter((path) => /^\/repositories\/acme\/r\d\/pullrequests$/.test(path))).size).toBeLessThanOrEqual(9);
  });

  it("REV-02: pushed to after I asked for changes, it's Review again, from the commits since", async () => {
    const theirs = asking({ participants: [reviewer(me, "changes_requested", at(-3 * HOUR))] });
    const h = await started([made("acme/shop", 1, me), theirs]);
    expect(card(await now(h.service), key("acme/shop", 7))).toBeUndefined();
    theirs.pushes.push({ at: at(-HOUR), head: "head-7b" });
    theirs.pr.source.commit = { hash: "head-7b" };
    theirs.pr.updated_on = at(-HOUR);
    const again = card(await h.refresh(), key("acme/shop", 7));
    expect(again?.section).toBe("review");
    expect(again?.chips.map(({ text }) => text)).toContain("review again");
  });

  it("REV-02, SES-04: a Review again session is told what I said and which commit I reviewed", async () => {
    const theirs = asking({ participants: [reviewer(me, "changes_requested", at(-3 * HOUR))], comment_count: 1 });
    theirs.comments = [comment(me, "Round per currency", at(-3 * HOUR), { inline: { path: "a.ts", to: 3 } })];
    theirs.pushes.push({ at: at(-HOUR), head: "head-7b" });
    theirs.pr.source.commit = { hash: "head-7b" };
    const h = await started([made("acme/shop", 1, me), theirs]);
    const target = card(await now(h.service), key("acme/shop", 7))!.target;
    const prompt = contextText(await h.service.source(target.repo).sessionContext("review", target));
    for (const said of ["you asked for changes", "head-7..head-7b", "Round per currency"]) expect(prompt).toContain(said);
  });

  it("REV-02: in a stack, each asking again is told by its own last review", async () => {
    const bottom = asking();
    const top = made("acme/shop", 8, bob, { reviewers: [me], participants: [reviewer(me, "changes_requested", at(-3 * HOUR))], comment_count: 1 });
    top.pr.destination = { ...top.pr.destination, branch: { name: "branch-7" } };
    top.comments = [comment(me, "Name the field", at(-3 * HOUR), { inline: { path: "b.ts", to: 2 } })];
    top.pushes.push({ at: at(-HOUR), head: "head-8b" });
    top.pr.source.commit = { hash: "head-8b" };
    const h = await started([made("acme/shop", 1, me), bottom, top]);
    const item = cards(await now(h.service)).find(({ target }) => target.stack?.some(({ number }) => number === 8))!;
    const prompt = contextText(await h.service.source(item.target.repo).sessionContext("review", item.target));
    for (const said of ["Your last review of #8", "you asked for changes", "head-8..head-8b", "Name the field"]) expect(prompt).toContain(said);
  });

  it("REV-02: a push after my approval alone doesn't ask again", async () => {
    const theirs = asking({ participants: [reviewer(me, "approved", at(-3 * HOUR))] });
    theirs.pushes.push({ at: at(-HOUR), head: "head-7b" });
    const view = await now((await started([made("acme/shop", 1, me), theirs])).service);
    expect(card(view, key("acme/shop", 7))).toBeUndefined();
  });

  it("REV-01, GH-01: past the repositories asked every time, the rest of those chosen are asked in turn", async () => {
    const chosen = Array.from({ length: 31 }, (_, n) => `acme/c${n}`);
    const { site, run } = bitbucket();
    site.repositories = chosen;
    site.prs = [asking({ destination: { ...asking().pr.destination, repository: { full_name: "acme/c30", uuid: "{c30}" } } })];
    const service = harness({ refreshMinutes: 600, bitbucket: { repositories: chosen } }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
    await service.start();
    const shown = [];
    for (let refresh = 0; refresh < 3; refresh++) shown.push(!!card((service.jump(MINUTE), await service.service.get("live")), key("acme/c30", 7)));
    expect(shown).toContain(true);
  });

  it("REV-01: one that asks for my review stays asked once its repository is no longer among the recently active", async () => {
    const { site, run } = bitbucket();
    site.repositories = ["acme/far"];
    site.prs = [asking({ destination: { ...asking().pr.destination, repository: { full_name: "acme/far", uuid: "{far}" } } })];
    let clock = START;
    const h = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => clock)] });
    await h.start();
    expect(card(await now(h.service), key("acme/far", 7))).toBeDefined();
    site.repositories = Array.from({ length: 40 }, (_, n) => `acme/new${n}`);
    const shown = [];
    for (let refresh = 0; refresh < 12; refresh++) {
      clock += 61 * MINUTE;
      h.jump(61 * MINUTE);
      shown.push(!!card(await h.service.get("live"), key("acme/far", 7)));
    }
    expect(shown).not.toContain(false);
  });

  it("REV-01, GH-01: past a page of recently active repositories, the rest are asked in turn too", async () => {
    const { site, run } = bitbucket();
    site.repositories = Array.from({ length: 60 }, (_, n) => `acme/r${n}`);
    site.prs = [asking({ destination: { ...asking().pr.destination, repository: { full_name: "acme/r55", uuid: "{r55}" } } })];
    const h = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
    await h.start();
    let found = false;
    for (let refresh = 0; refresh < 16 && !found; refresh++) found = !!card((h.jump(MINUTE), await h.service.get("live")), key("acme/r55", 7));
    expect(found).toBe(true);
  });

  it("FRESH-01: past the recently active repositories that are listed, that's said on every refresh", async () => {
    const { site, run } = bitbucket();
    site.repositories = Array.from({ length: 210 }, (_, n) => `acme/r${n}`);
    const h = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
    await h.start();
    for (let refresh = 0; refresh < 2; refresh++) expect(feedLine((h.jump(MINUTE), await h.service.get("live")).feeds.live)?.problems.join()).toMatch(/Only acme's 200/);
  });

  it("PRIV-01: another account signed in doesn't see what the last one was asked, even where a repository can't be asked", async () => {
    const h = await started([made("acme/shop", 1, me), asking()]);
    expect(card(await now(h.service), key("acme/shop", 7))).toBeDefined();
    h.site.signedIn = carol;
    h.site.failing.set("acme/shop", 500);
    await h.refresh();
    expect(card(await h.refresh(), key("acme/shop", 7))).toBeUndefined();
  });

  it("FRESH-01: the recently active repositories that can't be listed are those of before, and that's said", async () => {
    const { site, run } = bitbucket();
    site.prs = [asking()];
    let clock = START;
    const service = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => clock)] });
    await service.start();
    expect(card(await now(service.service), key("acme/shop", 7))).toBeDefined();
    const listing = site.repositories;
    site.repositories = [];
    site.failing.set("acme", 500);
    clock += 61 * MINUTE;
    service.jump(61 * MINUTE);
    const view = await service.service.get("live");
    site.repositories = listing;
    expect(card(view, key("acme/shop", 7))).toBeDefined();
    expect(feedLine(view.feeds.live)?.problems.join()).toMatch(/recently active/);
  });

  it("FRESH-01: a repository that can't be asked keeps what it said before, and that's said", async () => {
    const h = await started([made("acme/shop", 1, me), asking()]);
    h.site.failing.set("acme/shop", 500);
    const view = await h.refresh();
    expect(sectionOf(view, key("acme/shop", 7))).toBe("review");
    expect(feedLine(view.feeds.live)?.problems.join()).toMatch(/acme\/shop/);
  });
});

describe("what's done on Bitbucket", () => {
  const approved = (fields: Partial<PullRequest> = {}) => made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "approved", at(-HOUR))], ...fields });
  const acting = async (prs: Made[]) => {
    const h = await started(prs);
    const view = await now(h.service);
    const at = (of: string) => card(view, of)!;
    return { ...h, view, at, source: h.service.source(`${HOST}/acme/shop`, "merge") };
  };

  it("PRS-03, PRS-04: an approved one with nothing in the way offers Merge, which merges the head I saw by the branch's own strategy", async () => {
    const h = await acting([approved()]);
    const item = h.at(key("acme/shop", 1));
    expect([item.section, item.actions]).toEqual(["ready", ["merge"]]);
    await h.source.merge(item.target);
    expect(h.site.merged).toEqual([{ id: 1, strategy: "squash" }]);
    expect(sectionOf(await h.refresh(), key("acme/shop", 1))).toBeUndefined();
  });

  it("PRS-04, SAFE-01: Merge refuses a head I haven't seen, and what Bitbucket's checks block, in plain words", async () => {
    const pr = approved();
    const h = await acting([pr]);
    const { target } = h.at(key("acme/shop", 1));
    pr.pr.source.commit = { hash: "head-1b" };
    await expect(h.source.merge(target)).rejects.toThrow(/haven't seen/);
    pr.pr.source.commit = { hash: "head-1" };
    h.site.blocking = [{ type: "standard_merge_check", check: { kind: "resolved_tasks" } }];
    await expect(h.source.merge(target)).rejects.toThrow("Bitbucket won't merge it: it has open tasks.");
    h.site.blocking = [];
    h.site.moves = true;
    await expect(h.source.merge(target)).rejects.toThrow(/moved while Bitbucket merged it/);
    expect(h.site.merged).toEqual([]);
  });

  it("PRS-04: a check that blocks it, or that I may not merge, means no Merge on the card", async () => {
    for (const blocking of [[{ type: "standard_merge_check", check: { kind: "minimum_approvals" } }], [{ type: "current_user_permission_check" }]]) {
      const { site, run } = bitbucket();
      site.prs = [approved()];
      site.blocking = blocking;
      const h = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
      await h.start();
      expect(card(await now(h.service), key("acme/shop", 1))?.actions).not.toContain("merge");
    }
  });

  it("PRS-07, ATT-14: Close declines it with my comment first, and offers no Undo, as Bitbucket can't open it again", async () => {
    const pr = made("acme/shop", 1, me, { draft: true, updated_on: at(-60 * 24 * HOUR) });
    const h = await acting([pr]);
    await h.service.source(`${HOST}/acme/shop`, "close").close(h.at(key("acme/shop", 1)).target, "Not needed any more");
    expect([pr.pr.state, pr.comments.at(-1)?.content.raw]).toEqual(["DECLINED", "Not needed any more"]);
    expect(h.view.hosts?.[HOST]?.supports).not.toContain("reopen");
  });

  it("PRS-11, ATT-14: a draft is made ready, and back for Undo", async () => {
    const pr = made("acme/shop", 1, me, { draft: true });
    const h = await acting([pr]);
    const source = h.service.source(`${HOST}/acme/shop`, "setReady");
    const { target } = h.at(key("acme/shop", 1));
    await source.setReady(target, true);
    expect(pr.pr.draft).toBe(false);
    await source.setReady(target, false);
    expect(pr.pr.draft).toBe(true);
  });

  it("PRS-12, ATT-14: reviewers are asked by account or by name in the workspace, keeping who's asked, and taken off for Undo", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [carol] });
    const h = await acting([pr]);
    const source = h.service.source(`${HOST}/acme/shop`, "requestReviewers");
    const { target } = h.at(key("acme/shop", 1));
    await source.requestReviewers(target, [bob.account_id!], true);
    expect(pr.pr.reviewers?.map(({ display_name }) => display_name)).toEqual(["Bob", "Carol"]);
    await source.requestReviewers(target, ["bob"], false);
    expect(pr.pr.reviewers?.map(({ display_name }) => display_name)).toEqual(["Carol"]);
    await expect(source.requestReviewers(target, ["nobody"], true)).rejects.toThrow("nobody isn't someone in acme on Bitbucket.");
    const choices = await source.reviewerChoices(target, [], me.account_id!);
    expect([choices.suggested.map(({ name }) => name), choices.members?.map(({ name }) => name)]).toEqual([["Carol"], ["Bob", "Carol"]]);
  });

  it("SAFE-01: Merge refuses when Bitbucket doesn't say whether it can merge", async () => {
    const h = await acting([approved()]);
    h.site.noChecks = true;
    await expect(h.source.merge(h.at(key("acme/shop", 1)).target)).rejects.toThrow("Bitbucket didn't say whether it can merge. Refresh and try again.");
    expect(h.site.merged).toEqual([]);
  });

  it("PRIV-01, SAFE-01: with another account signed in meanwhile, nothing is done and that's said", async () => {
    const pr = made("acme/shop", 1, me, { draft: true, reviewers: [bob], participants: [reviewer(bob, "approved", at(-HOUR))] });
    const h = await acting([pr]);
    const { target } = h.at(key("acme/shop", 1));
    h.site.signedIn = carol;
    const source = (action: "merge" | "close" | "setReady" | "requestReviewers") => h.service.source(`${HOST}/acme/shop`, action);
    for (const attempt of [
      () => source("merge").merge(target),
      () => source("close").close(target, "Not needed"),
      () => source("setReady").setReady(target, true),
      () => source("requestReviewers").requestReviewers(target, [carol.account_id!], true),
    ])
      await expect(attempt()).rejects.toThrow("Another account signed in to bitbucket.org meanwhile.");
    expect([pr.pr.state, pr.pr.draft, pr.pr.reviewers?.map(({ display_name }) => display_name), pr.comments, h.site.merged]).toEqual(["OPEN", true, ["Bob"], [], []]);
  });

  it("PRS-12: someone is asked by their account though another's name is the same, and a name two people share is refused", async () => {
    const pr = made("acme/shop", 1, me);
    const h = await acting([pr]);
    const source = h.service.source(`${HOST}/acme/shop`, "requestReviewers");
    const { target } = h.at(key("acme/shop", 1));
    const dana = [user("dana"), { ...user("dana2"), display_name: "Dana" }];
    h.site.members = [{ ...user("eve"), display_name: bob.account_id }, ...h.site.members, ...dana];
    await source.requestReviewers(target, [bob.account_id!], true);
    expect(pr.pr.reviewers?.map(({ display_name }) => display_name)).toEqual(["Bob"]);
    await expect(source.requestReviewers(target, ["Dana"], true)).rejects.toThrow("Several people in acme are called Dana; pick them from the list.");
    expect(pr.pr.reviewers?.map(({ display_name }) => display_name)).toEqual(["Bob"]);
  });

  it("PRS-12: a member past the first hundred can be picked and asked", async () => {
    const pr = made("acme/shop", 1, me);
    const h = await acting([pr]);
    const { target } = h.at(key("acme/shop", 1));
    const late = user("zoe");
    h.site.members = [...Array.from({ length: 150 }, (_, n) => user(`member${n}`)), late];
    const choices = await h.service.source(`${HOST}/acme/shop`, "requestReviewers").reviewerChoices(target, [], me.account_id!);
    expect(choices.members?.map(({ name }) => name)).toContain("Zoe");
    await h.service.source(`${HOST}/acme/shop`, "requestReviewers").requestReviewers(target, [late.account_id!], true);
    expect(pr.pr.reviewers?.map(({ display_name }) => display_name)).toEqual(["Zoe"]);
  });

  it("PRS-12: in a workspace too big to read whole, a name isn't taken for one member's, and the list says it's cut", async () => {
    const pr = made("acme/shop", 1, me);
    const h = await acting([pr]);
    const { target } = h.at(key("acme/shop", 1));
    h.site.members = [user("dana"), ...Array.from({ length: 1100 }, (_, n) => user(`member${n}`)), { ...user("dana2"), display_name: "Dana" }];
    await expect(h.service.source(`${HOST}/acme/shop`, "requestReviewers").requestReviewers(target, ["Dana"], true)).rejects.toThrow(
      "acme has too many members to find Dana by name; pick them from the list.",
    );
    expect(pr.pr.reviewers ?? []).toEqual([]);
    const choices = await h.service.source(`${HOST}/acme/shop`, "requestReviewers").reviewerChoices(target, [], me.account_id!);
    expect(choices.teamsNote).toBe("Only the first 1000 of the workspace's members are listed");
  });

  it("PRS-11, PRS-12: a change Bitbucket doesn't confirm isn't said to be done", async () => {
    const pr = made("acme/shop", 1, me, { draft: true });
    const h = await acting([pr]);
    const { target } = h.at(key("acme/shop", 1));
    h.site.ignores = true;
    await expect(h.service.source(`${HOST}/acme/shop`, "setReady").setReady(target, true)).rejects.toThrow("Bitbucket left it a draft.");
    await expect(h.service.source(`${HOST}/acme/shop`, "requestReviewers").requestReviewers(target, [bob.account_id!], true)).rejects.toThrow("Bitbucket didn't ask Bob.");
  });

  it("SAFE-01: nothing else can be done on Bitbucket", async () => {
    const h = await acting([]);
    for (const action of ["updateBranch", "setAutoMerge", "rerunFailed", "react", "claim", "closeIssue"] as const) expect(() => h.service.source(`${HOST}/acme/shop`, action)).toThrow(/can't/);
  });
});

describe("History and what others did", () => {
  it("HIS-01, HIS-07: mine merged lately is finished; one merged by someone else says who", async () => {
    const mineMerged = made("acme/shop", 1, me, { state: "MERGED", updated_on: at(-HOUR), closed_by: me });
    const theirsMerged = made("acme/shop", 2, me, { state: "MERGED", updated_on: at(-HOUR), closed_by: bob });
    const declined = made("acme/shop", 3, me, { state: "DECLINED", updated_on: at(-HOUR), closed_by: me });
    const h = await started([mineMerged, theirsMerged, declined]);
    const view = await h.refresh("history");
    expect(view.history.filter(({ section }) => section === "done").map(({ key: of }) => of)).toEqual(expect.arrayContaining([key("acme/shop", 1), key("acme/shop", 2)]));
    expect(view.history.map(({ key: of }) => of)).not.toContain(key("acme/shop", 3));
    expect(view.history.find(({ change }) => change?.kind === "merged")?.change?.actor).toBe("Bob");
  });

  it("HIS-01: what merged is in the week it merged, though something happened on it later", async () => {
    const late = made("acme/shop", 5, me, { state: "MERGED", closed_on: at(-10 * 24 * HOUR), updated_on: at(-HOUR), closed_by: me });
    const view = await (await started([late])).refresh("history");
    expect(view.history.find(({ key: of }) => of === key("acme/shop", 5))?.closedAt).toBe(at(-10 * 24 * HOUR));
  });

  it("ATT-22: a finished pull request from a fork names its branch with the fork, so no session on a same-named branch is taken for it", async () => {
    const forked = made("acme/shop", 4, me, { state: "MERGED", updated_on: at(-HOUR) });
    forked.pr.source = { ...forked.pr.source, repository: { full_name: "me/shop" } };
    const view = await (await started([forked])).refresh("history");
    expect(view.history.find(({ key: of }) => of === key("acme/shop", 4))?.target.headRefName).toBe("me/shop:branch-4");
  });
});

describe("Bitbucket's sign-in and settings", () => {
  it("SRC-07: it's there where bkt is signed in, by name; without bkt or a sign-in, it isn't mentioned", async () => {
    const h = await started([]);
    expect((await h.service.setup()).hosts.map(({ host, status }) => [host, status?.name])).toEqual([[HOST, "Me"]]);
    for (const change of [{ missing: true }, { signedIn: null }]) {
      const { site, run } = bitbucket();
      Object.assign(site, change);
      const fresh = harness({ refreshMinutes: 600 }, undefined, { sources: [], adapters: [bitbucketCloud(run, () => START)] });
      await fresh.start();
      expect([(await fresh.service.setup()).hosts, fresh.service.unchecked]).toEqual([[], []]);
    }
  });

  it("SRC-07, FRESH-01: signed out later, its cards stay and that's said", async () => {
    const h = await started([made("acme/shop", 1, me)]);
    h.site.signedIn = null;
    const view = await h.refresh();
    expect(card(view, key("acme/shop", 1))).toBeDefined();
    expect(view.feeds.live.error).toMatch(/no active context/);
  });

  it("SRC-01, SRC-02: a workspace or repository chosen is checked as it's added, and only those are covered", async () => {
    const h = await started([made("acme/shop", 1, me), made("acme/tools", 2, me)], { bitbucket: { repositories: ["acme/tools"] } });
    expect(cards(await now(h.service)).map(({ key: of }) => of)).toEqual([key("acme/tools", 2)]);
    const check = h.service.sourceAt(HOST).checkCoverage!;
    expect(await check("repo", `https://${HOST}/acme/shop/src/main/`)).toEqual({ name: "acme/shop", error: null });
  });

  it("SRC-01: a repository chosen outside the workspaces chosen is covered too, in History as well", async () => {
    const elsewhere = made("other/shop", 2, me);
    const merged = made("other/shop", 3, me, { state: "MERGED", updated_on: at(-HOUR) });
    const h = await started([made("acme/shop", 1, me), elsewhere, merged], { bitbucket: { workspaces: ["acme"], repositories: ["other/shop"] } });
    expect(
      cards(await now(h.service))
        .map(({ key: of }) => of)
        .sort(),
    ).toEqual([key("acme/shop", 1), key("other/shop", 2)]);
    expect((await h.refresh("history")).history.map(({ key: of }) => of)).toContain(key("other/shop", 3));
  });

  it("GH-01: after too many requests nothing is asked of Bitbucket for a while, and that's said", async () => {
    const h = await started([made("acme/shop", 1, me)]);
    h.site.failing.set("acme/shop", 429);
    expect((await h.refresh()).feeds.live.error).toMatch(/no requests/);
    h.site.failing.clear();
    const sent = h.site.asked.length;
    await h.refresh();
    expect(h.site.asked.length).toBe(sent);
  });

  it("SES-08: a pull request's page on Bitbucket names its card", () => {
    expect(changeKeyOfUrl(`https://${HOST}/acme/shop/pull-requests/12/diff`)).toBe(key("acme/shop", 12));
    expect(changeKeyOfUrl(`https://${HOST}/acme/shop/src/main/`)).toBeNull();
  });
});

describe("a session on a Bitbucket pull request", () => {
  it("SES-04: Address is told who asked for changes and what's left to address, by name", async () => {
    const pr = made("acme/shop", 1, me, { reviewers: [bob], participants: [reviewer(bob, "changes_requested", at(-HOUR))], comment_count: 1, task_count: 1 });
    pr.comments = [comment(bob, `Rename this, @{${me.account_id}}`, at(-HOUR), { inline: { path: "a.ts", to: 3 } })];
    pr.tasks = [{ id: 1, created_on: at(-HOUR), state: "UNRESOLVED", content: { raw: "Add a test" }, creator: bob }];
    const h = await started([pr]);
    const target = card(await now(h.service), key("acme/shop", 1))!.target;
    const hosts = { [HOST]: { provider: "bitbucket" as const, supports: [] } };
    const prompt = renderPrompt("address", target, contextText(await h.service.source(target.repo).sessionContext("address", target)), AttentionConfig.parse({}), hosts);
    for (const said of ["Bob", "changes requested", "Rename this, @Me", "Add a test", "Bitbucket"]) expect(prompt).toContain(said);
    expect(prompt).not.toContain(me.account_id);
  });
});
