import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Children, isValidElement, type ReactNode, useState } from "react";
import { Text, View } from "react-native";
import * as rpc from "../shared/rpc";
import { DEFAULT_FIELD, FIELD_ROLES, type FieldRole } from "../shared/config";
import type { ConfigStatus, CoverageKind, IssueField } from "../shared/setup";
import { type HostRow, hostRows, uncheckedLines, withTaps } from "../shared/hosts";
import { GITHUB_HOST } from "../shared/identity";
import { useHostSwitch, useSetup, VIEW_QUERY_KEY } from "./data";
import { Button, StylesProvider, Switch, TablerIcon, useCopy, useHelp, useStyles } from "./ui";
import { sameName } from "../shared/names";

const COVERAGE_QUERY_KEY = ["attention-span", "coverage"] as const;
// What's asked of one host, so another's answer is never shown for it. The rest of Settings is GitHub's own.
const MY_ORGS_QUERY_KEY = ["attention-span", "my-orgs", GITHUB_HOST] as const;
const FIELDS_QUERY_KEY = ["attention-span", "issue-fields", GITHUB_HOST] as const;
const PROJECTS_QUERY_KEY = ["attention-span", "projects-access", GITHUB_HOST] as const;
// A caption belongs to the card above it, so it sits closer to that card than to the next heading.
const CAPTION = { marginTop: -24, marginBottom: 16 };

// Settings → Plugins → Attention Span: what applies to every host, then a row per host with what's chosen there: what the
// lists cover and where Next up looks. All of it is saved to config.json [SRC-02, SRC-07, NXT-04].
export function CoverageSettings({ theme, layout }: PluginSurfaceProps) {
  return (
    <StylesProvider theme={theme} compact={layout.compact}>
      <Coverage />
    </StylesProvider>
  );
}

function Coverage() {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const fetchCoverage = useRpc(rpc.getCoverage);
  const save = useRpc(rpc.setCoverage);
  const saveNextUp = useRpc(rpc.setNextUpSources);
  const saveFollow = useRpc(rpc.setFollowThreads);
  const saveOnlyQuestions = useRpc(rpc.setOnlyQuestionsWait);
  const saveFields = useRpc(rpc.setNextUpFields);
  const coverage = useQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => fetchCoverage({}) });
  const [saving, setSaving] = useState(false);
  // Why the last save failed, shown where it was made: at a host, or under General.
  const [error, setError] = useState<{ host: string | null; text: string } | null>(null);
  const setup = useSetup();
  const { switchHost, taps } = useHostSwitch();
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());

  if (!coverage.data)
    return (
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsRow label={coverage.error ? "Couldn't read the settings" : "Loading…"} error={coverage.error ? (coverage.error as Error).message : null} />
        </SettingsCard>
      </SettingsSection>
    );
  const { orgs, repos, nextUp, fields, followThreads, onlyQuestionsWait } = coverage.data;
  // A file that doesn't parse is left for the person who edited it.
  if (coverage.data.error)
    return (
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsRow label="config.json can't be read" hint="Fix the file by hand. Nothing here overwrites it." error={coverage.data.error} />
        </SettingsCard>
      </SettingsSection>
    );

  // Saving refreshes the lists on the daemon; the screen's view is read again before Saving ends, and settings read before
  // it are cancelled, so neither shows what was there before [FRESH-04].
  async function write(host: string | null, next: Partial<ConfigStatus>, send: () => Promise<unknown>) {
    setSaving(true);
    setError(null);
    try {
      await queryClient.cancelQueries({ queryKey: COVERAGE_QUERY_KEY });
      await send();
      queryClient.setQueryData(COVERAGE_QUERY_KEY, { ...coverage.data!, ...next });
      await queryClient.invalidateQueries({ queryKey: VIEW_QUERY_KEY });
      // Other orgs may have other fields.
      if (next.orgs || next.repos || next.nextUp) void queryClient.invalidateQueries({ queryKey: FIELDS_QUERY_KEY });
    } catch (failure) {
      setError({ host, text: `Saving failed: ${(failure as Error).message}` });
    } finally {
      setSaving(false);
    }
  }
  const writeGitHub = (next: Partial<ConfigStatus>, send: () => Promise<unknown>) => write(GITHUB_HOST, next, send);
  const persist = (next: Pick<ConfigStatus, "orgs" | "repos">) => writeGitHub(next, () => save(next));
  const persistNextUp = (next: ConfigStatus["nextUp"]) => writeGitHub({ nextUp: next }, () => saveNextUp(next));
  const flip = (host: string, on: boolean) =>
    void switchHost(host, on).then(
      () => setError((held) => (held?.host === host ? null : held)),
      (failure: Error) => setError({ host, text: `Saving failed: ${failure.message}` }),
    );
  const chosen = nextUp.mine || nextUp.orgs.length > 0 || nextUp.repos.length > 0;

  // What's inside GitHub's row, the only host with something to choose so far.
  const inside = ({ canAdd }: HostRow) => (
    <>
      <Group
        title="Covers"
        caption={orgs.length || repos.length ? `${(setup.data?.hosts.length ?? 0) > 1 ? "From GitHub, " : ""}Attention Span only shows pull requests and issues from the organizations and repositories above.` : "With none chosen, Attention Span shows everything on GitHub that involves you."}
      >
        {orgs.map((org) => (
          <SettingsAction key={`org:${org}`} label={org} actionLabel="Remove" disabled={saving} onPress={() => void persist({ orgs: orgs.filter((other) => other !== org), repos })} />
        ))}
        <AddRow kind="org" existing={orgs} disabled={saving || !canAdd} onAdd={(name) => persist({ orgs: [...orgs, name], repos })} />
        {repos.map((repo) => (
          <SettingsAction key={`repo:${repo}`} label={repo} actionLabel="Remove" disabled={saving} onPress={() => void persist({ orgs, repos: repos.filter((other) => other !== repo) })} />
        ))}
        <AddRow kind="repo" existing={repos} disabled={saving || !canAdd} onAdd={(name) => persist({ orgs, repos: [...repos, name] })} />
      </Group>
      <NextUpSources
        value={nextUp}
        disabled={saving}
        canAdd={canAdd}
        onChange={persistNextUp}
        caption={chosen ? "Next up suggests unclaimed issues from these." : orgs.length || repos.length ? "None chosen: using the orgs and repos above." : "None chosen: using your Paseo projects."}
      />
      <NextUpFields value={fields} disabled={saving} onChange={(role, field) => writeGitHub({ fields: { ...fields, [role]: field } }, () => saveFields({ [role]: field }))} />
    </>
  );

  return (
    <View style={{ gap: 24 }}>
      <View style={{ gap: 8 }}>
        <SettingsSection title="General">
          <SettingsCard>
            <SettingsSwitch
              label="Follow threads I've commented on"
              hint={followThreads ? "Recent replies after your comment on other people's threads show under Answered" : "Only tags bring other people's threads back. Your own issues and PRs show any recent reply"}
              value={followThreads}
              disabled={saving}
              onValueChange={(on) => void write(null, { followThreads: on }, () => saveFollow({ on }))}
            />
            <SettingsSwitch
              label="Only questions wait"
              hint={onlyQuestionsWait ? "Your issues and comments wait on someone only when they ask a question. A tag alone waits on nobody" : "Your issues and comments wait on whoever they tag, and on an answer to any question"}
              value={onlyQuestionsWait}
              disabled={saving}
              onValueChange={(on) => void write(null, { onlyQuestionsWait: on }, () => saveOnlyQuestions({ on }))}
            />
          </SettingsCard>
        </SettingsSection>
        <View style={[CAPTION, { gap: 4 }]}>
          {error?.host === null ? <Text style={styles.danger}>{error.text}</Text> : null}
          {/* Until more moves here, point to the file for the rest. */}
          <Text style={styles.muted}>Settings are not complete yet. Until then, check out your ~/.config/paseo-attention-span/config.json for more options.</Text>
        </View>
      </View>
      <SettingsSection title="Hosts">
        {/* Above the hosts, as a lone one is long. */}
        {setup.data ? uncheckedLines(setup.data).map((line) => <Text key={line} style={styles.muted}>{line}</Text>) : null}
        <SettingsCard>
          {setup.data ? (
            hostRows(withTaps(setup.data.hosts, taps), coverage.data, opened).map((row) => (
              <Host
                key={row.host}
                row={row}
                error={error?.host === row.host ? error.text : null}
                onFold={() => setOpened((before) => new Set(before.has(row.host) ? [...before].filter((host) => host !== row.host) : [...before, row.host]))}
                onSwitch={(on) => flip(row.host, on)}
              >
                {row.open ? inside(row) : null}
              </Host>
            ))
          ) : (
            <SettingsRow label={setup.error ? "Couldn't check your hosts" : "Checking your hosts…"} error={setup.error ? (setup.error as Error).message : null} />
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

// A host: whether I'm signed in and what it covers, its switch, and what's chosen there below. What gets it signed in is
// below its text, so nothing is squeezed on a phone [SRC-07].
function Host({ row, error, onFold, onSwitch, children }: { row: HostRow; error: string | null; onFold: () => void; onSwitch: (on: boolean) => void; children: ReactNode }) {
  const styles = useStyles();
  const getHelp = useHelp();
  const { host, provider, text, help, on, open, folds } = row;
  return (
    <View>
      <View style={[styles.row, { gap: 12, padding: 16, alignItems: help ? "flex-start" : "center" }]}>
        <View style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: styles.c.surface2 }}>
          <TablerIcon name={provider} size={18} color={styles.c.foreground} />
        </View>
        <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start", gap: 4 }}>
          <Text style={styles.text}>{host}</Text>
          <Text style={[styles.muted, help ? { color: styles.c.statusDanger } : null]}>{text}</Text>
          {help ? <View style={{ flexDirection: "row", marginTop: 6 }}><Button label={help.label} variant="calm" onPress={() => getHelp(help)} /></View> : null}
          {error ? <Text style={styles.danger}>{error}</Text> : null}
        </View>
        {folds ? <Button icon={open ? "chevronDown" : "chevronRight"} variant="ghost" accessibilityLabel={`${open ? "Fold" : "Open"} ${host}`} onPress={onFold} /> : null}
        <Switch label={host} value={on} onChange={onSwitch} />
      </View>
      {children ? <View style={styles.compact ? null : { paddingLeft: 26 }}>{children}</View> : null}
    </View>
  );
}

// A host's settings of one kind, in its row of the Hosts card.
function Group({ title, caption, children }: { title: string; caption: string; children: ReactNode }) {
  const styles = useStyles();
  return (
    <View>
      <Text style={[styles.muted, styles.divider, { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 4 }]}>{title}</Text>
      {Children.toArray(children).map((row, at) => (
        <View key={isValidElement(row) ? row.key : at} style={at > 0 ? styles.divider : null}>
          {row}
        </View>
      ))}
      <Text style={[styles.muted, { paddingHorizontal: 16, paddingBottom: 16 }]}>{caption}</Text>
    </View>
  );
}

// Where Next up looks [NXT-04]: my own repos, orgs I belong to, and single repos. Each is its own chip on Next up [NXT-09].
function NextUpSources({ value, disabled, canAdd, onChange, caption }: { value: ConfigStatus["nextUp"]; disabled: boolean; canAdd: boolean; onChange: (next: ConfigStatus["nextUp"]) => Promise<void>; caption: string }) {
  const fetchOrgs = useRpc(rpc.myOrgs);
  const myOrgs = useQuery({ queryKey: MY_ORGS_QUERY_KEY, queryFn: () => fetchOrgs({}), enabled: canAdd });
  const choosable = (myOrgs.data?.orgs ?? []).filter((org) => !value.orgs.some((added) => sameName(added, org)));
  return (
    <Group title="Next up" caption={caption}>
      <SettingsSwitch label="My repos" value={value.mine} disabled={disabled} onValueChange={(mine) => void onChange({ ...value, mine })} />
      {value.orgs.map((org) => (
        <SettingsAction key={`org:${org}`} label={org} actionLabel="Remove" disabled={disabled} onPress={() => void onChange({ ...value, orgs: value.orgs.filter((other) => other !== org) })} />
      ))}
      {value.repos.map((repo) => (
        <SettingsAction key={`repo:${repo}`} label={repo} actionLabel="Remove" disabled={disabled} onPress={() => void onChange({ ...value, repos: value.repos.filter((other) => other !== repo) })} />
      ))}
      {myOrgs.data && myOrgs.data.orgs.length === 0 ? (
        <SettingsRow label="Add an organization" hint="You're not a member of any organizations" />
      ) : (
        <SettingsSelect
          label="Add an organization"
          error={myOrgs.error ? (myOrgs.error as Error).message : null}
          value=""
          options={[{ label: myOrgs.isLoading ? "Loading…" : "Choose…", value: "" }, ...choosable.map((org) => ({ label: org, value: org }))]}
          disabled={disabled || !canAdd || choosable.length === 0}
          onValueChange={(org) => void (org && onChange({ ...value, orgs: [...value.orgs, org] }))}
        />
      )}
      <AddRow kind="repo" placeholder="owner/name" existing={value.repos} disabled={disabled || !canAdd} onAdd={(name) => onChange({ ...value, repos: [...value.repos, name] })} />
    </Group>
  );
}

const ROLE_LABEL: Record<FieldRole, string> = { priority: "Priority", effort: "Effort", scope: "Scope" };
const ROLE_HINT: Record<FieldRole, string> = {
  priority: "Ranks the list, in the field's order",
  effort: "Breaks ties, in the field's order",
  scope: "Adds a filter to Next up",
};

// Which org issue fields rank and filter Next up [NXT-04], picked from the fields its orgs have. Until I pick, a field
// named after the role is used, so an org with Priority and Effort needs no setup.
function NextUpFields({ value, disabled, onChange }: { value: ConfigStatus["fields"]; disabled: boolean; onChange: (role: FieldRole, field: string | null) => Promise<void> }) {
  const fetchFields = useRpc(rpc.issueFields);
  const available = useQuery({ queryKey: FIELDS_QUERY_KEY, queryFn: () => fetchFields({}) });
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
    <Group
      title="Next up fields"
      caption={
        available.data && fields.length === 0
          ? "None of the organizations Next up looks in have issue fields, so it lists issues oldest first."
          : "Org issue fields from the organizations Next up looks in. Values rank in the order the organization lists them."
      }
    >
      {FIELD_ROLES.map((role) => {
        const chosen = current(role);
        // A field no org has any more still shows, so it can be seen and changed.
        const missing = chosen && available.data && !find(chosen) ? [{ label: `${chosen} (not found)`, value: chosen }] : [];
        const hint = !(role in value) && chosen ? `${ROLE_HINT[role]}. Picked by its name` : ROLE_HINT[role];
        return (
          <SettingsSelect
            key={role}
            label={ROLE_LABEL[role]}
            hint={hint}
            error={role === "priority" && available.error ? (available.error as Error).message : null}
            value={chosen ?? ""}
            options={[{ label: none, value: "" }, ...missing, ...fields.map((field) => ({ label: field.name, value: field.name }))]}
            disabled={disabled || !available.data}
            onValueChange={(field) => void onChange(role, field || null)}
          />
        );
      })}
      <ProjectsRow />
    </Group>
  );
}

// Projects need the read:project scope, which gh doesn't ask for by default. Asked again each time Settings opens, so the
// row turns On once it's fixed. How to fix it depends on where gh's token comes from: its own login takes one command; a
// token in GH_TOKEN or GITHUB_TOKEN, which gh reads first, needs that permission on GitHub; anything else, like an org's
// SSO, gets GitHub's own words [NXT-12].
const SCOPE_COMMAND = "gh auth refresh -s read:project";

function ProjectsRow() {
  const styles = useStyles();
  const copy = useCopy();
  const check = useRpc(rpc.projectsAccess);
  const access = useQuery({ queryKey: PROJECTS_QUERY_KEY, queryFn: () => check({}), staleTime: 0 });
  const status = access.data;
  if (status?.state === "missing" && status.token === "gh")
    return <SettingsAction label="Projects" hint={`Needs the read:project scope. Run ${SCOPE_COMMAND} on this host`} actionLabel="Copy command" onPress={() => copy(SCOPE_COMMAND, "Copied the command")} />;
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
    <SettingsRow label="Projects" hint={hint} error={access.error ? (access.error as Error).message : null}>
      <Text style={[styles.text, { color: on ? styles.action : styles.c.foregroundMuted }]}>{on ? "On" : access.isLoading ? "Checking…" : "Off"}</Text>
    </SettingsRow>
  );
}

// Each name is checked on GitHub before it's saved; GitHub's exact name is what's kept.
function AddRow({ kind, placeholder, existing, disabled, onAdd }: { kind: CoverageKind; placeholder?: string; existing: string[]; disabled: boolean; onAdd: (name: string) => Promise<void> }) {
  const styles = useStyles();
  const check = useRpc(rpc.checkCoverage);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const label = kind === "org" ? "Add an organization" : "Add a repository";

  async function add() {
    if (!text.trim()) return;
    setChecking(true);
    setError(null);
    try {
      const result = await check({ kind, name: text });
      if (result.error !== null) return setError(result.error);
      if (existing.some((name) => sameName(name, result.name))) return setError(`${result.name} is already in the list`);
      await onAdd(result.name);
      setText("");
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <SettingsRow label={label} error={error}>
      <View style={[styles.row, { flexShrink: 1 }]}>
        <TextInput
          accessibilityLabel={label}
          value={text}
          onChangeText={(value) => {
            setText(value);
            setError(null);
          }}
          placeholder={placeholder ?? (kind === "org" ? "acme" : "acme/shop")}
          placeholderTextColor={styles.c.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled && !checking}
          onSubmitEditing={() => void add()}
          style={[styles.input, { minWidth: 160, flexShrink: 1 }]}
        />
        <Button label={checking ? "Checking…" : "Add"} variant="calm" disabled={disabled || checking || !text.trim()} onPress={() => void add()} />
      </View>
    </SettingsRow>
  );
}
