import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AttentionView, can, type FailingChecks, type Item, type ItemDetails, type ReviewerChoices, type Target } from "../../shared/attention";
import { issueOffers, mergeQuestion, rerunState } from "../../shared/item-view";
import { sheetDetail } from "../../shared/test-builders";
import { closeReasons } from "../../shared/words";
import { SYSTEMS } from "../../shared/systems";
import { finishText, wrapItems } from "../../shared/wrap-up";
import type { CliAnswer } from "../cli";
import type * as Ports from "../port";
import type { Store } from "../store";

// What's done on GitLab, from the app's request to what glab is run with, what the app is answered, and what the cards offer.
// GitLab and glab are made up.

const HOST = "git.example.com";
const PATH = "group/sub/app";
const REPO = `${HOST}/${PATH}`;
const key = (iid: number) => `${REPO}!${iid}`;
const url = (iid: number) => `https://${HOST}/${PATH}/-/merge_requests/${iid}`;
const sha = (of: string) => of.repeat(40);
const nodes = <T>(...found: T[]) => ({ nodes: found });
const who = (username: string) => ({ username, avatarUrl: null, bot: false });
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const note = (id: number, author: string, body: string, fields: object = {}) => ({
  id: `gid://gitlab/Note/${id}`,
  url: `${url(1)}#note_${id}`,
  createdAt: ago(2),
  system: false,
  body,
  bodyHtml: `<p><a class="gfm gfm-project_member" data-user="7" data-original="@me">@me</a> ${body}</p>`,
  author: who(author),
  discussion: { id: String(id), resolvable: false, resolved: false },
  awardEmoji: nodes(),
  ...fields,
});

// A merge request of mine that GitLab would merge, unless `fields` says otherwise.
const mr = (iid: number, fields: object = {}) => ({
  id: `gid://gitlab/MergeRequest/${iid}`,
  iid: String(iid),
  title: `Change ${iid}`,
  webUrl: url(iid),
  state: "opened",
  draft: false,
  createdAt: ago(50),
  updatedAt: ago(1),
  description: "",
  descriptionHtml: "",
  author: who("me"),
  notes: nodes(),
  awardEmoji: nodes(),
  project: { fullPath: PATH, repository: { rootRef: "main" }, squashReadOnly: false },
  sourceBranch: `b${iid}`,
  targetBranch: "main",
  diffHeadSha: sha("a"),
  sourceProjectId: 1,
  targetProjectId: 1,
  assignees: nodes(),
  commits: nodes({ committedDate: ago(48) }),
  headPipeline: { status: "SUCCESS" },
  conflicts: false,
  detailedMergeStatus: "MERGEABLE",
  divergedFromTargetBranch: false,
  shouldBeRebased: false,
  rebaseInProgress: false,
  mergeError: null as string | null,
  autoMergeEnabled: false,
  availableAutoMergeStrategies: [],
  mergeTrainsCount: null,
  approved: true,
  approvedBy: nodes(),
  userPermissions: { canMerge: true, updateMergeRequest: true, pushToSourceBranch: true },
  squashOnMerge: false,
  reviewers: nodes(),
  workItemRelations: nodes(),
  ...fields,
});

interface Sent {
  // A REST write's "PUT projects/…", or what a mutation changes.
  what: string;
  with: Record<string, unknown>;
}
type Answer = { body?: unknown; code?: number; stderr?: string };
const gitLab = () => ({
  mine: [] as object[],
  todos: [] as object[],
  assigned: [] as object[],
  merged: [] as object[],
  // What a write is answered, what a read of one thing is, and the scopes glab's token has.
  write: (_sent: Sent, _mutation: string): Answer => ({}),
  rest: {} as Record<string, () => unknown>,
  found: (_query: string): object | null => null,
  scopes: ["api"],
  signedIn: true,
  me: "me",

  sent: [] as Sent[],
  reads: [] as string[],
});
let site = gitLab();

// A refused request, as glab prints it.
const refused = (status: number, message: unknown): Answer => ({ code: 1, body: { message }, stderr: `glab: ${JSON.stringify(message)} (HTTP ${status})` });
const said = ({ body = {}, code = 0, stderr = "" }: Answer): CliAnswer => ({ code, stdout: typeof body === "string" ? body : JSON.stringify(body), stderr });

async function glab(args: string[], { input }: { input?: string }): Promise<CliAnswer> {
  if (args[0] === "config") return said({ body: `${HOST}\n` });
  if (args[0] === "auth") return said({ body: { hosts: [{ host: HOST, ...(site.signedIn ? { state: "success", user: "me" } : { state: "error", error: "401 Unauthorized" }) }] } });
  if (args[0] !== "api" || args[args.indexOf("--hostname") + 1] !== HOST) throw new Error(`Not asked of ${HOST}: ${args.join(" ")}`);
  const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
  const path = args.at(-1)!;
  if (method !== "GET") {
    const sent = { what: `${method} ${path}`, with: JSON.parse(input!) as Sent["with"] };
    site.sent.push(sent);
    return said(site.write(sent, ""));
  }
  if (!input) {
    site.reads.push(path);
    if (path === "personal_access_tokens/self") return said({ body: { scopes: site.scopes } });
    const answer = site.rest[path.split("?")[0]]?.();
    return answer === undefined ? said(refused(404, "404 Not found")) : said({ body: answer });
  }
  const { query, variables } = JSON.parse(input) as { query: string; variables: Record<string, unknown> };
  if (query.startsWith("mutation")) {
    const fields = [...query.matchAll(/(\w+): (\w+)\(input/g)];
    const sent = { what: fields.map(([, , name]) => name).join(" "), with: variables };
    site.sent.push(sent);
    const answer = site.write(sent, query);
    return said(answer.body ? answer : { body: { data: Object.fromEntries(fields.map(([, alias]) => [alias, { errors: [] }])) } });
  }
  site.reads.push(query);
  const currentUser = { username: site.me, webUrl: `https://${HOST}/${site.me}` };
  if (/\ba0: /.test(query)) return said({ body: { data: { currentUser, ...Object.fromEntries([...query.matchAll(/(a\d+): (.*)/g)].map(([, alias, asked]) => [alias, site.found(asked)])) } } });
  const list = query.includes("mrs:")
    ? { mrs: query.includes("authored") ? nodes(...site.merged) : nodes() }
    : query.includes("mergeRequests(approvedBy")
      ? nodes()
      : query.includes("issues(")
        ? query.includes("closedAt moved")
          ? nodes()
          : nodes(...site.assigned)
        : query.includes("todos(")
          ? { todos: nodes(...site.todos) }
          : query.includes("state: merged")
            ? { merged: nodes(), closed: nodes() }
            : query.includes("reviewRequested")
              ? { reviews: nodes() }
              : { mine: nodes(...site.mine) };
  return said({ body: { data: { currentUser, list } } });
}

type Handler = (input: unknown, context: unknown) => Promise<AttentionView>;
let stop = () => {};
let dir = "";

// The plugin with GitLab alone, its lists in.
async function plugin() {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), "attention-span-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ hostsOff: ["github.com"], gitlab: { nextUp: { projects: [PATH] } } }));
  vi.stubEnv("PASEO_ATTENTION_SPAN_DIR", dir);
  vi.stubEnv("PASEO_ATTENTION_SPAN_FIXTURE", "");
  vi.doMock("../port", async (original) => {
    const port = await original<typeof Ports>();
    const { gitLabHost } = await import("./source");
    // Read once, as a file isn't read on made-up time.
    const kept = (store: Store, config = store.loadConfig()) => ({ ...store, loadConfig: () => config, saveState: async () => {} });
    return { ...port, realPort: (store: Store) => ({ ...port.realPort(kept(store)), adapters: [gitLabHost(glab)] }) };
  });
  const handlers = new Map<string, Handler>();
  const { default: contribute } = await import("../../index.server");
  stop = contribute({ handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler), on: () => {} } as never);
  const ask = async (name: string, input: object) => handlers.get(name)!(input, { paseo: {} });
  const view = () => ask("attention.get", { refresh: "live" });
  await vi.waitFor(async () => expect((await view()).feeds.live.fetchedAt).not.toBeNull());
  site.reads = [];
  return { ask, view, get: () => ask("attention.get", { cached: true }), target: async (iid = 1) => card(await view(), iid)!.target };
}
const card = (view: AttentionView, iid = 1): Item | undefined => [...view.doing, ...view.waiting].flatMap(({ items }) => items).find((item) => item.key === key(iid));
const doing = (view: AttentionView) => view.doing.flatMap(({ items }) => items.map((item) => item.key));
const chips = (view: AttentionView, iid = 1) => card(view, iid)?.chips.map(({ text }) => text) ?? [];
const offered = (view: AttentionView, iid = 1) => card(view, iid)?.actions ?? [];

beforeEach(() => {
  site = gitLab();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stop();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("👍", () => {
  const asked = (...notes: object[]) => [{ createdAt: ago(1), target: { __typename: "MergeRequest", ...mr(1, { author: who("bob"), notes: nodes(...notes) }) } }];
  const react = (ids: string[], on = true): [string, object] => ["comment.react", { key: key(1), target: { key: key(1), repo: REPO }, subjectIds: ids, on }];

  it("MEN-07, ATT-14: reacts to the comments picked, shows it, and Undo takes it back", async () => {
    site.todos = asked(note(7, "bob", "could you look?"), note(8, "bob", "or this?"));
    const { ask, view } = await plugin();
    const ids = card(await view())!.person!.comments!.map(({ id }) => id);
    expect(offered(await view())).toContain("acknowledge");
    expect(chips(await ask(...react(ids)))).toContain("acknowledged");
    expect(site.sent).toEqual([{ what: "awardEmojiAdd awardEmojiAdd", with: { s0: "gid://gitlab/Note/7", s1: "gid://gitlab/Note/8" } }]);
    expect(chips(await ask(...react(ids, false)))).not.toContain("acknowledged");
    expect(site.sent.at(-1)).toMatchObject({ what: "awardEmojiRemove awardEmojiRemove" });
  });

  it("MEN-07: isn't offered for an issue's description, where a reaction can't be read and wouldn't clear it", async () => {
    const issue = {
      __typename: "Issue",
      id: "gid://gitlab/Issue/5",
      iid: "5",
      title: "Issue 5",
      webUrl: url(5),
      createdAt: ago(3),
      updatedAt: ago(1),
      state: "opened",
      reference: `${PATH}#5`,
      description: "@me",
      descriptionHtml: note(1, "bob", "?").bodyHtml,
      author: who("bob"),
      notes: nodes(),
    };
    site.todos = [{ createdAt: ago(1), target: issue }];
    const { view } = await plugin();
    expect((await view()).doing.flatMap(({ items }) => items).find((item) => item.key === `${REPO}#5`)!.actions).toEqual(["reply"]);
  });

  it.each(["gid://gitlab/User/1", "gid://gitlab/Note/1/../2", "7", "", "gid://gitlab/Note/1\n--method DELETE"])("SAFE-01: nothing is sent for %j, which isn't a comment", async (id) => {
    const { ask } = await plugin();
    await expect(ask(...react(["gid://gitlab/Note/1", id]))).rejects.toThrow("not a comment");
    expect(site.sent).toEqual([]);
  });

  it.each<[string, () => void, RegExp]>([
    ["refuses", () => void (site.write = () => ({ body: { data: { r0: { errors: ["Awardable is locked"] } } } })), /GitLab says: Awardable is locked/],
    [
      "is signed in with a token that only reads",
      () =>
        void (
          (site.scopes = ["read_api"]),
          (site.write = () => ({ body: { errors: [{ message: "The resource that you are attempting to access does not exist or you don't have permission to perform this action" }] }, code: 1 }))
        ),
      /token for git\.example\.com can read but not write.*glab auth login --hostname git\.example\.com/,
    ],
    [
      "doesn't let me",
      () =>
        void (site.write = () => ({
          body: { data: { r0: null }, errors: [{ message: "The resource that you are attempting to access does not exist or you don't have permission to perform this action" }] },
          code: 1,
        })),
      /You don't have permission for that on git\.example\.com/,
    ],
    ["signed me out", () => void ((site.signedIn = false), (site.write = () => refused(401, "401 Unauthorized"))), /Signed out of git\.example\.com/],
    ["fails", () => void (site.write = () => ({ body: "<html>", code: 1, stderr: "\n   ERROR  \n  502 Bad Gateway \n" })), /GitLab says: 502 Bad Gateway/],
  ])("SAFE-01, FRESH-02: where GitLab %s, that's said and nothing is shown as done", async (_how, so, says) => {
    site.todos = asked(note(7, "bob", "could you look?"));
    const { ask, get } = await plugin();
    so();
    await expect(ask(...react(["gid://gitlab/Note/7"]))).rejects.toThrow(says);
    expect(chips(await get())).not.toContain("acknowledged");
  });
});

// Each change to a merge request, as the app asks for it.
const changes: [name: string, input: object][] = [
  ["pr.ready", { ready: true }],
  ["pr.request-reviewers", { reviewers: ["bob"], on: true }],
  ["pr.close", { comment: "No" }],
  ["pr.reopen", {}],
  ["pr.update-branch", {}],
  ["pr.auto-merge", { on: true }],
  ["pr.auto-merge", { on: false }],
  ["pr.merge", {}],
  ["checks.rerun", { failing: [{ pr: 1, checks: [], runs: [{ id: 70, attempt: 1 }] }] }],
];

describe("every change to a merge request", () => {
  const elsewhere: [string, Partial<Target>][] = [
    ["an issue", { kind: "issue" }],
    ["another's key", { key: `${REPO}#1` }],
    ["a path with no project", { repo: `${HOST}/app?x=1/y` }],
    ["no number", { number: "1/../2" as never }],
    ["number 0", { number: 0 }],
  ];
  it.each(changes.flatMap(([name, input]) => elsewhere.map(([what, at]) => [name, what, input, at] as const)))("SAFE-01: %s sends nothing for %s", async (name, _what, input, at) => {
    site.mine = [mr(1)];
    const { ask, target } = await plugin();
    await expect(ask(name, { key: key(1), target: { ...(await target()), ...at }, ...input })).rejects.toThrow("not a merge request");
    expect(site.sent).toEqual([]);
  });
});

describe("Ready for review", () => {
  const set = (draft: boolean) => ({ body: { data: { done: { errors: [], mergeRequest: { draft } } } } });

  it("PRS-11, ATT-14: takes it out of draft, and Undo puts it back", async () => {
    site.mine = [mr(1, { draft: true, detailedMergeStatus: "DRAFT_STATUS" })];
    site.write = ({ with: { draft } }) => set(draft as boolean);
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["ready"]);
    expect(chips(await ask("pr.ready", { key: key(1), target, ready: true }))).toContain("ready for review");
    expect(chips(await ask("pr.ready", { key: key(1), target, ready: false }))).not.toContain("ready for review");
    expect(site.sent).toEqual([true, false].map((ready) => ({ what: "mergeRequestSetDraft", with: { path: PATH, iid: "1", draft: !ready } })));
  });

  it("PRS-11: isn't offered where I may not change it, nor said to be done where GitLab left it a draft", async () => {
    site.mine = [mr(1, { draft: true }), mr(2, { draft: true, userPermissions: { canMerge: true, updateMergeRequest: false } })];
    site.write = () => set(true);
    const { ask, view, get } = await plugin();
    expect([offered(await view(), 1), offered(await view(), 2)]).toEqual([["ready"], []]);
    await expect(ask("pr.ready", { key: key(1), target: card(await get())!.target, ready: true })).rejects.toThrow("left it a draft");
    expect(chips(await get())).not.toContain("ready for review");
  });
});

describe("Request review", () => {
  const reviewer = (id: number, username: string, reviewState: string) => ({ id: `gid://gitlab/User/${id}`, ...who(username), mergeRequestInteraction: { reviewState } });
  // Whom a merge request of mine has asked, and who did what before; GitLab does as it's told.
  function asked(...reviewers: ReturnType<typeof reviewer>[]) {
    const has = { reviewers, did: [] as object[], keeps: (names: string[]) => names };
    site.mine = [mr(1, { approved: false })];
    site.found = (query) => (query.includes('mergeRequest(iid: "1")') ? { mergeRequest: { reviewers: nodes(...has.reviewers), activity: nodes(...has.did) } } : null);
    site.write = ({ what, with: { names = [] } }) => {
      const after = has.keeps(names as string[]).map((name) => ({ username: name }));
      return {
        body: {
          data: {
            ...(what.includes("SetReviewers") ? { set: { errors: [], mergeRequest: { reviewers: nodes(...has.reviewers, ...after) } } } : {}),
            ...(what.includes("Rereview") ? { again0: { errors: [] } } : {}),
          },
        },
      };
    };
    return has;
  }
  const request = async ({ ask, get }: Awaited<ReturnType<typeof plugin>>, reviewers: string[], on = true) =>
    ask("pr.request-reviewers", { key: key(1), target: card(await get())!.target, reviewers, on });

  it("PRS-12, REV-02: asks who wasn't yet, and again who reviewed, in one write that keeps the rest", async () => {
    asked(reviewer(2, "Bob", "REVIEWED"), reviewer(3, "carol", "UNREVIEWED"));
    const app = await plugin();
    expect(chips(await request(app, ["bob", "carol", "dave"]))).toContain("review requested");
    expect(site.sent).toEqual([{ what: "mergeRequestSetReviewers mergeRequestReviewerRereview", with: { path: PATH, iid: "1", names: ["dave"], u0: "gid://gitlab/User/2" } }]);
  });

  it("ATT-14: Undo takes off whom I asked, but not who has reviewed, whose review would go with it", async () => {
    const has = asked();
    const app = await plugin();
    await request(app, ["dave"]);
    has.reviewers = [reviewer(4, "dave", "UNREVIEWED")];
    site.write = () => ({ body: { data: { set: { errors: [], mergeRequest: { reviewers: nodes() } } } } });
    expect(chips(await request(app, ["dave"], false))).not.toContain("review requested");
    expect(site.sent.at(-1)).toMatchObject({ what: "mergeRequestSetReviewers", with: { names: ["dave"] } });
    has.did = [{ body: "approved", createdAt: ago(9), author: who("dave"), systemNoteMetadata: { action: "approved" } }];
    site.sent = [];
    await expect(request(app, ["dave"], false)).rejects.toThrow("can't take back asking dave");
    expect(site.sent).toEqual([]);
  });

  it("PRS-12: someone GitLab left out without a word isn't said to be asked", async () => {
    asked().keeps = () => [];
    const app = await plugin();
    await expect(request(app, ["dave"])).rejects.toThrow(/didn't ask dave.*takes one reviewer/);
    expect(chips(await app.get())).not.toContain("review requested");
  });

  it.each(["acme/team", 'dave"}', ""])("PRS-12: %j isn't someone, so nothing is sent", async (name) => {
    asked();
    const app = await plugin();
    await expect(request(app, [name])).rejects.toThrow("only people can be asked");
    expect(site.sent).toEqual([]);
  });

  it("PRS-12: the picker offers people, the project's members who can review among them, and isn't offered where I may not ask", async () => {
    const member = (username: string, access_level = 30, state = "active") => ({ username, state, access_level, avatar_url: null });
    site.rest[`projects/${encodeURIComponent(PATH)}/members/all`] = () => [member("bob"), member("me"), member("guest", 10), member("gone", 30, "blocked"), member("project_12_bot_x")];
    site.mine = [mr(1, { approved: false }), mr(2, { approved: false, userPermissions: { canMerge: true, updateMergeRequest: false } })];
    const { ask, view } = await plugin();
    const { target } = card(await view())!;
    const choices = (await ask("pr.reviewer-choices", { target })) as unknown as ReviewerChoices;
    expect([choices.suggested, choices.teams, choices.members!.map(({ login }) => login)]).toEqual([[], [], ["bob"]]);
    expect(sheetDetail(card(await view())!, "request_review", await view())).toBe("Pick people to review !1");
    expect([offered(await view(), 1).includes("request_review"), offered(await view(), 2).includes("request_review")]).toEqual([true, false]);
  });
});

describe("Close", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;
  const stale = (fields: object = {}) => mr(1, { draft: true, detailedMergeStatus: "DRAFT_STATUS", updatedAt: ago(24 * 40), ...fields });
  const does = ({ with: { state_event: event } }: Sent) => ({ body: { state: event === "reopen" ? "opened" : "closed" } });

  it("PRS-07, ATT-14: closes a stale draft, with a comment only when I wrote one, and Undo reopens it", async () => {
    site.mine = [stale()];
    site.write = does;
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toContain("close");
    expect(card(await ask("pr.close", { key: key(1), target, comment: " " }))).toBeUndefined();
    expect(site.sent).toEqual([{ what: `PUT ${rest}`, with: { state_event: "close" } }]);
    const back = await ask("pr.reopen", { key: key(1), target });
    expect(card(back)).toBeDefined();
    expect(can(back, REPO, "reopen")).toBe(true);
    expect(site.sent.at(-1)).toEqual({ what: `PUT ${rest}`, with: { state_event: "reopen" } });
    site.sent = [];
    await ask("pr.close", { key: key(1), target, comment: "Superseded" });
    expect(site.sent).toEqual([
      { what: `POST ${rest}/notes`, with: { body: "Superseded" } },
      { what: `PUT ${rest}`, with: { state_event: "close" } },
    ]);
  });

  it.each<[string, Answer, RegExp]>([
    ["refuses", refused(403, "403 Forbidden"), /You don't have permission.*403 Forbidden/],
    [
      "is signed in with a token that only reads",
      { code: 1, body: { error: "insufficient_scope", error_description: "The request requires higher privileges than provided by the access token." } },
      /can read but not write/,
    ],
    ["leaves it open", { body: { state: "opened" } }, /GitLab left it opened/],
  ])("PRS-07: where GitLab %s, it says why and the card stays", async (_how, answer, says) => {
    site.mine = [stale()];
    site.write = () => answer;
    if (/only reads/.test(_how)) site.scopes = ["read_api"];
    const { ask, get } = await plugin();
    await expect(ask("pr.close", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    expect(card(await get())).toBeDefined();
  });

  it("PRS-07: isn't offered where I may not change it", async () => {
    site.mine = [stale({ userPermissions: { canMerge: true, updateMergeRequest: false } })];
    expect(offered(await (await plugin()).view())).toEqual(["refresh"]);
  });
});

describe("Rerun failed jobs", () => {
  const pipelineId = (id: number) => `gid://gitlab/Ci::Pipeline/${id}`;
  const job = (name: string, allowFailure = false, status = "FAILED") => ({ id: "gid://gitlab/Ci::Build/1", name, status, allowFailure, webPath: null });
  // The failing pipeline of each merge request of mine.
  function failing(...iids: number[]) {
    const pipelines: Record<string, object> = Object.fromEntries(
      iids.map((iid) => [
        iid,
        {
          id: pipelineId(70 + iid),
          status: "FAILED",
          path: "/p",
          retryable: true,
          userPermissions: { updatePipeline: true },
          jobs: nodes(job("unit"), job("lint", true), job("e2e", false, "CANCELED")),
          before: nodes({ name: "unit" }, { name: "unit" }, { name: "lint" }),
        },
      ]),
    );
    site.mine = iids.map((iid) => mr(iid, { headPipeline: { status: "FAILED" }, detailedMergeStatus: "CI_MUST_PASS", ...(iid > 1 ? { targetBranch: `b${iid - 1}` } : {}) }));
    site.found = (query) => {
      const iid = /mergeRequest\(iid: "(\d+)"\)/.exec(query)?.[1];
      return iid ? { mergeRequest: { iid, diffStatsSummary: null, headPipeline: pipelines[iid] } } : null;
    };
    return pipelines;
  }
  async function sheet({ ask, get }: Awaited<ReturnType<typeof plugin>>) {
    const { target } = card(await get())!;
    const details = (await ask("item.details", { subject: { kind: "pr", repo: REPO, number: 1 }, target, checks: true })) as unknown as ItemDetails;
    return { line: rerunState({ data: details, isLoading: false }, SYSTEMS.gitlab), rerun: (of: FailingChecks[] = details.failing) => ask("checks.rerun", { key: key(1), target, failing: of }) };
  }

  it("PRS-09: says which failed, how often they ran, and that jobs allowed to fail restart; retries each merge request's pipeline of mine once", async () => {
    failing(1, 2);
    const { line, rerun } = await sheet(await plugin());
    expect(line).toMatchObject({ state: "ready", note: expect.stringContaining("allowed to fail") });
    expect((line as { failing: FailingChecks[] }).failing.map(({ pr, checks, runs }) => [pr, checks.map(({ name }) => name), runs[0].attempt])).toEqual([
      [1, ["unit"], 3],
      [2, ["unit"], 3],
    ]);
    expect(chips(await rerun())).toContain("rerunning");
    expect(site.sent).toEqual([71, 72].map((id) => ({ what: "pipelineRetry", with: { id: pipelineId(id) } })));
  });

  it("PRS-09: a canceled pipeline's jobs can be rerun", async () => {
    Object.assign(failing(1)[1], { status: "CANCELED" });
    expect((await sheet(await plugin())).line).toMatchObject({ state: "ready", failing: [{ checks: [{ name: "unit" }, { name: "e2e" }] }] });
  });

  it.each([{ retryable: false }, { userPermissions: { updatePipeline: false } }])("PRS-09: can't be pressed where GitLab says %j", async (so) => {
    Object.assign(failing(1)[1], so);
    expect((await sheet(await plugin())).line).toMatchObject({ state: "elsewhere", detail: "1 failed, none in a pipeline you can retry, so none can be rerun here" });
  });

  it("PRS-09, SAFE-01: sends nothing for a pipeline that isn't the latest of mine shown", async () => {
    const pipelines = failing(1);
    const { rerun } = await sheet(await plugin());
    const run = (pr: number, id: number) => [{ pr, checks: [], runs: [{ id, attempt: 1 }] }];
    for (const of of [run(9, 71), run(1, "71/x" as never), []]) await expect(rerun(of)).rejects.toThrow("aren't pipelines of");
    Object.assign(pipelines[1], { id: pipelineId(80) });
    await expect(rerun()).rejects.toThrow("another pipeline by now");
    expect(site.sent).toEqual([]);
  });

  it("PRS-09: where GitLab refuses, it's said in its words, and nothing is shown as rerunning", async () => {
    failing(1);
    const app = await plugin();
    const { rerun } = await sheet(app);
    site.write = () => ({ body: { data: { done: { errors: ["Pipeline is archived"] } } } });
    await expect(rerun()).rejects.toThrow("GitLab says: Pipeline is archived");
    expect(chips(await app.get())).not.toContain("rerunning");
  });
});

describe("Update branch", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;
  const behind = (fields: object = {}) => mr(1, { detailedMergeStatus: "NEED_REBASE", divergedFromTargetBranch: true, shouldBeRebased: true, ...fields });
  const FAILED = "Rebase failed: Rebase locally, resolve all conflicts, then push the branch.";
  // GitLab at each read of it, the last one from then on: before the write, then each time it's followed.
  function answering(...states: object[]) {
    const read = { state: "opened", sha: sha("a"), rebase_in_progress: false, merge_error: null, diverged_commits_count: 3 };
    let at = 0;
    site.rest[rest] = () => ({ ...read, ...states[Math.min(at++, states.length - 1)] });
  }
  // Presses it, with time going on as far as it takes; answers the view or the failure, and how long that took.
  async function update({ ask, get }: Awaited<ReturnType<typeof plugin>>, seen = sha("a")) {
    const target = { ...card(await get())!.target, headRefOid: seen };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const began = Date.now();
    let took = -1;
    const pressed = ask("pr.update-branch", { key: key(1), target }).finally(() => (took = (Date.now() - began) / 1000));
    const done = pressed.then(
      (view) => ({ view, error: null }),
      (error: Error) => ({ view: null, error: error.message }),
    );
    for (let second = 0; second < 90 && took < 0; second++) await vi.advanceTimersByTimeAsync(1000);
    return { ...(await done), took };
  }

  it("UPS-03, FRESH-04: rebases once, on the head I saw, and is done when GitLab says so, with what it says then on the card", async () => {
    site.mine = [behind()];
    answering({}, { rebase_in_progress: true }, {}, { sha: sha("b") });
    const app = await plugin();
    expect(offered(await app.view())).toEqual(["update"]);
    site.write = () => ((site.mine = [mr(1, { diffHeadSha: sha("b"), detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" } })]), { body: { rebase_in_progress: true } });
    const { view } = await update(app);
    expect(site.sent).toEqual([{ what: `PUT ${rest}/rebase`, with: {} }]);
    expect(offered(view!)).not.toContain("update");
    expect(chips(view!)).toContain("CI running");
    expect(view!.pending).toBe(0); // nothing shown but what GitLab says
  });

  it.each<[string, object[]]>([
    ["", [{}, { rebase_in_progress: true }, { merge_error: FAILED }]],
    [", as it did before", [{ merge_error: FAILED }, { rebase_in_progress: true, merge_error: FAILED }, { merge_error: FAILED }]],
  ])("UPS-03: fails with GitLab's own reason%s, which the card keeps saying", async (_again, states) => {
    site.mine = [behind()];
    answering(...states);
    const app = await plugin();
    site.write = () => ((site.mine = [behind({ mergeError: FAILED })]), { body: { rebase_in_progress: true } });
    expect((await update(app)).error).toBe(`GitLab says: ${FAILED}`);
    const view = await app.get();
    expect(card(view)).toMatchObject({ problem: FAILED, actions: ["update"] });
    expect(card(view)!.chips.find(({ hint }) => hint === FAILED)).toMatchObject({ tone: "bad" });
  });

  it("UPS-03: a reason from before isn't this rebase's where it worked", async () => {
    site.mine = [behind()];
    answering({ merge_error: FAILED }, { rebase_in_progress: true, merge_error: FAILED }, { merge_error: FAILED, diverged_commits_count: 0 });
    expect((await update(await plugin())).error).toBeNull();
  });

  it("UPS-03, FRESH-01: one that goes on past half a minute settles as what GitLab says, rebasing, until it's done", async () => {
    site.mine = [behind()];
    answering({}, { rebase_in_progress: true });
    const app = await plugin();
    site.write = () => ((site.mine = [behind({ rebaseInProgress: true })]), { body: { rebase_in_progress: true } });
    const { view, took } = await update(app);
    expect(took).toBeGreaterThanOrEqual(25);
    expect(took).toBeLessThanOrEqual(40);
    expect(chips(view!)).toContain("rebasing");
    expect(chips(view!).join()).not.toContain("checking");
    expect(offered(view!)).toEqual([]);
    // Fetched again as while CI runs.
    site.mine = [mr(1, { diffHeadSha: sha("b") })];
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(chips(await app.get())).not.toContain("rebasing");
    expect(offered(await app.get())).toEqual(["merge"]);
    expect(site.reads.filter((read) => read.startsWith(rest)).length).toBeLessThanOrEqual(17);
  });

  it.each<[string, () => void, RegExp]>([
    ["its head isn't the one I saw", () => answering({ sha: sha("c") }), /commits you haven't seen/],
    ["it's merged by now", () => answering({ state: "merged" }), /GitLab says it's merged/],
    ["it's being rebased", () => answering({ rebase_in_progress: true }), /rebasing it already/],
    ["it can't be read", () => delete site.rest[rest], /couldn't be read/],
  ])("PRS-04: sends nothing where %s", async (_why, so, says) => {
    site.mine = [behind()];
    so();
    expect((await update(await plugin())).error).toMatch(says);
    expect(site.sent).toEqual([]);
  });

  it("UPS-03: where GitLab refuses it's said, and it isn't offered where I may not push", async () => {
    site.mine = [behind(), mr(2, { ...behind({ userPermissions: { canMerge: true, pushToSourceBranch: false } }), iid: "2", id: "gid://gitlab/MergeRequest/2", sourceBranch: "b2" })];
    answering({});
    const app = await plugin();
    expect([offered(await app.view()), offered(await app.get(), 2)]).toEqual([["update"], []]);
    site.write = () => refused(403, "Cannot push to source branch");
    expect((await update(app)).error).toMatch(/You don't have permission.*Cannot push to source branch/);
  });

  it("UPS-03: what went wrong shows until GitLab drops it or the head changes", async () => {
    site.mine = [behind({ mergeError: FAILED })];
    const { view } = await plugin();
    const problem = async () => card(await view())?.problem;
    expect(await problem()).toBe(FAILED);
    site.mine = [behind({ mergeError: FAILED, diffHeadSha: sha("b") })];
    expect([await problem(), await problem()]).toEqual([undefined, undefined]);
    site.mine = [behind({ mergeError: FAILED, diffHeadSha: sha("b"), rebaseInProgress: true })];
    expect(await problem()).toBeUndefined();
    // Tried again, and it failed again.
    site.mine = [behind({ mergeError: FAILED, diffHeadSha: sha("b") })];
    expect(await problem()).toBe(FAILED);
    site.mine = [behind({ diffHeadSha: sha("b") })];
    expect(await problem()).toBeUndefined();
  });
});

describe("Auto-merge", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;
  const running = (fields: object = {}) => mr(1, { detailedMergeStatus: "CI_STILL_RUNNING", headPipeline: { status: "RUNNING" }, availableAutoMergeStrategies: ["merge_when_checks_pass"], ...fields });

  it("PRS-10, ATT-14: turns it on once, on the head I saw, and Undo turns it off", async () => {
    site.mine = [running()];
    site.write = () => ({ body: { state: "opened", merge_when_pipeline_succeeds: true } });
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["automerge"]);
    expect(chips(await ask("pr.auto-merge", { key: key(1), target, on: true }))).toContain("auto-merge on");
    expect(site.sent).toEqual([{ what: `PUT ${rest}/merge`, with: { sha: sha("a"), auto_merge: true, merge_when_pipeline_succeeds: true } }]);
    site.sent = [];
    expect(chips(await ask("pr.auto-merge", { key: key(1), target, on: false }))).not.toContain("auto-merge on");
    expect(site.sent).toEqual([{ what: `POST ${rest}/cancel_merge_when_pipeline_succeeds`, with: {} }]);
  });

  it.each<[string, object]>([
    ["the project doesn't allow it", { availableAutoMergeStrategies: [] }],
    ["I may not merge it", { userPermissions: { canMerge: false } }],
    ["a merge train is on", { mergeTrainsCount: 0, availableAutoMergeStrategies: ["merge_when_checks_pass", "add_to_merge_train_when_checks_pass"] }],
  ])("PRS-10: isn't offered where %s", async (_why, fields) => {
    site.mine = [running(fields)];
    const view = await (await plugin()).view();
    expect(card(view)).toBeDefined();
    expect(offered(view)).not.toContain("automerge");
  });

  it.each<[string, Answer, RegExp]>([
    ["the head moved", refused(409, "SHA does not match HEAD of source branch: abc"), /GitLab says: SHA does not match HEAD/],
    ["it doesn't turn it on", { body: { state: "opened", merge_when_pipeline_succeeds: false } }, /didn't turn it on/],
  ])("PRS-10: where GitLab says %s, that's said and it isn't shown as on", async (_how, answer, says) => {
    site.mine = [running()];
    site.write = () => answer;
    const { ask, get } = await plugin();
    await expect(ask("pr.auto-merge", { key: key(1), target: card(await get())!.target, on: true })).rejects.toThrow(says);
    expect(chips(await get())).not.toContain("auto-merge on");
  });

  it.each(["pr.merge", "pr.auto-merge", "pr.update-branch"])("PRS-04: %s sends nothing without the head I saw", async (name) => {
    site.mine = [running()];
    const { ask, get } = await plugin();
    for (const headRefOid of [undefined, "", "main", `${sha("a")}\n`])
      await expect(ask(name, { key: key(1), target: { ...card(await get())!.target, headRefOid }, on: true })).rejects.toThrow("latest commit");
    expect(site.sent).toEqual([]);
  });
});

describe("Merge", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/merge_requests/1`;

  it.each<[string, object | undefined, RegExp]>([
    ["has conflicts", { state: "opened", detailed_merge_status: "conflict" }, /^GitLab says it has conflicts\.$/],
    ["is a draft, though GitLab is still checking", { state: "opened", draft: true, detailed_merge_status: "checking" }, /^GitLab says it's a draft\.$/],
    ["is a draft", { state: "opened", detailed_merge_status: "draft_status" }, /^GitLab says it's a draft\.$/],
    ["was merged meanwhile", { state: "merged", detailed_merge_status: "not_open" }, /^GitLab says it's already merged\.$/],
    ["was closed meanwhile", { state: "closed", detailed_merge_status: "not_open" }, /^GitLab says it's already closed\.$/],
    ["is said to be mergeable", { state: "opened", detailed_merge_status: "mergeable" }, /405 Method Not Allowed/],
    ["is something new", { state: "opened", detailed_merge_status: "moon_phase" }, /405 Method Not Allowed/],
    ["can't be read", undefined, /405 Method Not Allowed/],
  ])("PRS-04, GH-01: refused with no more than 405, one that %s says so, after no more than one read", async (_what, now, says) => {
    site.mine = [mr(1)];
    site.write = () => refused(405, "405 Method Not Allowed");
    site.rest[rest] = () => now;
    const { ask, get } = await plugin();
    await expect(ask("pr.merge", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    expect(site.reads.filter((path) => path.startsWith(rest)).length).toBeLessThanOrEqual(1);
    expect(offered(await get())).toEqual(["merge"]);
  });

  it.each([false, true])("PRS-04, HIS-01: merges once, on the head I saw, choosing nothing else (behind its target: %s), and it's finished", async (divergedFromTargetBranch) => {
    site.mine = [mr(1, { divergedFromTargetBranch })];
    site.write = () => ({ body: { state: "merged" } });
    const { ask, view } = await plugin();
    const { actions, target } = card(await view())!;
    expect(actions).toEqual(["merge"]);
    const after = await ask("pr.merge", { key: key(1), target });
    expect(site.sent).toEqual([{ what: `PUT ${rest}/merge`, with: { sha: sha("a") } }]);
    expect(card(after)).toBeUndefined();
    expect(after.history.map((item) => item.key)).toContain(key(1));
  });

  it("PRIV-01: one GitLab says another account merged is merged, and that account's lists take the place of these", async () => {
    site.mine = [mr(1), mr(2)];
    site.write = () => (Object.assign(site, { me: "other", mine: [mr(3, { author: who("other") })] }), { body: { state: "merged", merge_user: { username: "other" } } });
    const { ask, get } = await plugin();
    const after = await ask("pr.merge", { key: key(1), target: card(await get())!.target });
    expect(site.sent).toHaveLength(1);
    expect([1, 2, 3].map((iid) => !!card(after, iid))).toEqual([false, false, true]);
  });

  it("PRIV-01: one another account merged says so on its card, where that account's lists can't be read", async () => {
    site.mine = [mr(1)];
    const { ask, get } = await plugin();
    const { target } = card(await get())!;
    site.write = () => (Object.assign(site, { me: "" }), { body: { state: "merged", merge_user: { username: "other" } } });
    const after = await ask("pr.merge", { key: key(1), target });
    expect(site.sent).toHaveLength(1);
    expect(card(after)!.chips.map(({ text }) => text)).toContain("done as another account");
  });

  it.each<[object, string]>([
    [{ squashOnMerge: true }, "the project's method, commits squashed"],
    [{ squashOnMerge: false }, "the project's method, no squash"],
    [{ squashOnMerge: true, project: { fullPath: PATH, repository: null, squashReadOnly: true } }, "the project's method, commits squashed as the project requires"],
    [{ squashOnMerge: undefined, project: { fullPath: PATH, repository: null } }, "the project's method"],
  ])("PRS-04: where GitLab says %j, the question says it", async (fields, says) => {
    site.mine = [mr(1, fields)];
    const view = await (await plugin()).view();
    expect(mergeQuestion(card(view)!, view.hosts)).toBe(`Merge MR 1 into main (${says})?`);
  });

  it.each<[string, Answer, RegExp]>([
    ["405", refused(405, "405 Method Not Allowed"), /GitLab says: 405 Method Not Allowed/],
    ["406", refused(406, "Branch cannot be merged"), /GitLab says: Branch cannot be merged/],
    ["409", refused(409, "SHA does not match HEAD of source branch: abc"), /GitLab says: SHA does not match HEAD of source branch: abc/],
    ["422", refused(422, { base: ["Squash is required", "Pipeline must pass"] }), /GitLab says: Squash is required, Pipeline must pass/],
    ["401", refused(401, "401 Unauthorized"), /You don't have permission.*401 Unauthorized/],
    ["that it's open still, and why", { body: { state: "opened", merge_error: "Something went wrong" } }, /GitLab says: Something went wrong/],
    ["that it's locked", { body: { state: "locked" } }, /GitLab left it locked/],
    ["nothing", { body: "" }, /GitLab left it as it was/],
  ])("PRS-04: where GitLab answers %s, its words are said and nothing is claimed", async (_how, answer, says) => {
    site.mine = [mr(1)];
    site.write = () => answer;
    const { ask, get } = await plugin();
    await expect(ask("pr.merge", { key: key(1), target: card(await get())!.target })).rejects.toThrow(says);
    const view = await get();
    expect(offered(view)).toEqual(["merge"]);
    expect(view.history.map((item) => item.key)).not.toContain(key(1));
  });
});

describe("Issues", () => {
  const rest = `projects/${encodeURIComponent(PATH)}/issues/5`;
  const card = { key: `${REPO}#5`, kind: "issue" as const, repo: REPO, number: 5, title: "Issue 5", url: url(5) };
  const asked = { key: card.key, target: card };
  const node = { id: "gid://gitlab/Issue/5", iid: "5", title: "Issue 5", webUrl: url(5), createdAt: ago(50), reference: `${PATH}#5`, labels: nodes() };
  const shown = ({ assigned, unclaimed }: AttentionView) => [assigned, unclaimed].map((of) => of.map(({ key: at }) => at));
  // Unclaimed, or with these assigned, who the lists say and who it has when I tap.
  const open = (...assignees: string[]) => {
    if (assignees.includes("me")) site.assigned = [node];
    site.found = (query) =>
      query.includes("issues(state")
        ? { archived: false, issues: assignees.includes("me") ? nodes() : nodes(node) }
        : query.includes("issue(iid")
          ? { issue: { assignees: nodes(...assignees.map(who)) } }
          : null;
  };
  const assigned = (...to: string[]): Answer => ({ body: { data: { done: { errors: [], issue: { assignees: nodes(...to.map(who)) } } } } });

  it("NXT-05, NXT-07, FRESH-02: Claim adds me once and shows it, and Unclaim takes only me off", async () => {
    open();
    site.write = () => assigned("me");
    const { ask, view } = await plugin();
    expect(shown(await view())).toEqual([[], [card.key]]);
    expect(issueOffers((await view()).unclaimed[0], true, await view())).toMatchObject({ claims: true, start: "Claim & start", closes: true });
    expect(shown(await ask("issue.claim", asked))).toEqual([[card.key], []]);
    expect(site.sent).toEqual([{ what: "issueSetAssignees", with: { path: PATH, iid: "5", names: ["me"] } }]);
    open("me", "bob");
    expect(issueOffers((await view()).assigned[0], false, await view())).toMatchObject({ unclaims: true, closes: true });
    site.write = () => assigned("bob");
    expect(shown(await ask("issue.unclaim", asked))[0]).toEqual([]);
    expect(site.sent.slice(1)).toEqual([{ what: "issueSetAssignees", with: { path: PATH, iid: "5", names: ["me"] } }]);
  });

  it("NXT-05, NXT-07: whoever else has it keeps it, claimed and given back", async () => {
    let has = ["bob", "carol"];
    site.found = () => ({ issue: { assignees: nodes(...has.map(who)) } });
    site.write = ({ with: { names } }, mutation) => {
      const mode = /operationMode: (\w+)/.exec(mutation)?.[1];
      const others = has.filter((name) => !(names as string[]).includes(name));
      has = mode === "REMOVE" ? others : [...(mode === "APPEND" ? others : []), ...(names as string[])];
      return assigned(...has);
    };
    const { ask } = await plugin();
    await ask("issue.claim", asked);
    expect(has).toEqual(["bob", "carol", "me"]);
    await ask("issue.unclaim", asked);
    expect(has).toEqual(["bob", "carol"]);
  });

  it.each<[string, string[], string, Answer, RegExp]>([
    ["one assignee is all it may have", ["bob"], "issue.claim", assigned("bob"), /GitLab didn't assign you: bob has it/],
    ["it refuses", [], "issue.claim", { body: { data: { done: { errors: ["Issue is locked"], issue: null } } } }, /GitLab says: Issue is locked/],
    ["it keeps me", ["me"], "issue.unclaim", assigned("me"), /GitLab kept you assigned/],
    [
      "it doesn't let me",
      [],
      "issue.claim",
      { body: { data: { done: null }, errors: [{ message: "The resource that you are attempting to access does not exist or you don't have permission to perform this action" }] }, code: 1 },
      /You don't have permission for that/,
    ],
  ])("NXT-07, SAFE-01: where %s, that's said and nothing is shown as done", async (_how, has, name, answer, says) => {
    open(...has);
    const { ask, get } = await plugin();
    const before = shown(await get());
    site.write = () => answer;
    await expect(ask(name, asked)).rejects.toThrow(says);
    expect(shown(await get())).toEqual(before);
  });

  it("NXT-07, SAFE-01: one claimed already, or that isn't there, is sent nothing", async () => {
    open("me", "bob");
    const { ask } = await plugin();
    await ask("issue.claim", asked);
    site.found = () => null;
    await expect(ask("issue.claim", asked)).rejects.toThrow(/#5 wasn't found on git\.example\.com/);
    expect(site.sent).toEqual([]);
  });

  it.each(["issue.claim", "issue.unclaim"])("PRIV-01, SAFE-01: signed in as someone else since, %s sends nothing, and their lists take the place of mine", async (name) => {
    site.mine = [mr(1)];
    open(...(name === "issue.claim" ? [] : ["me"]));
    const { ask, get } = await plugin();
    Object.assign(site, { me: "other", mine: [mr(2)] });
    await expect(ask(name, asked)).rejects.toThrow(/another account/i);
    expect(site.sent).toEqual([]);
    expect(doing(await get())).toEqual([key(2)]);
  });

  it("NXT-11, SAFE-01: closing one that isn't there says so, rather than that I may not", async () => {
    open("me");
    site.write = () => refused(404, "404 Not found");
    const { ask, get } = await plugin();
    const before = shown(await get());
    const failed = await ask("issue.close", { ...asked, reason: "completed" }).catch((error: Error) => error.message);
    expect(failed).toMatch(/wasn't found on git\.example\.com/);
    expect(failed).not.toMatch(/permission/);
    expect(shown(await get())).toEqual(before);
  });

  it("NXT-11, ATT-14, HIS-01: closes without a reason, with a comment only when I wrote one, goes to History, and Undo reopens it", async () => {
    open("me");
    site.write = ({ with: { state_event: event } }) => ({ body: { state: event === "reopen" ? "opened" : "closed" } });
    const { ask } = await plugin();
    const after = await ask("issue.close", asked);
    expect(site.sent).toEqual([{ what: `PUT ${rest}`, with: { state_event: "close" } }]);
    expect(shown(after)).toEqual([[], []]);
    const [done] = after.history.filter((item) => item.key === card.key);
    expect([finishText(done, new Date()), closeReasons(REPO, after.hosts)]).toEqual(["closed 0m ago", []]);
    expect(shown(await ask("issue.reopen", asked))[0]).toEqual([card.key]);
    expect(site.sent.at(-1)).toEqual({ what: `PUT ${rest}`, with: { state_event: "reopen" } });
    site.sent = [];
    await ask("issue.close", { ...asked, comment: " Done elsewhere " });
    expect(site.sent).toEqual([
      { what: `POST ${rest}/notes`, with: { body: "Done elsewhere" } },
      { what: `PUT ${rest}`, with: { state_event: "close" } },
    ]);
  });

  it("ATT-24, ATT-14: Wrap up asks about one whose merge requests all merged, and Close closes it without a reason, with Undo", async () => {
    site.merged = [{ ...mr(8), mergedAt: ago(1), mergeUser: who("me"), labels: nodes(), description: "Closes #5" }];
    site.found = (query) =>
      query.includes("workItems")
        ? {
            fullPath: PATH,
            workItems: nodes({ iid: "5", title: "Issue 5", webUrl: url(5), state: "OPEN", widgets: [{ closingMergeRequests: nodes({ mergeRequest: { ...mr(8), state: "merged" } }) }] }),
          }
        : { issues: nodes() };
    site.write = ({ with: { state_event: event } }) => ({ body: { state: event === "reopen" ? "opened" : "closed" } });
    const { ask, get } = await plugin();
    await vi.waitFor(async () => expect((await get()).feeds.history.fetchedAt).not.toBeNull());
    const asks = (view: AttentionView) => wrapItems(view, []).map(({ wrap }) => `${wrap.itemKey} ${wrap.finish}`);
    expect(asks(await get())).toEqual([expect.stringMatching(/#5 !8 merged 1h ago$/)]);
    const after = await ask("issue.close", asked);
    expect(asks(after)).toEqual([]);
    expect(site.sent).toEqual([{ what: `PUT ${rest}`, with: { state_event: "close" } }]);
    expect(after.history.find((item) => item.key === card.key)).toMatchObject({ section: "done", children: [{ key: key(8) }] });
    expect(asks(await ask("issue.reopen", asked))).toHaveLength(1);
  });

  it("NXT-11: where GitLab leaves it open, that's said and it stays", async () => {
    open("me");
    const { ask, get } = await plugin();
    site.write = () => ({ body: { state: "opened" } });
    await expect(ask("issue.close", asked)).rejects.toThrow(/GitLab left it opened/);
    expect(shown(await get())[0]).toEqual([card.key]);
  });

  it.each(
    ["issue.claim", "issue.unclaim", "issue.close", "issue.reopen"].flatMap(
      (name) =>
        [
          [name, { kind: "pr" }],
          [name, { key: `${REPO}!5` }],
          [name, { repo: `${HOST}/app?x=1/y` }],
          [name, { number: "5/../6" as never }],
        ] as const,
    ),
  )("SAFE-01: %s sends nothing for %j", async (name, at) => {
    open();
    const { ask } = await plugin();
    await expect(ask(name, { key: card.key, target: { ...card, ...at } })).rejects.toThrow("not an issue");
    expect(site.sent).toEqual([]);
  });
});
