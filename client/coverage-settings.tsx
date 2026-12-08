import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Children, isValidElement, type ReactNode, useState } from "react";
import { Text, View } from "react-native";
import * as rpc from "../shared/rpc";
import { DEFAULT_FIELD, FIELD_ROLES, type FieldRole } from "../shared/config";
import type { Chosen, ConfigStatus, CoverageKind, IssueField } from "../shared/setup";
import { namedProfile, type ProfileRole, roleUses } from "../shared/providers";
import { chosenAt, type HostRow, hostRows, uncheckedLines } from "../shared/hosts";
import { useHostSwitch, useSetup } from "./data";
import { useCalls } from "./calls";
import { type At, checkedName, COVERAGE_QUERY_KEY, fieldsKey, SAVING_RPCS, settingsSaving } from "./settings-save";
import { Button, StylesProvider, Switch, TablerIcon, useCopy, useHelp, useStyles } from "./ui";
import { sameName } from "../shared/names";
import { hostName, SYSTEMS } from "../shared/systems";

// What's asked of one host, so another's answer is never shown for it.
const myOrgsKey = (host: string) => ["attention-span", "my-orgs", host] as const;
const projectsKey = (host: string) => ["attention-span", "projects-access", host] as const;
const AGENT_CHOICES_KEY = ["attention-span", "agent-choices"] as const;
// A caption belongs to the card above it, so it sits closer to that card than to the next heading.
const CAPTION = { marginTop: -24, marginBottom: 16 };

// Settings → Plugins → Attention Span: what applies to every host, then a row per host with what's chosen there: what the
// lists cover there and where Next up looks, and the agent profile sessions use. All of it is saved to config.json
// [SRC-02, SRC-07, NXT-04, SES-01].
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
  const calls = useCalls(SAVING_RPCS);
  const save = settingsSaving(queryClient, () => calls);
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
          <SettingsRow label={coverage.error ? "Couldn't read the settings" : "Loading…"} error={coverage.error ? coverage.error.message : null} />
        </SettingsCard>
      </SettingsSection>
    );
  const { followThreads, onlyQuestionsWait } = coverage.data;
  // A file that doesn't parse is left for the person who edited it.
  if (coverage.data.error)
    return (
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsRow label="config.json can't be read" hint="Fix the file by hand. Nothing here overwrites it." error={coverage.data.error} />
        </SettingsCard>
      </SettingsSection>
    );

  // Busy while saving, and why it failed, shown where it was made: at a host, or under General.
  async function run(host: string | null, work: () => Promise<unknown>) {
    setSaving(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError({ host, text: `Saving failed: ${(failure as Error).message}` });
    } finally {
      setSaving(false);
    }
  }
  const flip = (host: string, on: boolean) =>
    void switchHost(host, on).then(
      () => setError((held) => (held?.host === host ? null : held)),
      (failure: Error) => setError({ host, text: `Saving failed: ${failure.message}` }),
    );
  // What's inside a host's row, saved as that host's.
  const inside = ({ host, provider, canAdd }: HostRow) => {
    const chosen = chosenAt({ provider, covers: true }, coverage.data) as Chosen;
    const { orgs, repos, nextUp, fields } = chosen;
    const system = SYSTEMS[provider];
    const { covers } = system;
    const name = hostName(host, provider);
    const several = (setup.data?.hosts.length ?? 0) > 1;
    const edit = save.at({ host, provider });
    const does = (work: (edit: Edit) => Promise<unknown>) => run(host, () => work(edit));
    // Only what's assigned to me shows, so all that's chosen is where Next up suggests from.
    if (system.shows === "assigned") {
      const { repos: projects } = nextUp;
      return (
        <Group
          title="Next up"
          caption={`Issues assigned to you are there from every project. ${projects.length ? "Unclaimed ones are suggested from these." : "Add a project to be suggested its unclaimed ones too."}`}
        >
          {projects.map((key) => (
            <SettingsAction key={key} label={key} actionLabel="Remove" disabled={saving} onPress={() => void does((at) => at.removeNextUpRepo(key))} />
          ))}
          <AddRow at={{ host, provider }} kind="repo" existing={projects} disabled={saving || !canAdd} onAdd={(key) => does((at) => at.addNextUpRepo(key))} />
        </Group>
      );
    }
    const { issues } = system;
    // A one-host system needn't be named where it's the only host.
    const from = system.site && !several ? "" : `From ${name}, `;
    const nests = system.nested ? ` A ${covers.org} has its sub${covers.orgs} in it.` : "";
    const only = `${from}Attention Span only shows ${system.changes}${issues ? " and issues" : ""} from the ${covers.orgs} and ${covers.repos} above.${nests}`;
    return (
      <>
        <Group title="Covers" caption={orgs.length || repos.length ? only : `With none chosen, Attention Span shows everything on ${name} that involves you.`}>
          {orgs.map((org) => (
            <SettingsAction key={`org:${org}`} label={org} actionLabel="Remove" disabled={saving} onPress={() => void does((at) => at.removeOrg(org))} />
          ))}
          <AddRow at={{ host, provider }} kind="org" existing={orgs} disabled={saving || !canAdd} onAdd={(name) => does((at) => at.addOrg(name))} />
          {repos.map((repo) => (
            <SettingsAction key={`repo:${repo}`} label={repo} actionLabel="Remove" disabled={saving} onPress={() => void does((at) => at.removeRepo(repo))} />
          ))}
          <AddRow at={{ host, provider }} kind="repo" existing={repos} disabled={saving || !canAdd} onAdd={(name) => does((at) => at.addRepo(name))} />
        </Group>
        {issues ? (
          <>
            <NextUpSources
              at={{ host, provider }}
              value={nextUp}
              disabled={saving}
              canAdd={canAdd}
              does={does}
              caption={
                nextUp.mine || nextUp.orgs.length || nextUp.repos.length
                  ? "Next up suggests unclaimed issues from these."
                  : orgs.length || repos.length
                    ? `None chosen: using the ${covers.both} above.`
                    : `None chosen: using your Paseo projects${system.site ? "" : ` on ${host}`}.`
              }
            />
            <NextUpFields at={{ host, provider }} value={fields} disabled={saving} onChange={(role, field) => does((at) => at.field(role, field))} />
          </>
        ) : null}
      </>
    );
  };

  return (
    <View style={{ gap: 24 }}>
      <View style={{ gap: 8 }}>
        <SettingsSection title="General">
          <SettingsCard>
            <SettingsSwitch
              label="Follow threads I've commented on"
              hint={
                followThreads
                  ? "Recent replies after your comment on other people's threads show under Answered"
                  : "Only tags bring other people's threads back. Your own issues and PRs show any recent reply"
              }
              value={followThreads}
              disabled={saving}
              onValueChange={(on) => void run(null, () => save.followThreads(on))}
            />
            <SettingsSwitch
              label="Only questions wait"
              hint={
                onlyQuestionsWait
                  ? "Your issues and comments wait on someone only when they ask a question. A tag alone waits on nobody"
                  : "Your issues and comments wait on whoever they tag, and on an answer to any question"
              }
              value={onlyQuestionsWait}
              disabled={saving}
              onValueChange={(on) => void run(null, () => save.onlyQuestionsWait(on))}
            />
          </SettingsCard>
        </SettingsSection>
        <View style={[CAPTION, { gap: 4 }]}>
          {error?.host === null ? <Text style={styles.danger}>{error.text}</Text> : null}
          {/* Until more moves here, point to the file for the rest. */}
          <Text style={styles.muted}>Settings are not complete yet. Until then, check out your ~/.config/paseo-attention-span/config.json for more options.</Text>
        </View>
      </View>
      <SessionProfiles chosen={coverage.data.profiles} disabled={saving} onChange={(role, profileId) => void run(null, () => save.profile(role, profileId))} />
      <SettingsSection title="Hosts">
        {/* Above the hosts, as a lone one is long. */}
        {setup.data
          ? uncheckedLines(setup.data).map((line) => (
              <Text key={line} style={styles.muted}>
                {line}
              </Text>
            ))
          : null}
        <SettingsCard>
          {setup.data ? (
            hostRows(setup.data.hosts, coverage.data, opened, taps).map((row) => (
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
            <SettingsRow label={setup.error ? "Couldn't check your hosts" : "Checking your hosts…"} error={setup.error ? setup.error.message : null} />
          )}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

// Which agent profile sessions use: one picker for every session, named Paseo default when none is picked, with what that
// is now in its hint; and, switched on, another for reviews. A profile that's gone is still shown, so it can be changed
// [SES-01, SES-06].
function SessionProfiles({ chosen, disabled, onChange }: { chosen: ConfigStatus["profiles"]; disabled: boolean; onChange: (role: ProfileRole, profileId: string | null) => void }) {
  const fetchChoices = useRpc(rpc.agentChoices);
  const choices = useQuery({ queryKey: AGENT_CHOICES_KEY, queryFn: () => fetchChoices({}), staleTime: 0 });
  // On while a reviews profile is saved, so a save that failed to remove it still shows it; switched on, it waits for one to
  // be picked.
  const [switchedOn, setSwitchedOn] = useState(false);
  const reviewsOwn = switchedOn || !!chosen.review;
  const loaded = choices.data;
  const picker = (role: ProfileRole, label: string, none: string, hint?: string) => {
    const named = chosen[role];
    const profile = loaded && namedProfile(loaded.profiles, named);
    const { uses, gone } = loaded ? roleUses(loaded, chosen, role) : { uses: "", gone: null };
    return (
      <SettingsSelect
        key={role}
        label={label}
        hint={gone ? `${gone} is no longer a Paseo profile, so these use ${uses}` : hint}
        error={role === "default" && choices.error ? choices.error.message : null}
        value={profile ? profile.id : (named ?? "")}
        options={[
          { label: loaded ? none : "Loading…", value: "" },
          ...(gone ? [{ label: `${gone} (gone)`, value: gone }] : []),
          ...(loaded?.profiles ?? []).map(({ id, name }) => ({ label: name, value: id })),
        ]}
        disabled={disabled || !loaded}
        onValueChange={(profileId) => onChange(role, profileId || null)}
      />
    );
  };
  const everyHint =
    loaded && !namedProfile(loaded.profiles, chosen.default) ? (loaded.paseoAgent ? `Paseo default is ${loaded.paseoAgent} now` : "No agent provider is ready on this host") : undefined;
  // Without a profile of their own, reviews use the Agent profile's, named as it is now [SES-06].
  const reviewsHint = loaded && !namedProfile(loaded.profiles, chosen.review) ? `Uses ${roleUses(loaded, chosen, "review").uses}, like other sessions` : undefined;
  return (
    <SettingsSection title="Sessions">
      <SettingsCard>
        {picker("default", "Agent profile", "Paseo default", everyHint)}
        <SettingsSwitch
          label="Another for reviews"
          value={reviewsOwn}
          disabled={disabled}
          onValueChange={(on) => {
            setSwitchedOn(on);
            if (!on && chosen.review) onChange("review", null);
          }}
        />
        {reviewsOwn ? picker("review", "Reviews", "Same as Agent profile", reviewsHint) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

// A host: whether I'm signed in and what it covers, its switch, and what's chosen there below. What gets it signed in is
// below its text, so nothing is squeezed on a phone [SRC-07].
function Host({ row, error, onFold, onSwitch, children }: { row: HostRow; error: string | null; onFold: () => void; onSwitch: (on: boolean) => void; children: ReactNode }) {
  const styles = useStyles();
  const getHelp = useHelp();
  const { host, provider, text, help, on, busy, open, folds } = row;
  return (
    <View>
      <View style={[styles.row, { gap: 12, padding: 16, alignItems: help ? "flex-start" : "center" }]}>
        <View style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: styles.c.surface2 }}>
          <TablerIcon name={provider} size={18} color={styles.c.foreground} />
        </View>
        <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start", gap: 4 }}>
          <Text style={styles.text}>{host}</Text>
          <Text style={[styles.muted, help ? { color: styles.c.statusDanger } : null]}>{text}</Text>
          {help ? (
            <View style={{ flexDirection: "row", marginTop: 6 }}>
              <Button label={help.label} variant="calm" onPress={() => getHelp(help)} />
            </View>
          ) : null}
          {error ? <Text style={styles.danger}>{error}</Text> : null}
        </View>
        {folds ? <Button icon={open ? "chevronDown" : "chevronRight"} variant="ghost" accessibilityLabel={`${open ? "Fold" : "Open"} ${host}`} onPress={onFold} /> : null}
        <Switch label={host} value={on} busy={busy} onChange={onSwitch} />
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
function NextUpSources({
  at: { host, provider },
  value,
  disabled,
  canAdd,
  does,
  caption,
}: {
  at: At;
  value: Chosen["nextUp"];
  disabled: boolean;
  canAdd: boolean;
  does: (work: (edit: Edit) => Promise<unknown>) => Promise<void>;
  caption: string;
}) {
  const fetchOrgs = useRpc(rpc.myOrgs);
  const myOrgs = useQuery({ queryKey: myOrgsKey(host), queryFn: () => fetchOrgs({ host }), enabled: canAdd });
  const { covers, example } = SYSTEMS[provider];
  const { anOrg, orgs, mine } = covers;
  const choosable = (myOrgs.data?.orgs ?? []).filter((org) => !value.orgs.some((added) => sameName(added, org)));
  return (
    <Group title="Next up" caption={caption}>
      <SettingsSwitch label={mine} value={value.mine} disabled={disabled || (!canAdd && !value.mine)} onValueChange={(mine) => void does((at) => at.nextUpMine(mine))} />
      {value.orgs.map((org) => (
        <SettingsAction key={`org:${org}`} label={org} actionLabel="Remove" disabled={disabled} onPress={() => void does((at) => at.removeNextUpOrg(org))} />
      ))}
      {value.repos.map((repo) => (
        <SettingsAction key={`repo:${repo}`} label={repo} actionLabel="Remove" disabled={disabled} onPress={() => void does((at) => at.removeNextUpRepo(repo))} />
      ))}
      {myOrgs.data && myOrgs.data.orgs.length === 0 ? (
        <SettingsRow label={`Add ${anOrg}`} hint={`You're not a member of any ${orgs}`} />
      ) : (
        <SettingsSelect
          label={`Add ${anOrg}`}
          error={myOrgs.error ? myOrgs.error.message : null}
          value=""
          options={[{ label: myOrgs.isLoading ? "Loading…" : "Choose…", value: "" }, ...choosable.map((org) => ({ label: org, value: org }))]}
          disabled={disabled || !canAdd || choosable.length === 0}
          onValueChange={(org) => void (org && does((at) => at.addNextUpOrg(org)))}
        />
      )}
      <AddRow at={{ host, provider }} kind="repo" placeholder={example.source} existing={value.repos} disabled={disabled || !canAdd} onAdd={(name) => does((at) => at.addNextUpRepo(name))} />
    </Group>
  );
}

// What can be saved at a host.
type Edit = ReturnType<ReturnType<typeof settingsSaving>["at"]>;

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
function NextUpFields({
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
    <Group
      title={byFields ? "Next up fields" : "Next up label scopes"}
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
    </Group>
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

// Each name is checked on its host before it's saved; the exact name it has there is what's kept.
function AddRow({
  at: { host, provider },
  kind,
  placeholder,
  existing,
  disabled,
  onAdd,
}: {
  at: At;
  kind: CoverageKind;
  placeholder?: string;
  existing: string[];
  disabled: boolean;
  onAdd: (name: string) => Promise<void>;
}) {
  const styles = useStyles();
  const checkCoverage = useRpc(rpc.checkCoverage);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const { covers, example } = SYSTEMS[provider];
  const { anOrg, aRepo } = covers;
  const label = `Add ${kind === "org" ? anOrg : aRepo}`;

  async function add() {
    if (!text.trim()) return;
    setChecking(true);
    setError(null);
    try {
      const result = await checkedName({ checkCoverage }, { host, provider }, kind, text, existing);
      if ("error" in result) return setError(result.error);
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
          placeholder={placeholder ?? example[kind]}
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
