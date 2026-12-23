import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type Attention, type CloseAsk, type HistoryFilter, type Item, type RememberedGroups, type SectionId, SECTIONS } from "../shared/attention";
import { AttentionConfig, COVERAGE_KEYS, FIELD_ROLES, type FieldRole, type NextUpMode } from "../shared/config";
import type { KeptRow } from "../shared/archive";
import { GITHUB_HOST, type ProviderId, PROVIDERS } from "../shared/identity";
import type { OthersChange } from "../shared/changes";
import { type ChangeLedger, EMPTY_LEDGER } from "./changes";
import type { Pending } from "./view";
import { sameName } from "../shared/names";
import type { ProfileRole } from "../shared/providers";

// Local files in ~/.config/paseo-attention-span/ [PRIV-01], or a folder chosen by environment variable.
const CHOSEN_DIR = process.env.PASEO_ATTENTION_SPAN_DIR ?? process.env.PASEO_GITHUB_ATTENTION_DIR;
export const DIR = CHOSEN_DIR ?? join(homedir(), ".config", "paseo-attention-span");
// Where they lived while the plugin was called "GitHub attention"; a chosen folder has none.
export const OLD_DIR = CHOSEN_DIR ? undefined : join(homedir(), ".config", "paseo-github-attention");

const knownSections = (items: unknown): boolean => Array.isArray(items) && items.every((item) => Object.hasOwn(SECTIONS, (item as Item)?.section));

// The shape of state.json, raised whenever what's saved changes. A file of another version keeps only what I chose; the rest
// is fetched again. One of 1, from before this was raised, says so as `cacheVersion` and has GitHub's part at the top.
export const STATE_VERSION = 2;

// A dismissed change, or issue with a reason of its own: its card then, the card's section, others' activity, and my latest
// words or push, and the change's own section where that's another [ATT-08]. `account` is whose it is, once another has
// been signed in since; `left`, since when no answer has listed it.
const [text, section] = [z.string(), z.custom<SectionId>()];
const dismissal = z.object({ at: text, section, mine: text.optional(), card: text.optional(), own: section.optional(), account: text.optional(), left: text.optional() });
export type Dismissal = z.infer<typeof dismissal>;
export type Dismissed = Record<string, Dismissal>;

// What a cached feed's refresh went without, and whether nothing's in doubt by it.
const partly = z
  .array(z.object({ text: z.string(), settled: z.boolean().optional() }))
  .optional()
  .catch(undefined);

// What's kept for one source: what I did to its items, and its cached feeds. What it's keyed by is the source's own. One that
// no longer parses loses only itself, and only what's broken in it.
export const SourceState = z.object({
  // The login its cached feeds, pending changes and notes are from.
  account: z.string().optional().catch(undefined),
  // What it was listed with, as its name doesn't say, and whether its adapter lists another since.
  provider: z.enum(PROVIDERS).optional().catch(undefined),
  unlisted: z.boolean().optional().catch(undefined),
  dismissed: z
    .record(z.string(), dismissal)
    .default(() => ({}))
    .catch(() => ({})),
  // Item key -> what I just changed there, until a fetch shows it [FRESH-02].
  pending: z
    .record(
      z.string(),
      z.custom<Pending>((value) => typeof (value as Pending)?.at === "string" && !!(value as Pending)?.effect),
    )
    .default(() => ({}))
    .catch(() => ({})),
  // What others did to my work, kept until Got it or an archive and for History [HIS-06, HIS-07, ATT-22].
  changes: z
    .object({
      events: z.array(z.custom<OthersChange>((value) => typeof (value as OthersChange)?.id === "string" && typeof (value as OthersChange)?.at === "string")),
      gotIt: z.array(z.string()),
      assigned: z.record(z.string(), z.string()).nullable(),
      handed: z.record(z.string(), z.string()),
      // PRs seen closed, to notice a reopen by someone else [HIS-07].
      tracked: z
        .record(
          z.string(),
          z.custom<ChangeLedger["tracked"][string]>((value) => typeof (value as { key?: string })?.key === "string"),
        )
        .default(() => ({})),
    })
    .default(() => EMPTY_LEDGER)
    .catch(() => EMPTY_LEDGER),
  // Key -> an open change's head when last seen, when it was first seen to differ from the one before, and when it was last
  // seen, where the source doesn't know when it's pushed, with what went wrong there, and from an earlier head. None on GitHub.
  heads: z
    .record(z.string(), z.object({ head: z.string(), pushedAt: z.string().optional(), at: z.string().optional(), error: z.string().optional(), old: z.string().optional() }))
    .optional()
    .catch(undefined),
  // Key -> the keys of the stack or issue group it was last seen in, and when, so Wrap up still knows a merged PR's open
  // siblings after History lists it on its own [ATT-22, ATT-04].
  groups: z
    .record(z.string(), z.object({ keys: z.array(z.string()), at: z.string() }))
    .default(() => ({}))
    .catch(() => ({})) satisfies z.ZodType<RememberedGroups>,
  // Issue key -> the latest merge under it when I chose Keep open; a later merge asks again [ATT-24].
  keptOpen: z
    .record(z.string(), z.string())
    .default(() => ({}))
    .catch(() => ({})),
  // Issue key -> an issue closed when Wrap up asked, with my merged PRs under it, as History's search can't find one not
  // assigned to me; kept for History's weeks [ATT-24].
  closedAsks: z
    .record(
      z.string(),
      z.custom<Item>((value) => typeof (value as Item)?.key === "string" && Array.isArray((value as Item)?.children)),
    )
    .default(() => ({}))
    .catch(() => ({})),
  // The last fetch of each feed. One that no longer parses is dropped rather than shown wrong, like one with an item in a
  // section that's gone (Waiting too long was one) [ATT-11].
  live: z
    .object({
      fetchedAt: z.string(),
      partly,
      attention: z.custom<Attention>(
        (value) => knownSections((value as Attention)?.items) && (value as Attention).unclaimed?.every?.((issue) => Array.isArray(issue.sources) && Array.isArray(issue.openPrs)),
      ),
    })
    .nullable()
    .catch(null),
  history: z
    .object({
      fetchedAt: z.string(),
      partly,
      items: z.custom<Item[]>(knownSections),
      // Open issues whose PRs of mine have all merged, to ask about closing [ATT-24].
      asks: z
        .array(z.custom<CloseAsk>((value) => typeof (value as CloseAsk)?.key === "string" && Array.isArray((value as CloseAsk)?.prs)))
        .default([])
        .catch([]),
    })
    .nullable()
    .catch(null),
});
export type SourceState = z.infer<typeof SourceState>;

// state.json, as it's kept in memory too: every source's alike, by host, whether it's listed now or only saved.
export const State = z.object({
  version: z.literal(STATE_VERSION).default(STATE_VERSION),
  hosts: z
    .record(
      z.string(),
      SourceState.catch(() => SourceState.parse({})),
    )
    .default(() => ({}))
    .catch(() => ({})),
  // Scopes ticked in Next up's filter; none means all [NXT-03].
  scopes: z.array(z.string()).default([]),
  // Sources ticked in Next up's filter; none means all [NXT-09].
  sources: z.array(z.string()).default([]),
  // Project statuses ticked in Next up's filter; none means all [NXT-03].
  projectFilter: z.array(z.string()).default([]),
  // Unclaimed grouped by repository rather than one list by priority [NXT-14].
  unclaimedByRepo: z.boolean().default(false).catch(false),
  // Reviewed and Changed by others shown in each of History's weeks; none means finished only [HIS-07].
  historyFilter: z
    .array(z.enum(["reviewed", "changed"]))
    .default([])
    .catch([] as HistoryFilter[]),
  // The device's IANA time zone, which History's weeks follow; the last device to send one wins. UTC until then [HIS-01].
  timeZone: z.string().nullable().default(null).catch(null),
  // The update notice put off with Not now, by the version it offered [UPD-01].
  skippedUpdate: z.string().nullable().default(null).catch(null),
  // Hosts beside GitHub that the notice of them was read for, or that were switched off: it's shown once for each [SRC-07].
  announced: z.array(z.string()).default([]).catch([]),
  // Wrap up rows whose sessions were archived but whose worktree stayed, until it goes or is dismissed [ATT-22].
  kept: z
    .array(z.custom<KeptRow>((value) => typeof (value as KeptRow)?.workspaceId === "string" && typeof (value as KeptRow)?.itemKey === "string"))
    .default([])
    .catch([]),
  // The repository and agent profile the New issue sheet last started with [ISS-01].
  newIssue: z
    .object({ repo: z.string().nullable().default(null), profileId: z.string().nullable().default(null) })
    .default({ repo: null, profileId: null })
    .catch({ repo: null, profileId: null }),
  // My Paseo projects' repositories when last listed, for refreshes before the app has connected [NXT-08].
  projectRepos: z.array(z.string()).default([]),
});
export type State = z.infer<typeof State>;

// What's kept of a state.json of version 1: what I chose, by host, and whose it is, so another account's first refresh
// doesn't take it for theirs [PRIV-01, ATT-08]. GitHub's part is at the top, where an entry of its dismissals with
// `instead` was only there for a version before that one: the entry it's in place of, if any.
const chosen = z
  .object({
    account: SourceState.shape.account,
    provider: SourceState.shape.provider,
    unlisted: SourceState.shape.unlisted,
    dismissed: z
      .record(z.string(), dismissal.extend({ instead: dismissal.nullable().optional() }))
      .default(() => ({}))
      .catch(() => ({})),
    changes: z
      .object({ gotIt: z.array(z.string()) })
      .default({ gotIt: [] })
      .catch({ gotIt: [] }),
    keptOpen: SourceState.shape.keptOpen,
  })
  .catch(() => ({ dismissed: {}, changes: { gotIt: [] }, keptOpen: {} }));
const OWN_CHOICES = ["scopes", "sources", "projectFilter", "unclaimedByRepo", "historyFilter", "timeZone", "skippedUpdate", "announced", "kept", "newIssue"] as const;

function fromVersion1(file: Record<string, unknown>): State {
  const others = file.hosts && typeof file.hosts === "object" ? (file.hosts as Record<string, unknown>) : {};
  const hosts = Object.entries({ ...others, [GITHUB_HOST]: file }).map(([host, source]) => {
    const { dismissed, changes, ...rest } = chosen.parse(source);
    const entries = Object.entries(dismissed).flatMap(([key, { instead, ...entry }]) => (instead === null ? [] : [[key, instead ?? entry]]));
    return [host, { ...rest, dismissed: Object.fromEntries(entries), changes: { ...EMPTY_LEDGER, gotIt: changes.gotIt } }];
  });
  const own = Object.fromEntries(OWN_CHOICES.filter((field) => field in file).map((field) => [field, file[field]]));
  const parsed = State.safeParse({ ...own, hosts: Object.fromEntries(hosts) });
  return parsed.success ? parsed.data : State.parse({});
}

// state.json as read: one of this version as it is, one of version 1 by what I chose there, and any other, or one that
// doesn't parse, as none [PRIV-01].
function readState(file: unknown): State {
  if (!file || typeof file !== "object") return State.parse({});
  const { version, cacheVersion } = file as Record<string, unknown>;
  if (version === undefined && cacheVersion === 1) return fromVersion1(file as Record<string, unknown>);
  const parsed = version === STATE_VERSION ? State.safeParse(file) : undefined;
  return parsed?.success ? parsed.data : State.parse({});
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Can't read ${path}: ${(error as Error).message}`);
  }
}

// The files in `dir`. `oldDir` is moved over once, before `dir` exists.
export function createStore(dir: string, oldDir?: string) {
  const config = join(dir, "config.json");
  const state = join(dir, "state.json");

  async function moveOldFiles(): Promise<void> {
    if (!oldDir || (await exists(dir)) || !(await exists(oldDir))) return;
    await rename(oldDir, dir);
  }

  // Reads and saves of config.json go one at a time, in the order asked, so quick saves lose nothing of each other's, and a
  // read that began before a save can't answer after it [FRESH-04].
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = last.then(work);
    last = turn.catch(() => {});
    return turn;
  }

  const loadConfig = () => inTurn(readConfig);

  async function readConfig(): Promise<AttentionConfig> {
    const parsed = AttentionConfig.safeParse(await readJson(config));
    if (!parsed.success) throw new Error(`${config} is invalid: ${parsed.error.message}`);
    return parsed.data;
  }

  // Where an issue source's code lives [SES-07]: a repository added to its list, or taken off it; a source left with none goes.
  function saveCodeRepo(issueRepo: string, codeRepo: string, remove = false): Promise<AttentionConfig> {
    return updateConfig((file) => {
      const existing = partOf(file, "codeRepos");
      const [key, before] = Object.entries(existing).find(([issues]) => sameName(issues, issueRepo)) ?? [issueRepo, []];
      const listed = (Array.isArray(before) ? before : [before]).filter((repo): repo is string => typeof repo === "string");
      const repos = remove ? listed.filter((repo) => !sameName(repo, codeRepo)) : listed.some((repo) => sameName(repo, codeRepo)) ? listed : [...listed, codeRepo];
      const others = Object.fromEntries(Object.entries(existing).filter(([issues]) => issues !== key));
      return { ...file, codeRepos: repos.length ? { ...others, [key]: repos } : others };
    });
  }

  // Changes a provider's part of the file: GitHub's is the file itself, another's is under its name. The rest of it is kept.
  function updateAt(provider: ProviderId, change: (part: Record<string, unknown>) => Record<string, unknown>): Promise<AttentionConfig> {
    const { under } = COVERAGE_KEYS[provider];
    return updateConfig((file) => ({ ...file, ...(under ? { [under]: { ...partOf(file, under), ...change(partOf(file, under)) } } : change(file)) }));
  }
  const partOf = (file: Record<string, unknown>, key: string) => (file[key] && typeof file[key] === "object" ? (file[key] as Record<string, unknown>) : {});
  const named = (provider: ProviderId, orgs: string[], repos: string[]) => {
    const keys = COVERAGE_KEYS[provider];
    return { ...(keys.orgs ? { [keys.orgs]: orgs } : {}), [keys.repos]: repos };
  };

  // The orgs and repos chosen in settings, or on GitLab groups and projects [SRC-02].
  function saveCoverage(orgs: string[], repos: string[], provider: ProviderId = "github"): Promise<AttentionConfig> {
    return updateAt(provider, () => named(provider, orgs, repos));
  }

  // Where Next up looks, chosen in settings [NXT-04]. The fields and the rest of nextUp are kept. A file from before modes,
  // whose lists made it "listed", says so from now on, so taking the last one off doesn't widen it to all I'm shown [NXT-16].
  function saveNextUpSources({ mine, orgs, repos }: Pick<AttentionConfig["nextUp"], "mine" | "orgs" | "repos">, provider: ProviderId = "github"): Promise<AttentionConfig> {
    const keys = COVERAGE_KEYS[provider];
    return updateAt(provider, (part) => {
      const before = partOf(part, "nextUp");
      const listed = (key: string | undefined) => (key && Array.isArray(before[key]) ? before[key].length > 0 : false);
      const wasListed = (keys.orgs || provider === "tangled") && before.mode === undefined && (before.mine === true || listed(keys.orgs) || listed(keys.repos));
      return { nextUp: { ...before, ...(wasListed ? { mode: "listed" } : {}), ...(keys.orgs ? { mine } : {}), ...named(provider, orgs, repos) } };
    });
  }

  // Where a host's unclaimed issues come from [NXT-16]. Its sources and fields are kept.
  function saveNextUpMode(mode: NextUpMode, provider: ProviderId = "github"): Promise<AttentionConfig> {
    return updateAt(provider, (part) => ({ nextUp: { ...partOf(part, "nextUp"), mode } }));
  }

  // Which fields Next up uses, from settings [NXT-04]: null turns one off, a role left out is kept as it is.
  // A field kept as it was keeps its order.
  function saveNextUpFields(fields: Partial<Record<FieldRole, string | null>>, provider: ProviderId = "github"): Promise<AttentionConfig> {
    return updateAt(provider, (part) => {
      const nextUp = partOf(part, "nextUp");
      const chosen = Object.fromEntries(
        FIELD_ROLES.filter((role) => fields[role] !== undefined).map((role) => {
          const before = nextUp[role] as { field?: unknown } | null | undefined;
          const field = fields[role]!;
          return [role, field === null ? null : before && typeof before.field === "string" && sameName(before.field, field) ? { ...before, field } : { field }];
        }),
      );
      return { nextUp: { ...nextUp, ...chosen } };
    });
  }

  // Whether replies on others' threads count without a tag, from settings [ATT-17].
  function saveFollowThreads(followThreads: boolean): Promise<AttentionConfig> {
    return updateConfig((file) => ({ ...file, followThreads }));
  }

  // Whether only questions wait, from settings [WAI-01].
  function saveOnlyQuestionsWait(onlyQuestionsWait: boolean): Promise<AttentionConfig> {
    return updateConfig((file) => ({ ...file, onlyQuestionsWait }));
  }

  // The agent profile for a role, from settings; null leaves it to Paseo's default [SES-01]. Other session types' are kept.
  function saveProfile(role: ProfileRole, profileId: string | null): Promise<AttentionConfig> {
    return updateConfig((file) => {
      const others = Object.fromEntries(Object.entries(partOf(file, "profiles")).filter(([key]) => key !== role));
      return { ...file, profiles: profileId ? { ...others, [role]: profileId } : others };
    });
  }

  // A host switched on or off in settings [SRC-07]; the others switched off stay so.
  function saveHost(host: string, on: boolean): Promise<AttentionConfig> {
    return updateConfig((file) => {
      const others = ((file.hostsOff ?? []) as string[]).filter((off) => !sameName(off.trim(), host));
      return { ...file, hostsOff: on ? others : [...others, host] };
    });
  }

  // What the screen writes changes only its own keys; everything else in the file is kept as it is.
  // A file that doesn't read or parse is left alone.
  function updateConfig(change: (file: Record<string, unknown>) => Record<string, unknown>): Promise<AttentionConfig> {
    return inTurn(() => writeConfig(change));
  }

  async function writeConfig(change: (file: Record<string, unknown>) => Record<string, unknown>): Promise<AttentionConfig> {
    const raw = await readJson(config);
    const current = AttentionConfig.safeParse(raw);
    if (!current.success) throw new Error(`${config} is invalid: ${current.error.message}`);
    const next = change(raw as Record<string, unknown>);
    const parsed = AttentionConfig.safeParse(next);
    if (!parsed.success) throw new Error(`${config} is invalid: ${parsed.error.message}`);
    await writeAtomically(config, `${JSON.stringify(next, null, 2)}\n`);
    return parsed.data;
  }

  async function writeAtomically(path: string, content: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, content);
    await rename(temporary, path);
  }

  async function loadState(): Promise<State> {
    return readState(await readJson(state).catch(() => ({})));
  }

  async function saveState(saved: State): Promise<void> {
    await writeAtomically(state, JSON.stringify(saved, null, 2));
  }

  return {
    moveOldFiles,
    loadConfig,
    saveCodeRepo,
    saveCoverage,
    saveNextUpSources,
    saveNextUpMode,
    saveNextUpFields,
    saveFollowThreads,
    saveOnlyQuestionsWait,
    saveProfile,
    saveHost,
    loadState,
    saveState,
  };
}
export type Store = ReturnType<typeof createStore>;
