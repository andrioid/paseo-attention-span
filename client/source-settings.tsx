import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Hosts } from "../shared/attention";
import { DEFAULT_FIELD, FIELD_ROLES, type FieldRole, type NextUpMode } from "../shared/config";
import { isProject, repoPlace, repoText } from "../shared/identity";
import { sameName } from "../shared/names";
import * as rpc from "../shared/rpc";
import type { Chosen, ConfigStatus, CoverageKind, HostStatus, IssueField } from "../shared/setup";
import { chosenAt, type HostRow } from "../shared/hosts";
import { modeAt, type Source, sourcesAt, sourceSummary, suggests } from "../shared/sources";
import { SYSTEMS, wordsAt } from "../shared/systems";
import { CODE_SUGGESTIONS_KEY, CodeRepoSearch } from "./code-picker";
import { usePlaces } from "./places";
import { remoteProjects } from "./sessions";
import { sourceName } from "../shared/places";
import { type At, checkedName, fieldsKey, type settingsSaving } from "./settings-save";
import { Button, TablerIcon, useCopy, useStyles } from "./ui";

// Settings' Sources tab: each place my work comes from once, by host, with what it shows, whether Next up suggests from it
// and where its code lives; a page for each, and one for each host's defaults and ranking [SET-02, NXT-04, NXT-16, SES-07].

const projectsKey = (host: string) => ["attention-span", "projects-access", host] as const;

// What can be saved: everyone's, and at a host.
type Save = ReturnType<typeof settingsSaving>;
// Runs a save, busy while it does, and says why it failed at the host it was made at.
export type Does = (host: string | null, work: () => Promise<unknown>) => Promise<void>;

// What the tab shows: the list, or one page of it.
export type SourcesPage = { kind: "source"; host: string; name: string; type: Source["kind"] } | { kind: "host"; host: string } | { kind: "add"; host: string } | null;

const MODES: { value: NextUpMode; label: string; hint: string }[] = [
  { value: "coverage", label: "Same as what shows", hint: "Where your work shows from; your Paseo projects when that's everything" },
  { value: "listed", label: "Only those listed", hint: "Switched on per source" },
  { value: "off", label: "Off", hint: "No unclaimed issues from here" },
];

// The hosts that are on, as a search for code is offered them.
export const hostsOn = (hosts: HostStatus[]): Hosts => Object.fromEntries(hosts.filter(({ off }) => !off).map(({ host, provider }) => [host, { provider, supports: [] }]));

// Every host that's on and covers anything, its sources in a card under its name; Defaults & ranking where it has any.
export function SourceList({ hosts, config, onOpen }: { hosts: HostStatus[]; config: ConfigStatus; onOpen: (page: SourcesPage) => void }) {
  const styles = useStyles();
  const [query, setQuery] = useState("");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = hosts.filter(({ off, covers }) => !off && covers);
  const places = usePlaces();
  // A Jira project by its key and the name it shows under, where a card has shown it.
  const labelOf = ({ name, repo }: Source) => [name, sourceName(repo, places)].filter(Boolean).join(" · ");
  return (
    <View style={{ gap: 24 }}>
      <TextInput
        accessibilityLabel="Find a source"
        style={styles.input}
        placeholder="Find a source"
        placeholderTextColor={styles.c.foregroundMuted}
        value={query}
        onChangeText={setQuery}
        autoCapitalize="none"
        autoCorrect={false}
      />
      {shown.map((of) => {
        const system = SYSTEMS[of.provider];
        const mode = modeAt(of, config);
        const sources = sourcesAt(of, config).filter(({ name }) => words.every((word) => `${of.host} ${name}`.toLowerCase().includes(word)));
        // Jira ranks by its own priority order, so it has no defaults to set here.
        const defaults = system.issues && system.shows !== "assigned";
        if (words.length && !sources.length) return null;
        return (
          <SettingsSection
            key={of.host}
            title={of.host}
            trailing={
              defaults ? <Button label={system.shows === "repositories" ? "Defaults" : "Defaults & ranking"} variant="ghost" onPress={() => onOpen({ kind: "host", host: of.host })} /> : undefined
            }
          >
            <SettingsCard>
              {sources.length === 0 ? (
                <SettingsRow
                  label={system.shows === "assigned" ? "Issues assigned to me" : "Everything involving me"}
                  hint={system.shows === "assigned" ? `From every ${system.covers.repo}` : `With none listed, everything on ${of.host} that involves you shows`}
                />
              ) : null}
              {sources.map((source) => (
                <NavRow
                  key={`${source.kind}:${source.name}`}
                  label={labelOf(source)}
                  hint={sourceSummary(source, of, mode)}
                  onPress={() => onOpen({ kind: "source", host: of.host, name: source.name, type: source.kind })}
                />
              ))}
              <NavRow
                label={`Add ${system.covers.anOrg === system.covers.aRepo ? system.covers.aRepo : `${system.covers.anOrg} or ${system.covers.aRepo}`}`}
                quiet
                onPress={() => onOpen({ kind: "add", host: of.host })}
              />
            </SettingsCard>
          </SettingsSection>
        );
      })}
    </View>
  );
}

// A row that opens a page.
export function NavRow({ label, hint, quiet, onPress }: { label: string; hint?: string; quiet?: boolean; onPress: () => void }) {
  const styles = useStyles();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={[styles.row, styles.divider, { gap: 12, paddingHorizontal: 16, paddingVertical: 12 }]}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={quiet ? styles.muted : styles.text}>{label}</Text>
        {hint ? <Text style={[styles.muted, { fontSize: 12 }]}>{hint}</Text> : null}
      </View>
      <TablerIcon name="chevronRight" size={16} color={styles.c.foregroundMuted} />
    </Pressable>
  );
}

// A page's way back, and what it's of.
export function PageHead({ title, detail, back, onBack }: { title: string; detail?: string; back: string; onBack: () => void }) {
  const styles = useStyles();
  return (
    <View style={{ gap: 4, alignItems: "flex-start" }}>
      <Button label={back} icon="chevronLeft" variant="ghost" accessibilityLabel={`Back to ${back}`} onPress={onBack} />
      <Text style={[styles.text, { fontSize: 18, fontWeight: "600" }]}>{title}</Text>
      {detail ? <Text style={styles.muted}>{detail}</Text> : null}
    </View>
  );
}

// One source: what shows of it, Next up, and the repositories its issues' code lives in [SET-02, SES-07, SES-13].
export function SourcePage({
  of,
  row,
  hosts,
  config,
  page,
  save,
  saving,
  does,
  error,
  onBack,
}: {
  of: HostStatus;
  row: HostRow | undefined;
  // Every host that's on, where code can be.
  hosts: Hosts;
  config: ConfigStatus;
  page: Extract<SourcesPage, { kind: "source" }>;
  save: Save;
  saving: boolean;
  does: Does;
  error: string | null;
  onBack: () => void;
}) {
  const styles = useStyles();
  const system = SYSTEMS[of.provider];
  const assignedOnly = system.shows === "assigned";
  const mode = modeAt(of, config);
  const source = sourcesAt(of, config).find(({ name, kind }) => kind === page.type && sameName(name, page.name));
  const at = save.at({ host: of.host, provider: of.provider });
  const run = (work: () => Promise<unknown>) => void does(of.host, work);
  if (!source) return <PageHead title={page.name} detail="No longer a source" back="Sources" onBack={onBack} />;
  const isOrg = source.kind === "org";
  const changes = `${system.issues ? "Issues and " : ""}${system.changes}`;
  const showSwitch = (on: boolean) => run(() => (isOrg ? (on ? at.addOrg(source.name) : at.removeOrg(source.name)) : on ? at.addRepo(source.name) : at.removeRepo(source.name)));
  const nextUpSwitch = (on: boolean) =>
    run(() => (isOrg ? (on ? at.addNextUpOrg(source.name) : at.removeNextUpOrg(source.name)) : on ? at.addNextUpRepo(source.name) : at.removeNextUpRepo(source.name)));
  const nextUpHint =
    mode === "off" && !assignedOnly
      ? `Off for ${of.host}, in its defaults`
      : mode === "coverage" && !assignedOnly
        ? "Same as what shows, as set in the host's defaults"
        : source.nextUpVia
          ? `Included via ${source.nextUpVia}`
          : undefined;
  const listed = source.shows || source.nextUp || source.code.length > 0;
  async function remove() {
    if (!source) return;
    if (source.shows) await (isOrg ? at.removeOrg(source.name) : at.removeRepo(source.name));
    if (source.nextUp) await (isOrg ? at.removeNextUpOrg(source.name) : at.removeNextUpRepo(source.name));
    for (const code of source.code) await save.codeRepo(source.repo, code, true);
    onBack();
  }
  return (
    <View style={{ gap: 24 }}>
      <PageHead title={source.name} detail={of.host} back="Sources" onBack={onBack} />
      <SettingsSection title="Show in Attention Span">
        <SettingsCard>
          {assignedOnly ? (
            <SettingsRow label="Issues assigned to me" hint={`From every ${system.covers.repo}`} />
          ) : (
            <SettingsSwitch
              label={`${capital(changes)} involving me`}
              hint={source.via ? `Included via ${source.via}` : undefined}
              value={source.shows || !!source.via}
              disabled={saving || !!source.via || !row?.canAdd}
              onValueChange={showSwitch}
            />
          )}
          {system.issues ? (
            <SettingsSwitch
              label="Unclaimed issues in Next up"
              hint={nextUpHint}
              value={suggests(source, mode, assignedOnly)}
              disabled={saving || !!source.nextUpVia || (!assignedOnly && mode !== "listed") || !row?.canAdd}
              onValueChange={nextUpSwitch}
            />
          ) : null}
          {isOrg ? <SettingsRow label="Applies to" hint={`All ${system.covers.repos}${system.nested ? ` and sub${system.covers.orgs}` : ""}`} /> : null}
        </SettingsCard>
      </SettingsSection>
      {!isOrg && system.issues ? <SessionCode source={source} hosts={hosts} save={save} saving={saving} does={(work) => does(of.host, work)} /> : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
      {listed ? (
        <SettingsCard>
          <SettingsAction label="Remove source" actionLabel="Remove" disabled={saving} onPress={() => run(remove)} />
        </SettingsCard>
      ) : null}
    </View>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The repositories a source's issues' code lives in: saved, in the order added; suggested from merged work; and any of my
// Paseo projects found by searching [SES-07, SES-13].
function SessionCode({ source, hosts, save, saving, does }: { source: Source; hosts: Hosts; save: Save; saving: boolean; does: (work: () => Promise<unknown>) => Promise<void> }) {
  const fetchSuggestions = useRpc(rpc.codeRepoSuggestions);
  const suggestions = useQuery({ queryKey: CODE_SUGGESTIONS_KEY(source.repo), queryFn: () => fetchSuggestions({ source: source.repo }), staleTime: 60_000 });
  const [adding, setAdding] = useState(false);
  const add = (code: string) => void does(() => save.codeRepo(source.repo, code)).then(() => setAdding(false));
  const offered = (suggestions.data?.suggestions ?? []).filter(({ repo }) => !source.code.some((one) => sameName(one, repo)));
  return (
    <SettingsSection title={source.code.length ? "Session code · Saved" : "Session code"}>
      <SettingsCard>
        {source.code.map((code) => (
          <SettingsAction
            key={code}
            label={repoText(code, [...source.code, ...offered.map(({ repo }) => repo)])}
            actionLabel="Remove"
            disabled={saving}
            onPress={() => void does(() => save.codeRepo(source.repo, code, true))}
          />
        ))}
        {!source.code.length ? isProject(source.repo) ? <SettingsRow label="Ask when I start my first session" /> : <SettingsRow label={source.name} hint="Automatic" /> : null}
        {offered.map(({ repo, change, issue }) => (
          <SettingsAction
            key={repo}
            label={repoText(repo, [...source.code, ...offered.map((one) => one.repo)])}
            hint={`Suggested: ${wordsAt(repo, hosts).sigil.pr}${change.number} was for ${issue}`}
            actionLabel="Add"
            disabled={saving}
            onPress={() => add(repo)}
          />
        ))}
        {adding ? (
          <View style={{ padding: 16 }}>
            <CodeRepoSearch source={source.repo} saved={source.code} hosts={hosts} disabled={saving} onPick={add} />
          </View>
        ) : (
          <SettingsAction label="Add from your Paseo projects" actionLabel="Search" disabled={saving} onPress={() => setAdding(true)} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

// A host's defaults and ranking: where Next up suggests unclaimed issues from there, and the fields that rank them
// [NXT-04, NXT-16].
export function HostPage({
  of,
  row,
  config,
  save,
  saving,
  does,
  error,
  onBack,
}: {
  of: HostStatus;
  row: HostRow | undefined;
  config: ConfigStatus;
  save: Save;
  saving: boolean;
  does: Does;
  error: string | null;
  onBack: () => void;
}) {
  const styles = useStyles();
  const system = SYSTEMS[of.provider];
  const chosen = chosenAt(of, config) as Chosen;
  const mode = modeAt(of, config);
  const at = save.at({ host: of.host, provider: of.provider });
  const run = (work: () => Promise<unknown>) => void does(of.host, work);
  return (
    <View style={{ gap: 24 }}>
      <PageHead title={of.host} detail={system.shows === "repositories" ? "Defaults" : "Defaults & ranking"} back="Sources" onBack={onBack} />
      <SettingsSection title="Unclaimed issues in Next up">
        <SettingsCard>
          <SettingsSelect
            label="Suggest from"
            hint={MODES.find(({ value }) => value === mode)?.hint}
            value={mode}
            options={MODES.map(({ value, label }) => ({ value, label }))}
            disabled={saving}
            onValueChange={(next) => run(() => at.mode(next))}
          />
          {mode === "listed" && system.shows !== "repositories" ? (
            <SettingsSwitch
              label={`Include ${system.covers.mine.toLowerCase()}`}
              value={chosen.nextUp.mine}
              disabled={saving || !row?.canAdd}
              onValueChange={(mine) => run(() => at.nextUpMine(mine))}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {system.shows !== "repositories" ? (
        <NextUpFields at={{ host: of.host, provider: of.provider }} value={chosen.fields} disabled={saving} onChange={(role, field) => does(of.host, () => at.field(role, field))} />
      ) : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
    </View>
  );
}

// A new source on a host, picked from where I'm a member, my Paseo projects there or, for Jira, its projects found by key or
// name; or typed in full. Each is checked there before it's saved: shown from then on, or for Jira suggested from
// [SRC-02, NXT-04, SET-02].
export function AddPage({
  of,
  row,
  config,
  save,
  saving,
  does,
  error,
  onAdded,
  onBack,
}: {
  of: HostStatus;
  row: HostRow | undefined;
  config: ConfigStatus;
  save: Save;
  saving: boolean;
  does: Does;
  error: string | null;
  onAdded: (page: SourcesPage) => void;
  onBack: () => void;
}) {
  const styles = useStyles();
  const paseo = usePaseo();
  const { host, provider } = of;
  const system = SYSTEMS[provider];
  const assignedOnly = system.shows === "assigned";
  const canAdd = !!row?.canAdd;
  const at = save.at({ host, provider });
  const fetchOrgs = useRpc(rpc.myOrgs);
  const findProjects = useRpc(rpc.findProjects);
  const checkCoverage = useRpc(rpc.checkCoverage);
  const [query, setQuery] = useState("");
  const [checking, setChecking] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const typed = query.trim();
  const searched = useSettled(typed);
  const orgs = useQuery({ queryKey: myOrgsKey(host), queryFn: () => fetchOrgs({ host }), enabled: canAdd && system.shows === "involved", staleTime: 5 * 60_000 });
  const projects = useQuery({ queryKey: ["attention-span", "remote-projects"], queryFn: () => remoteProjects(paseo), enabled: !assignedOnly });
  const found = useQuery({
    queryKey: ["attention-span", "find-projects", host, searched],
    queryFn: () => findProjects({ host, query: searched }),
    enabled: canAdd && assignedOnly,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const existing = sourcesAt(of, config);
  const names = (kind: Source["kind"]) => existing.filter((one) => one.kind === kind && (one.shows || (assignedOnly && one.nextUp))).map(({ name }) => name);
  const taken = (kind: CoverageKind, name: string) => names(kind).some((one) => sameName(one, name));
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const offered: Offer[] = (
    assignedOnly
      ? (found.data?.projects ?? []).map(({ key, name }) => ({ kind: "repo" as const, name: key, why: name }))
      : [
          ...(orgs.data?.orgs ?? []).map((name) => ({ kind: "org" as const, name, why: `You're a member` })),
          ...(projects.data ?? []).filter(({ repo }) => repoPlace(repo).host === host).map(({ repo }) => ({ kind: "repo" as const, name: repoPlace(repo).path, why: "A Paseo project" })),
        ]
  ).filter(
    (offer, index, all) =>
      !taken(offer.kind, offer.name) &&
      all.findIndex((other) => other.kind === offer.kind && sameName(other.name, offer.name)) === index &&
      words.every((word) => `${offer.name} ${offer.why}`.toLowerCase().includes(word)),
  );
  const shown = offered.slice(0, typed ? OFFERED * 2 : OFFERED);
  // A name typed in full: a project key on Jira, a path on the others, where on GitLab it may be a group's.
  const kinds: CoverageKind[] = system.shows !== "involved" ? ["repo"] : !typed.includes("/") ? ["org"] : system.nested ? ["repo", "org"] : ["repo"];
  // Enter adds what's typed, as offered where it's one of those, never another that only contains it.
  const exact = typed ? offered.find(({ name }) => sameName(name, typed)) : undefined;
  const asTyped = typed && !exact;
  const loading = (assignedOnly ? found.isLoading : orgs.isLoading || projects.isLoading) && canAdd;

  async function add(kinds: CoverageKind[], text: string) {
    setChecking(text);
    setFailed(null);
    try {
      let last: string | null = null;
      for (const kind of kinds) {
        const result = await checkedName({ checkCoverage }, { host, provider }, kind, text, names(kind));
        if ("error" in result) {
          last ??= result.error;
          continue;
        }
        await does(host, async () => {
          await (assignedOnly ? at.addNextUpRepo(result.name) : kind === "org" ? at.addOrg(result.name) : at.addRepo(result.name));
          onAdded({ kind: "source", host, name: result.name, type: kind });
        });
        return;
      }
      setFailed(last);
    } catch (failure) {
      setFailed((failure as Error).message);
    } finally {
      setChecking(null);
    }
  }

  const what = system.covers.anOrg === system.covers.aRepo ? system.covers.aRepo : `${system.covers.anOrg} or ${system.covers.aRepo}`;
  const busy = saving || !!checking || !canAdd;
  return (
    <View style={{ gap: 24 }}>
      <PageHead title="Add a source" detail={host} back="Sources" onBack={onBack} />
      <TextInput
        accessibilityLabel={`Find ${what}`}
        style={styles.input}
        placeholder={`Find ${what}`}
        placeholderTextColor={styles.c.foregroundMuted}
        value={query}
        onChangeText={(value) => {
          setQuery(value);
          setFailed(null);
        }}
        onSubmitEditing={() => void (exact ? add([exact.kind], exact.name) : asTyped ? add(kinds, typed) : undefined)}
        editable={canAdd}
        autoCapitalize="none"
        autoCorrect={false}
      />
      {canAdd ? (
        <SettingsCard>
          {shown.map((offer) => (
            <SettingsAction
              key={`${offer.kind}:${offer.name}`}
              label={offer.name}
              hint={offer.why}
              actionLabel={checking === offer.name ? "Checking…" : "Add"}
              disabled={busy}
              onPress={() => void add([offer.kind], offer.name)}
            />
          ))}
          {offered.length > shown.length ? <SettingsRow label={`${offered.length - shown.length} more`} hint="Search to find one" /> : null}
          {asTyped ? (
            <SettingsAction label={`Add “${typed}”`} hint={`Checked on ${host} first`} actionLabel={checking === typed ? "Checking…" : "Add"} disabled={busy} onPress={() => void add(kinds, typed)} />
          ) : null}
          {!shown.length && !asTyped ? (
            <SettingsRow
              label={loading ? "Loading…" : assignedOnly ? "No projects to add" : `Nothing to suggest on ${host}`}
              hint={loading ? undefined : `Type ${assignedOnly ? "a project's key" : `the full name of ${what}`} to add it`}
            />
          ) : null}
        </SettingsCard>
      ) : (
        <Text style={styles.muted}>{`Sign in to ${host} in Accounts to add one.`}</Text>
      )}
      {orgs.error || found.error ? <Text style={styles.danger}>{(orgs.error ?? found.error)?.message}</Text> : null}
      {failed ? <Text style={styles.danger}>{failed}</Text> : null}
      {error ? <Text style={styles.danger}>{error}</Text> : null}
    </View>
  );
}

// What the Add page offers, and why.
interface Offer {
  kind: CoverageKind;
  name: string;
  why: string;
}

// More than this many and the rest wait for a search.
const OFFERED = 8;

const myOrgsKey = (host: string) => ["attention-span", "my-orgs", host] as const;

// What's typed, once typing pauses, so a search isn't asked for each key.
function useSettled(text: string, ms = 300): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), ms);
    return () => clearTimeout(timer);
  }, [text, ms]);
  return settled;
}

const ROLE_LABEL: Record<FieldRole, string> = { priority: "Priority", effort: "Effort", scope: "Scope" };
const ROLE_HINT: Record<FieldRole, string> = {
  priority: "Ranks the list, in the field's order",
  effort: "Breaks ties, in the field's order",
  scope: "Adds a filter to Next up",
};
const SCOPE_HINT: Record<FieldRole, string> = {
  priority: "Ranks the list, by the number in the label",
  effort: "Breaks ties, by the number in the label",
  scope: "Adds a filter to Next up",
};

// Which org issue fields rank and filter Next up [NXT-04], picked from the fields its orgs have, or on GitLab the scopes of the
// labels where it looks. Until I pick, one named after the role is used, so an org with Priority and Effort needs no setup.
export function NextUpFields({
  at: { host, provider },
  value,
  disabled,
  onChange,
}: {
  at: At;
  value: Chosen["fields"];
  disabled: boolean;
  onChange: (role: FieldRole, field: string | null) => Promise<void>;
}) {
  const fetchFields = useRpc(rpc.issueFields);
  const available = useQuery({ queryKey: fieldsKey(host), queryFn: () => fetchFields({ host }) });
  const { ranks, boards } = SYSTEMS[provider];
  const byFields = ranks === "fields";
  const hints = byFields ? ROLE_HINT : SCOPE_HINT;
  const fields: IssueField[] = available.data?.fields ?? [];
  const find = (name: string | null | undefined) => fields.find((field) => sameName(field.name, name ?? undefined));
  // What each role uses now: the chosen field, or the one named after it if an org has it. Names match without case,
  // so a field typed "priority" shows as GitHub's "Priority".
  const current = (role: FieldRole): string | null => {
    const chosen = role in value ? (value[role] ?? null) : DEFAULT_FIELD[role];
    return find(chosen)?.name ?? (role in value ? chosen : null);
  };
  const none = available.isLoading ? "Loading…" : "None";

  return (
    <Section
      title={byFields ? "Next up · Issue fields" : "Next up · Label scopes"}
      caption={
        !byFields
          ? available.data && fields.length === 0
            ? "None of the places Next up looks in have scoped labels, so it lists issues oldest first."
            : "Scopes of labels like priority::1. Values without a number rank by name until config.json gives them an order."
          : available.data && fields.length === 0
            ? "None of the organizations Next up looks in have issue fields, so it lists issues oldest first."
            : "Org issue fields from the organizations Next up looks in. Values rank in the order the organization lists them."
      }
    >
      {FIELD_ROLES.map((role) => {
        const chosen = current(role);
        // A field no org has any more still shows, so it can be seen and changed.
        const missing = chosen && available.data && !find(chosen) ? [{ label: `${chosen} (not found)`, value: chosen }] : [];
        const hint = !(role in value) && chosen ? `${hints[role]}. Picked by its name` : hints[role];
        return (
          <SettingsSelect
            key={role}
            label={ROLE_LABEL[role]}
            hint={hint}
            error={role === "priority" && available.error ? available.error.message : null}
            value={chosen ?? ""}
            options={[{ label: none, value: "" }, ...missing, ...fields.map((field) => ({ label: field.name, value: field.name }))]}
            disabled={disabled || !available.data}
            onValueChange={(field) => void onChange(role, field || null)}
          />
        );
      })}
      {boards ? <ProjectsRow host={host} /> : null}
    </Section>
  );
}

// Projects need the read:project scope, which gh doesn't ask for by default. Asked again each time Settings opens, so the
// row turns On once it's fixed. How to fix it depends on where gh's token comes from: its own login takes one command; a
// token in GH_TOKEN or GITHUB_TOKEN, which gh reads first, needs that permission on GitHub; anything else, like an org's
// SSO, gets GitHub's own words [NXT-12].
const SCOPE_COMMAND = "gh auth refresh -s read:project";

function ProjectsRow({ host }: { host: string }) {
  const styles = useStyles();
  const copy = useCopy();
  const check = useRpc(rpc.projectsAccess);
  const access = useQuery({ queryKey: projectsKey(host), queryFn: () => check({}), staleTime: 0 });
  const status = access.data;
  if (status?.state === "missing" && status.token === "gh")
    return (
      <SettingsAction label="Projects" hint={`Needs the read:project scope. Run ${SCOPE_COMMAND} on this host`} actionLabel="Copy command" onPress={() => copy(SCOPE_COMMAND, "Copied the command")} />
    );
  const hint =
    status?.state === "missing"
      ? `Your token comes from ${status.token}. Give it read:project (classic) or Projects: read (fine-grained), then restart the daemon`
      : status?.state === "failed"
        ? `Couldn't read projects: ${status.error}`
        : status?.state === "unknown"
          ? "Couldn't tell whether projects can be read"
          : // On, but some went wrong last time, like boards an org's SSO hides: in GitHub's words, so it can be fixed.
            status?.warning || status?.error
            ? `On, but GitHub said: ${status.warning ?? status.error}`
            : "Shows each issue's project and Status on its card, and adds them to the filter";
  const on = status?.state === "on";
  return (
    <SettingsRow label="Projects" hint={hint} error={access.error ? access.error.message : null}>
      <Text style={[styles.text, { color: on ? styles.action : styles.c.foregroundMuted }]}>{on ? "On" : access.isLoading ? "Checking…" : "Off"}</Text>
    </SettingsRow>
  );
}

// A section with its card, and what it says under the card.
function Section({ title, caption, children }: { title: string; caption: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <View style={{ gap: 8 }}>
      <SettingsSection title={title}>
        <SettingsCard>{children}</SettingsCard>
      </SettingsSection>
      <Text style={styles.muted}>{caption}</Text>
    </View>
  );
}
