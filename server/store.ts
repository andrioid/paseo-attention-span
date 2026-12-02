import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { type Attention, changeKeys, type CloseAsk, type HistoryFilter, type Item, memberKeys, type RememberedGroups, type SectionId, SECTIONS } from "../shared/attention";
import { AttentionConfig, COVERAGE_KEYS, FIELD_ROLES, type FieldRole } from "../shared/config";
import type { KeptRow } from "../shared/archive";
import { GITHUB_HOST, hostOfKey, parseKey, type ProviderId, PROVIDERS } from "../shared/identity";
import type { OthersChange } from "../shared/changes";
import { type ChangeLedger, EMPTY_LEDGER } from "./changes";
import { isDismissed, nothingNew, onEveryChange, type Pending } from "./view";
import { sameName } from "../shared/names";

// Local files in ~/.config/paseo-attention-span/ [PRIV-01], or a folder chosen by environment variable.
const CHOSEN_DIR = process.env.PASEO_ATTENTION_SPAN_DIR ?? process.env.PASEO_GITHUB_ATTENTION_DIR;
export const DIR = CHOSEN_DIR ?? join(homedir(), ".config", "paseo-attention-span");
// Where they lived while the plugin was called "GitHub attention"; a chosen folder has none.
export const OLD_DIR = CHOSEN_DIR ? undefined : join(homedir(), ".config", "paseo-github-attention");

const knownSections = (items: unknown): boolean => Array.isArray(items) && items.every((item) => Object.hasOwn(SECTIONS, (item as Item)?.section));

// The shape of the cached feeds below, raised whenever a field the screen needs is added or changes meaning. A state saved
// without one is from before versions, in the shape of 1. Feeds of any other version are dropped and fetched again; what I
// chose or did isn't cached, so it's kept whatever the version, as its keys are spelled the same (shared/identity.ts).
export const CACHE_VERSION = 1;

// A dismissed change, or issue with a reason of its own: its card then, the card's section, others' activity, and my latest
// words or push, and the change's own section where that's another [ATT-08]. An earlier version saved only a card's key, and
// not which card it was. `account` is whose it is, once another has been signed in since.
const [text, section] = [z.string(), z.custom<SectionId>()];
const dismissal = z.object({ at: text, section, mine: text.optional(), card: text.optional(), own: section.optional(), account: text.optional() });
// As saved. `instead` is on an entry that's only there for an earlier version, which looks at a card's key alone and leaves
// this out: the one it's in place of, if any.
const savedDismissal = dismissal.extend({ instead: dismissal.nullable().optional() });
export type Dismissal = z.infer<typeof dismissal>;
export type Dismissed = Record<string, Dismissal>;

// Each card hidden or shown in an earlier version as it is here, where its own entry wouldn't do that: one that hides it, or one
// that's older than anything on it.
function forEarlier(dismissed: Dismissed, items: Item[]): Record<string, z.infer<typeof savedDismissal>> {
  const hides = (item: Item, entry?: Dismissal) => entry?.section === item.section && nothingNew(entry, item);
  const entries = items.flatMap((item) => {
    const { key, section, othersActivityAt, mineAt: mine } = item;
    const hidden = isDismissed(item, dismissed);
    if (hidden === !!hides(item, dismissed[key])) return [];
    return [[key, { at: hidden ? othersActivityAt : "", section, mine, instead: dismissed[key] ?? null }] as const];
  });
  return { ...dismissed, ...Object.fromEntries(entries) };
}

// What's pending on a change, by the card it's on now, which is where an earlier version looks; one per card, as it has no
// more. A merge or close takes a whole card off there, so only the one it was done from.
function pendingForEarlier(pending: SourceState["pending"], items: Item[]): SourceState["pending"] {
  const saved = { ...pending };
  for (const [on, entry] of Object.entries(pending)) {
    const card = items.find((item) => memberKeys(item).includes(on))?.key ?? entry.card;
    if (!card || card in saved || hostOfKey(card) !== GITHUB_HOST || (entry.effect.kind !== "chip" && card !== entry.card)) continue;
    delete saved[on];
    saved[card] = { ...entry, on } as Pending;
  }
  return saved;
}

// What a cached feed's refresh went without, and whether nothing's in doubt by it: one saved as text alone is.
const partly = z
  .array(z.object({ text: z.string(), settled: z.boolean().optional() }).or(z.string().transform((text) => ({ text }))))
  .optional()
  .catch(undefined);

// What's kept for one source: what I did to its items, and its cached feeds. What it's keyed by is the source's own.
const sourceFields = {
  // The login its cached feeds, pending changes and notes are from; a state from before this was saved has it in its live feed.
  account: z.string().optional().catch(undefined),
  // What it was listed with, as its name doesn't say, and whether its adapter lists another since. None on GitHub.
  provider: z.enum(PROVIDERS).optional().catch(undefined),
  unlisted: z.boolean().optional().catch(undefined),
  dismissed: z.record(z.string(), savedDismissal).default(() => ({})),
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
  // seen (not in an earlier version's), where the source doesn't know when it's pushed, with what went wrong there, and from an
  // earlier head. None on GitHub.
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
  // The last fetch of each feed. A cache from an older version is dropped rather than shown wrong, like one with an item in a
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
};

// A source beside GitHub: one that no longer parses loses only itself, and only what's broken in it.
export const SourceState = z.object({ ...sourceFields, dismissed: sourceFields.dismissed.catch(() => ({})) });
export type SourceState = z.infer<typeof SourceState>;

// state.json. GitHub's own is at the top, as it was saved before there were other sources, so an older version still reads
// it; the others' are beside it, by host, which an older version leaves out.
export const State = z.object({
  cacheVersion: z.number().default(CACHE_VERSION).catch(0),
  ...sourceFields,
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

function accountOf({ account, live }: Pick<SourceState, "account" | "live">): string | undefined {
  return account ?? (typeof live?.attention.login === "string" && live.attention.login ? live.attention.login : undefined);
}

// The state in memory: every source's alike, by host, whether it's listed now or only saved.
export type Memory = Omit<State, keyof SourceState | "hosts"> & { hosts: Record<string, SourceState> };

// Done to an issue itself, whatever its card's actions are on.
const isClaim = ({ effect }: Pending) => effect.kind === "claimed" || effect.kind === "unclaimed";

// What an earlier version did to its cards: a card's target didn't name its change, and what's pending was kept by the card it
// was done from, some with the change (`on`).
function upgraded(source: SourceState): SourceState {
  const items = source.live?.attention.items ?? [];
  for (const { target, ...card } of items)
    if (target.kind === "pr") target.key ??= changeKeys(card).find((key) => sameName(parseKey(key)?.repo, target.repo) && parseKey(key)?.number === target.number);
  const pending = Object.entries(source.pending).map(([card, { on, ...entry }]: [string, Pending & { on?: string }]) =>
    entry.card && !on ? [card, entry] : [on ?? (isClaim(entry) ? undefined : items.find(({ key }) => key === card)?.target.key) ?? card, { card, ...entry }],
  );
  return { ...source, pending: Object.fromEntries(pending) };
}

export function toMemory({ hosts, ...state }: State): Memory {
  const github = Object.fromEntries(Object.keys(sourceFields).map((field) => [field, state[field as keyof SourceState]])) as SourceState;
  github.account = accountOf(state);
  const dismissed = Object.entries(state.dismissed).flatMap(([key, { instead, ...entry }]) => (instead === null ? [] : [[key, instead ?? entry]]));
  github.dismissed = onEveryChange(Object.fromEntries(dismissed), [...(state.live?.attention.items ?? []), ...(state.history?.items ?? [])]);
  const own = Object.fromEntries(Object.entries(state).filter(([field]) => !(field in sourceFields))) as Omit<Memory, "hosts">;
  return { ...own, hosts: Object.fromEntries(Object.entries({ ...hosts, [GITHUB_HOST]: github }).map(([host, source]) => [host, upgraded(source)])) };
}

export function toSaved({ hosts, ...own }: Memory): State {
  // GitHub's at the top says neither its provider nor whether it's listed, as before there were others: it's always GitHub's.
  const {
    [GITHUB_HOST]: { provider, unlisted, ...github },
    ...others
  } = hosts;
  return {
    ...own,
    ...github,
    dismissed: forEarlier(github.dismissed, github.live?.attention.items ?? []),
    pending: pendingForEarlier(github.pending, github.live?.attention.items ?? []),
    hosts: others,
  };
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

  // Where an issue repo's code lives, chosen on the screen [SES-07].
  function saveCodeRepo(issueRepo: string, codeRepo: string): Promise<AttentionConfig> {
    return updateConfig((file) => {
      const existing = file.codeRepos && typeof file.codeRepos === "object" ? (file.codeRepos as Record<string, unknown>) : {};
      const codeRepos = Object.fromEntries(Object.entries(existing).filter(([issues]) => !sameName(issues, issueRepo)));
      return { ...file, codeRepos: { ...codeRepos, [issueRepo]: codeRepo } };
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

  // Where Next up looks, chosen in settings [NXT-04]. The fields and the rest of nextUp are kept.
  function saveNextUpSources({ mine, orgs, repos }: Pick<AttentionConfig["nextUp"], "mine" | "orgs" | "repos">, provider: ProviderId = "github"): Promise<AttentionConfig> {
    return updateAt(provider, (part) => ({ nextUp: { ...partOf(part, "nextUp"), ...(COVERAGE_KEYS[provider].orgs ? { mine } : {}), ...named(provider, orgs, repos) } }));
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
    const parsed = State.safeParse(await readJson(state).catch(() => ({})));
    // A cache that no longer parses (e.g. after an update) is simply dropped.
    if (!parsed.success) return State.parse({});
    if (parsed.data.cacheVersion === CACHE_VERSION) return parsed.data;
    const hosts = Object.fromEntries(Object.entries(parsed.data.hosts).map(([host, source]) => [host, { ...source, live: null, history: null }]));
    return { ...parsed.data, account: accountOf(parsed.data), cacheVersion: CACHE_VERSION, live: null, history: null, hosts };
  }

  async function saveState(saved: State): Promise<void> {
    await writeAtomically(state, JSON.stringify(saved, null, 2));
  }

  return { moveOldFiles, loadConfig, saveCodeRepo, saveCoverage, saveNextUpSources, saveNextUpFields, saveFollowThreads, saveOnlyQuestionsWait, saveHost, loadState, saveState };
}
export type Store = ReturnType<typeof createStore>;
