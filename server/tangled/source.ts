import { nextUpMode } from "../../shared/config";
import { revisions } from "./revisions";
import { historySince } from "../time-zone";
import { completions } from "./history";
import { discussion, mentioned, type Detail, type Body } from "./discussion";
import { mutations } from "./actions";
import { host, validPath, reference, type Ticket } from "./ticket";
import { repoPlace } from "../../shared/identity";
import { backOff, type CliAnswer, failedStatus, runCli } from "../cli";
import type { Change, Issue, Person, HistoryData, Conversation } from "../model";
import { clip } from "../prompt-text";
import { type Adapter, otherAccount, type Partly, type Source, type Subject, Waiting } from "../source";

const cli = { name: "tangled", title: "Tangled CLI", site: "Tangled", signIn: "tangled auth login", install: "https://cli.tangled.org/install.html" };
class Missing extends Error {}
class SignedOut extends Error {}
interface Account {
  current: boolean;
  valid: boolean;
  did: string;
  handle: string;
}
interface Repo {
  owner?: string;
  did: string;
  name: string;
  ownerHandle: string;
  defaultBranch?: string;
}
// Tangled CLI 0.1.0 uses the same ticket collection and number sequence for issues and pulls [SRC-04].
export type Ask = <T>(args: string[], user: string, input?: string) => Promise<T>;
export function tangledSite(
  run: (args: string[], input?: string) => Promise<CliAnswer> = (args, input) => runCli("tangled", args, { site: "Tangled", missing: Missing, input, timeoutMs: 30000 }),
): Adapter {
  const limits = backOff("Tangled", Date.now);
  let account: string | null = null;
  async function ask<T>(args: string[], user?: string, input?: string): Promise<T> {
    limits.check();
    const retry = args[2] === "pipeline" && args[3] === "retry";
    const api = args[0] === "util" || retry;
    const { code, stdout, stderr } = await run(["--no-pager", "--color", "never", ...(user ? ["--user", user] : []), ...args, ...(api ? [] : ["-T", "json"])], input);
    if (code) {
      if (/429|too many requests/i.test(stderr)) throw limits.limited();
      if (/not logged in/i.test(stderr)) throw new SignedOut("Sign in with tangled auth login.");
      if (args[0] === "-R" && !["view", "list"].includes(args[3])) throw new Error(`Tangled didn't confirm ${args[2]} ${args[3]}. Check the item before trying again.`);
      throw new Error(`Tangled couldn't read ${args[0] === "auth" ? "your account" : args[0] === "-R" ? args[1] : "the repository's tickets"}.`);
    }

    // A retry only prints the new pipeline ID and accepts no template.
    if (retry && /^[a-z0-9]+$/i.test(stdout.trim())) return stdout.trim() as T;
    try {
      return JSON.parse(stdout) as T;
    } catch {
      throw new Error("Tangled returned invalid JSON.");
    }
  }
  async function signedIn() {
    const me = (await ask<Account[]>(["auth", "status"])).find((a) => a.current);
    if (!me?.valid || !me.did) throw new SignedOut("Check the active account with tangled auth status.");
    return me;
  }
  async function reader() {
    const me = await signedIn();
    if (account && me.did !== account) throw otherAccount(host);
    return me.did;
  }
  function repository(path: string, user: string) {
    if (!validPath(path)) throw new Error("Use a Tangled repository like tangled.org/core.");
    return ask<Repo>(["-R", path, "repo", "view"], user);
  }

  const rounds = revisions(ask);
  const collect = completions(ask);
  function locations(user: string) {
    const repos = new Map<string, Repo>();
    return async (uri: string, selected?: Repo) => {
      const did = /^at:\/\/(did:[\w:.-]+)\/org\.tangled\.track\.ticket\/\d+$/.exec(uri)?.[1];
      if (!did || (selected && did !== selected.did)) throw new Error("Tangled returned a ticket from an unexpected repository.");
      const repo = selected ?? repos.get(did) ?? (await ask<Repo>(["-R", did, "repo", "view"], user));
      const path = `${repo.ownerHandle}/${repo.name}`;
      if (repo.did !== did || !validPath(path)) throw new Error("Tangled couldn't identify a ticket's repository.");
      repos.set(did, repo);
      return { repo, path };
    };
  }
  // The CLI's list commands stop at a limit and only cover one repository. Search also returns
  // assignments across repositories. Filter again by DID before showing a ticket.
  async function tickets(kind: Subject["kind"], user: string, partly: Partly, repo?: Repo, mode: "mine" | "assigned" | "done" = "mine") {
    const pulls = kind === "pr";
    const authored = pulls && mode !== "assigned";
    const state = mode === "done" ? (pulls ? "completed" : "closed") : "open";
    const result = new Map<string, Ticket>();
    let cursor: string | undefined;
    let total = 0;
    for (let page = 0; page < (mode === "done" ? 1 : 10); page++) {
      const fields = [
        "nsid=org.tangled.track.ticket",
        pulls ? "kind=pull" : "kind=issue",
        `q=is:${state} ${authored ? "author" : "assignee"}:${user}`,
        mode === "done" ? "limit=50" : "limit=100",
        "sort=created-desc",
        ...(repo ? [`repo=${repo.did}`] : []),
        ...(cursor ? [`cursor=${cursor}`] : []),
      ];
      const found: { hits: Ticket[]; cursor?: string; total: number } = await ask(["util", "api", "org.tangled.search.query", ...fields.flatMap((field) => ["-f", field])], user);
      total = found.total;
      for (const ticket of found.hits) {
        if (ticket.state === state && (authored ? ticket.author === user : ticket.value.assignees?.includes(user))) result.set(ticket.uri, ticket);
      }
      cursor = found.cursor;
      if (!cursor) break;
    }
    if (cursor && mode === "done") partly("History checked only the 50 most recently opened completed items per Tangled search. Older work finished recently may be missing.");
    else if (cursor) partly(`Only the first 1,000 open ${pulls ? "pull requests" : "issues"} in a Tangled search were checked.`);
    else if (total > result.size) partly(`Tangled returned fewer ${pulls ? "pull requests" : "issues"} than it found. Some may be missing.`);
    return result.values();
  }

  async function details({ repo, kind, number }: Subject) {
    const user = await reader();
    const path = repoPlace(repo).path;
    if (!validPath(path) || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid Tangled ticket.");
    const command = kind === "issue" ? "issue" : "pull";
    const result = await ask<Detail>(["-R", path, command, "view", String(number), "--comments", ...(kind === "pr" ? ["--no-patch"] : [])], user);
    const description = clip(result.value.body?.text ?? "", 65536);
    const comments = (result.comments ?? []).map((c) => ({ by: c.editor ?? null, body: clip(c.body?.text ?? "", 4000) }));
    return { description, comments, command: `tangled -R ${path} ${command} view ${number} --comments` };
  }

  const source: Source = {
    ...mutations(ask, async () => {
      if (!account) throw otherAccount(host);
      return reader();
    }),
    host,
    provider: "tangled",
    cli,
    covers: true,
    settleMs: 3000,
    cardsOf(login) {
      account = login;
    },
    async cliStatus() {
      try {
        const me = await signedIn();
        return { found: true, login: me.did, name: me.handle, error: null };
      } catch (error) {
        return failedStatus(error, Missing, account);
      }
    },
    async checkCoverage(kind, input) {
      const path = input
        .trim()
        .replace(/^https?:\/\/tangled\.org\//i, "")
        .replace(/\/+$/, "");
      if (kind !== "repo" || !validPath(path)) return { name: null, error: "Use a repository like tangled.org/core" };
      const user = (await signedIn()).did;
      try {
        const repo = await repository(path, user);
        return { name: `${repo.ownerHandle}/${repo.name}`, error: null };
      } catch (error) {
        if (error instanceof Waiting || error instanceof SignedOut || error instanceof Missing) throw error;
        return { name: null, error: `Couldn't read ${path} on Tangled` };
      }
    },
    async live({ config, partly, now, projectRepos }) {
      const me = await signedIn();
      const viewer: Person = { host, login: me.did, name: me.handle, kind: "person" };
      const mine: Change[] = [];
      const assigned: Issue[] = [];
      const unclaimed: Issue[] = [];
      const place = locations(me.did);
      const reviews: Change[] = [];
      const talks = new Map<string, Conversation>();
      const since = new Date(now.getTime() - config.mentionDays * 86400000).toISOString();
      const access = new Map<string, boolean>();
      async function mayWrite(repo: Repo, path: string) {
        if (!access.has(path)) {
          const allowed =
            repo.owner === me.did ||
            (await optional(
              async () => (await ask<{ subject: string }[]>(["-R", path, "repo", "collaborator", "list", "-L", "1000"], me.did)).some((c) => c.subject === me.did),
              `Couldn't check collaborator access to ${path}.`,
            ));
          access.set(path, !!allowed);
        }
        return access.get(path);
      }
      let reads = 0;
      const optional = async <T>(run: () => Promise<T>, reason: string) => {
        try {
          return await run();
        } catch (error) {
          if (error instanceof Waiting || error instanceof SignedOut) throw error;
          partly(reason);
          return undefined;
        }
      };
      async function talk(path: string, ticket: Ticket, kind: Subject["kind"]) {
        if (talks.has(ticket.uri)) return talks.get(ticket.uri);
        const ref = reference(path, ticket, kind);
        if (ticket.commentCount !== 0 && reads++ >= 40) {
          if (reads === 41) partly("Only the first 40 Tangled discussions were read.");
          return;
        }
        const detail =
          ticket.commentCount === 0
            ? { comments: [] }
            : await optional(
                () => ask<Detail>(["-R", path, kind === "pr" ? "pull" : "issue", "view", String(ref.number), "--comments", ...(kind === "pr" ? ["--no-patch"] : [])], me.did),
                `Couldn't read comments on ${ref.key}.`,
              );
        if (!detail) return;
        if ("uri" in detail && detail.uri !== ticket.uri) {
          partly("A Tangled ticket changed while its comments were loading.");
          return;
        }
        const conversation = discussion(ref, kind, ticket, detail.comments, me.did);
        talks.set(ticket.uri, conversation);
        return conversation;
      }
      const mode = nextUpMode(config);
      const selectedRepos = new Map<string, Repo>();
      const issue = (ticket: Ticket, path: string, repo: Repo): Issue => ({
        ...reference(path, ticket, "issue"),
        id: ticket.uri,
        createdAt: ticket.value.createdAt,
        defaultBranch: repo.defaultBranch,
        labels: ticket.value.tangledLabels?.map((l) => l.key) ?? [],
        fields: [],
        sources: mode === "listed" ? ["repo:" + path] : [],
        openChanges: [],
      });
      for (const chosen of config.repos.length ? config.repos : [undefined]) {
        const selected = chosen !== undefined ? await repository(chosen, me.did) : undefined;
        if (chosen && selected) selectedRepos.set(chosen, selected);
        for (const mode of ["mine", "assigned"] as const) {
          for (const ticket of await tickets("pr", me.did, partly, selected, mode)) {
            if (mode === "assigned" && ticket.author === me.did) continue;
            const { repo, path } = await place(ticket.uri, selected);
            const ref = reference(path, ticket, "pr");
            const conversation = await talk(path, ticket, "pr");
            const index = mine.length + reviews.length;
            if (index === 30) partly("Only the first 30 Tangled pull requests were checked for revisions and CI.");
            const patch = index < 30 ? await optional(() => rounds.latest(ticket.uri, me.did), `Couldn't read the round on ${ref.key}.`) : undefined;
            const base = ticket.value.targetBranch ?? "";
            const head = patch?.value.head.oid ?? "";
            const source = patch?.value.source;
            const fork = source?.repo !== repo.did;
            const branch = source ? (fork ? `${source.repo}:${source.branch}` : source.branch) : "";
            const pushedAt = patch ? new Date(patch.value.createdAt).toISOString() : undefined;
            const comments = conversation?.comments ?? [];
            const last = comments.findLast((c) => c.author?.login === me.did);
            const facts = patch && base ? await optional(() => rounds.inspect(path, ticket.uri, base, me.did, patch), `Couldn't check the pipeline or conflicts on ${ref.key}.`) : undefined;
            const canMerge = mode === "mine" && facts?.checks === "passing" && !facts.conflicts && (await mayWrite(repo, path));
            const change: Change = {
              assignedForReview: mode === "assigned",
              ...ref,
              id: ticket.uri,
              author: conversation?.opening.author ?? { host, login: ticket.author },
              createdAt: ticket.value.createdAt,
              updatedAt: [ticket.value.createdAt, pushedAt ?? "", comments.at(-1)?.createdAt ?? ""].sort().at(-1)!,
              pushedAt,
              head: branch,
              fromFork: fork,
              headCommit: head,
              round: patch?.cid,
              base,
              defaultBranch: repo.defaultBranch,
              inProgressOnly: !canMerge && !facts?.blocked && !facts?.conflicts && facts?.checks !== "failing" && facts?.checks !== "pending",
              draft: false,
              assignees: (ticket.value.assignees ?? []).map((login) => ({ host, login })),
              mergeMethods: canMerge ? ["merge"] : [],
              checks: facts?.checks,
              ...(facts?.blocked ? { manualJob: { url: ref.url.split("/pulls/")[0] + "/pipelines/" + facts.blocked } } : {}),
              conflicts: facts?.conflicts,
              checking: false,
              autoMerge: false,
              autoMergeAllowed: false,
              ...(canMerge ? { mergesBehind: true, mergeBlocked: false, decision: "undecided", behindBy: 0 } : { cannot: ["merge"] }),
              requested: [],
              reviews: [],
              threads: [],
              comments,
              linkedIssues: [],
              closing: [],
              ...(mode === "assigned" && last && pushedAt && last.createdAt < pushedAt ? { askedAgain: { since: pushedAt } } : {}),
            };
            (mode === "mine" ? mine : reviews).push(change);
          }
        }
        for (const ticket of await tickets("issue", me.did, partly, selected)) {
          const { repo, path } = await place(ticket.uri, selected);
          await talk(path, ticket, "issue");
          assigned.push(issue(ticket, path, repo));
        }
        const extra = await optional(() => mentioned(ask, me.did, me.handle, since, partly, selected?.did), "Couldn't check for other mentions on Tangled.");
        for (const uri of extra ?? []) {
          if (talks.has(uri)) continue;
          if (reads >= 40) {
            partly("Some Tangled mentions could not be checked within the 40-discussion limit.");
            break;
          }
          await optional(async () => {
            const { path } = await place(uri, selected);
            const view = await ask<{ state: string; targetBranch?: string; author: { did: string }; title: { text: string }; createdAt: string; body?: Body }>(
              ["util", "api", "org.tangled.track.getTicketView", "-f", `uri=${uri}`],
              me.did,
            );
            if (view.state === "open") await talk(path, { uri, cid: "", author: view.author.did, state: view.state, value: view }, view.targetBranch ? "pr" : "issue");
          }, "Couldn't check a Tangled mention.");
        }
      }
      const projects = mode === "coverage" && !config.repos.length;
      const places = mode === "off" ? [] : mode === "listed" ? config.nextUp.repos : projects ? projectRepos.map((repo) => repoPlace(repo).path) : config.repos;
      for (const chosen of places) {
        const selected = selectedRepos.get(chosen) ?? (await optional(() => repository(chosen, me.did), "Couldn't read " + chosen + " for Next up."));
        // Only a collaborator can assign an issue, including to themselves.
        if (selected && (await mayWrite(selected, chosen))) {
          const found = await optional(
            () => ask<{ items: Ticket[]; cursor?: string }>(["util", "api", "org.tangled.repo.listIssues", "-f", "subject=" + selected.did, "-f", "state=open", "-f", "limit=100"], me.did),
            "Couldn't read unclaimed issues in " + chosen + ".",
          );
          if (found?.cursor) partly("Only the newest 100 open issues in " + chosen + " were checked for unclaimed work.", true);
          for (const ticket of found?.items ?? []) if (ticket.state === "open" && !ticket.value.assignees?.length) unclaimed.push(issue(ticket, chosen, selected));
        }
      }
      const involved = [...talks.values()];
      if (involved.some((t) => t.comments.length || t.opening.mention)) {
        await optional(async () => {
          const { items, cursor } = await ask<{ items: { value: { subject: { uri: string }; reaction: string } }[]; cursor?: string }>(
            ["util", "api", "org.tangled.feed.listReactionsBy", "-f", `subject=${me.did}`, "-f", "limit=1000"],
            me.did,
          );
          const reacted = new Set(items.map((i) => i.value.subject.uri));
          for (const talk of involved) for (const message of [talk.opening, ...talk.comments]) message.reacted = !!message.id && reacted.has(message.id);
          if (cursor) partly("Only your latest 1,000 Tangled reactions were checked.", true);
        }, "Couldn't check your Tangled reactions.");
      }
      return {
        data: { viewer, mine, assigned, reviews, mentions: involved, involved, unclaimed, ended: [], endedIssues: [], issues: {}, boardStatuses: {} },
        unclaimedFrom: !places.length ? "none" : projects ? "projects" : "config",
      };
    },
    async history(config, now, zone, partly) {
      const me = await signedIn();
      const viewer = { host, login: me.did, name: me.handle };
      const data: HistoryData = { viewer, merged: [], closed: [], reviewed: [], referenced: {} };
      const since = historySince(now, config.historyWeeks, zone);
      const place = locations(me.did);
      for (const path of config.repos.length ? config.repos : [undefined]) {
        const selected = path !== undefined ? await repository(path, me.did) : undefined;
        for (const kind of ["pr", "issue"] as const) {
          const done = await tickets(kind, me.did, partly, selected, "done");
          await collect(viewer, done, kind, async (t) => (await place(t.uri, selected)).path, since, data, partly);
        }
      }
      return data;
    },
    async revision(target) {
      const path = repoPlace(target.repo).path;
      if (target.kind !== "pr" || !validPath(path) || !Number.isSafeInteger(target.number) || target.number < 1) throw new Error("Invalid Tangled pull request.");
      const user = await reader();
      const repo = await repository(path, user);
      const uri = `at://${repo.did}/org.tangled.track.ticket/${target.number}`;
      return (await rounds.seen(target, uri, user)).value.head.oid;
    },
    async itemDetails(subject, target, checks) {
      const { description, comments } = await details(subject);
      const failing = [];
      if (checks && target?.kind === "pr" && target.id && target.headRefOid) {
        const user = await reader();
        const path = repoPlace(target.repo).path;
        if (!validPath(path)) throw new Error("Invalid repository.");
        const { failures, run } = await rounds.builds(path, target.id, target.headRefOid, user);
        if (failures.length) failing.push({ pr: target.number, pipelineId: run?.id, checks: failures.map((w) => ({ name: w.name, rerunnable: true })), runs: [] });
      }
      return { linked: [], failing, description: [description, ...comments.map((c) => `**${c.by ?? "Comment"}**\n\n${c.body}`)].join("\n\n---\n\n") };
    },
    async defaultBranch(repo) {
      return (await repository(repoPlace(repo).path, await reader())).defaultBranch ?? null;
    },
    async sessionContext(kind, target) {
      const { command, description, comments } = await details(target);
      const first = [`Read it on Tangled with \`${command}\`.`];
      if (target.kind === "pr" && target.headRefOid) {
        first.push(`This round was submitted at ${target.headRefOid}. Check the diff against ${target.baseRefName}. Pushing a branch does not resubmit a Tangled round.`);
        if (kind === "fix" || kind === "fixPr") {
          const path = repoPlace(target.repo).path;
          const user = await reader();
          const { failures, run: build } = await rounds.builds(path, target.id ?? "", target.headRefOid, user);
          if (build && failures.length) first.push(`Failed workflows: ${failures.map((w) => w.name).join(", ")}. Read the logs with \`tangled -R ${path} pipeline logs --pipeline ${build.id}\`.`);
        }
      }
      return {
        provider: "tangled",
        url: target.url,
        first,
        talk: { description, comments: comments.slice(-5), more: comments.length > 5, total: comments.length },
      };
    },
  };
  return {
    provider: "tangled",
    source: () => source,
    async hosts(listed) {
      try {
        await signedIn();
        return [host];
      } catch (error) {
        if (error instanceof Missing) return null;
        if (listed.includes(host)) return [host];
        if (error instanceof SignedOut) return [];
        throw error;
      }
    },
  };
}
