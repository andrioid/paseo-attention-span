import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import * as rpc from "../shared/rpc";
import { DEFAULT_FIELD, FIELD_ROLES, type FieldRole } from "../shared/config";
import type { ConfigStatus, CoverageCheck, CoverageKind, IssueField } from "../shared/setup";
import { VIEW_QUERY_KEY } from "./data";
import { Button, StylesProvider, useCopy, useStyles } from "./ui";
import { sameName } from "../shared/names";

const COVERAGE_QUERY_KEY = ["attention-span", "coverage"] as const;
const MY_ORGS_QUERY_KEY = ["attention-span", "my-orgs"] as const;
const FIELDS_QUERY_KEY = ["attention-span", "issue-fields"] as const;
const PROJECTS_QUERY_KEY = ["attention-span", "projects-access"] as const;
// A caption belongs to the card above it, so it sits closer to that card than to the next heading.
const CAPTION = { marginTop: -24, marginBottom: 16 };

// Settings → Plugins → Attention Span: which orgs and repos the lists cover, and where Next up looks,
// saved to config.json [SRC-02, NXT-04].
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
  const saveBitbucket = useRpc(rpc.setBitbucket);
  const saveJira = useRpc(rpc.setJira);
  const coverage = useQuery({ queryKey: COVERAGE_QUERY_KEY, queryFn: () => fetchCoverage({}) });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!coverage.data)
    return (
      <SettingsSection title="Orgs and repos">
        <SettingsCard>
          <SettingsRow label={coverage.error ? "Couldn't read the settings" : "Loading…"} error={coverage.error ? (coverage.error as Error).message : null} />
        </SettingsCard>
      </SettingsSection>
    );
  const { orgs, repos, nextUp, fields, followThreads, onlyQuestionsWait, bitbucket, jira } = coverage.data;
  // A file that doesn't parse is left for the person who edited it.
  if (coverage.data.error)
    return (
      <SettingsSection title="Orgs and repos">
        <SettingsCard>
          <SettingsRow label="config.json can't be read" hint="Fix the file by hand. Nothing here overwrites it." error={coverage.data.error} />
        </SettingsCard>
      </SettingsSection>
    );

  // Saving refreshes the lists on the daemon; the screen's view is read again before Saving ends, and settings read before
  // it are cancelled, so neither shows what was there before [FRESH-04].
  async function write(next: Partial<ConfigStatus>, send: () => Promise<unknown>) {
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
      setError(`Saving failed: ${(failure as Error).message}`);
    } finally {
      setSaving(false);
    }
  }
  const persist = (next: Pick<ConfigStatus, "orgs" | "repos">) => write(next, () => save(next));
  const persistNextUp = (next: ConfigStatus["nextUp"]) => write({ nextUp: next }, () => saveNextUp(next));
  const chosen = nextUp.mine || nextUp.orgs.length > 0 || nextUp.repos.length > 0;

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="Organizations">
        <SettingsCard>
          {orgs.map((org) => (
            <SettingsAction key={org} label={org} actionLabel="Remove" disabled={saving} onPress={() => void persist({ orgs: orgs.filter((other) => other !== org), repos })} />
          ))}
          <AddRow kind="org" existing={orgs} disabled={saving} onAdd={(name) => persist({ orgs: [...orgs, name], repos })} />
        </SettingsCard>
      </SettingsSection>
      <View style={{ gap: 8 }}>
        <SettingsSection title="Repositories">
          <SettingsCard>
            {repos.map((repo) => (
              <SettingsAction key={repo} label={repo} actionLabel="Remove" disabled={saving} onPress={() => void persist({ orgs, repos: repos.filter((other) => other !== repo) })} />
            ))}
            <AddRow kind="repo" existing={repos} disabled={saving} onAdd={(name) => persist({ orgs, repos: [...repos, name] })} />
          </SettingsCard>
        </SettingsSection>
        <Text style={[styles.muted, CAPTION]}>
          {orgs.length || repos.length
            ? "Attention Span only shows pull requests and issues from the organizations and repositories above."
            : "With none chosen, Attention Span shows everything on GitHub that involves you."}
        </Text>
      </View>
      <View style={{ gap: 8 }}>
        <NextUpSources value={nextUp} disabled={saving} onChange={persistNextUp} />
        <Text style={[styles.muted, CAPTION]}>
          {chosen
            ? "Next up suggests unclaimed issues from these."
            : orgs.length || repos.length
              ? "None chosen: using the orgs and repos above."
              : "None chosen: using your Paseo projects."}
        </Text>
      </View>
      <JiraSettings value={jira} disabled={saving} onChange={(next) => write({ jira: { ...jira, ...next } }, () => saveJira(next))} />
      <NextUpFields value={fields} disabled={saving} onChange={(role, field) => write({ fields: { ...fields, [role]: field } }, () => saveFields({ [role]: field }))} />
      <BitbucketSettings value={bitbucket} disabled={saving} onChange={(next) => write({ bitbucket: { ...bitbucket, ...next } }, () => saveBitbucket(next))} />
      <View style={{ gap: 8 }}>
        <SettingsSection title="Replies">
          <SettingsCard>
            <SettingsSwitch
              label="Follow threads I've commented on"
              value={followThreads}
              disabled={saving}
              onValueChange={(on) => void write({ followThreads: on }, () => saveFollow({ on }))}
            />
          </SettingsCard>
        </SettingsSection>
        <Text style={[styles.muted, CAPTION]}>
          {followThreads
            ? "Recent replies after your comment on other people's threads show under Answered."
            : "Only tags bring other people's threads back. Your own issues and PRs show any recent reply."}
        </Text>
      </View>
      <View style={{ gap: 8 }}>
        <SettingsSection title="Waiting">
          <SettingsCard>
            <SettingsSwitch
              label="Only questions wait"
              hint="A comment that tags someone waits on them only if it asks a question"
              value={onlyQuestionsWait}
              disabled={saving}
              onValueChange={(on) => void write({ onlyQuestionsWait: on }, () => saveOnlyQuestions({ on }))}
            />
          </SettingsCard>
        </SettingsSection>
        <Text style={[styles.muted, CAPTION]}>
          {onlyQuestionsWait
            ? "Your issues and comments wait on someone only when they ask a question. Tagging someone without asking waits on nobody."
            : "Your issues and comments wait on whoever they tag, and on an answer to any question, until someone replies."}
        </Text>
      </View>
      <View style={{ gap: 4 }}>
        {error ? <Text style={styles.danger}>{error}</Text> : null}
        {/* Until more moves here, point to the file for the rest. */}
        <Text style={styles.muted}>Settings are not complete yet. Until then, check out your ~/.config/paseo-attention-span/config.json for more options.</Text>
      </View>
    </View>
  );
}

// Where Next up looks [NXT-04]: my own repos, orgs I belong to, and single repos. Each is its own chip on Next up [NXT-09].
function NextUpSources({ value, disabled, onChange }: { value: ConfigStatus["nextUp"]; disabled: boolean; onChange: (next: ConfigStatus["nextUp"]) => Promise<void> }) {
  const fetchOrgs = useRpc(rpc.myOrgs);
  const myOrgs = useQuery({ queryKey: MY_ORGS_QUERY_KEY, queryFn: () => fetchOrgs({}) });
  const choosable = (myOrgs.data?.orgs ?? []).filter((org) => !value.orgs.some((added) => sameName(added, org)));
  return (
    <SettingsSection title="Next up">
      <SettingsCard>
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
            disabled={disabled || choosable.length === 0}
            onValueChange={(org) => void (org && onChange({ ...value, orgs: [...value.orgs, org] }))}
          />
        )}
        <AddRow kind="repo" placeholder="owner/name" existing={value.repos} disabled={disabled} onAdd={(name) => onChange({ ...value, repos: [...value.repos, name] })} />
      </SettingsCard>
    </SettingsSection>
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
  const styles = useStyles();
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
    <View style={{ gap: 8 }}>
      <SettingsSection title="Next up fields">
        <SettingsCard>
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
        </SettingsCard>
      </SettingsSection>
      <Text style={[styles.muted, CAPTION]}>
        {available.data && fields.length === 0
          ? "None of the organizations Next up looks in have issue fields, so it lists issues oldest first."
          : "Org issue fields from the organizations Next up looks in. Values rank in the order the organization lists them."}
      </Text>
    </View>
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

// Bitbucket Cloud, read through the host's bkt login: read-only, and no credential kept here [SRC-03, SEC-02, SAFE-02].
const LOGIN_COMMAND = "bkt auth login https://bitbucket.org";
const BITBUCKET_QUERY_KEY = ["attention-span", "bitbucket-status"] as const;

function BitbucketSettings({ value, disabled, onChange }: { value: ConfigStatus["bitbucket"]; disabled: boolean; onChange: (next: Partial<ConfigStatus["bitbucket"]>) => Promise<void> }) {
  const styles = useStyles();
  const copy = useCopy();
  const fetchStatus = useRpc(rpc.bitbucketStatus);
  const checkRepo = useRpc(rpc.checkBitbucketRepo);
  const status = useQuery({ queryKey: BITBUCKET_QUERY_KEY, queryFn: () => fetchStatus({}), staleTime: 0, enabled: value.enabled });
  const signedIn = status.data?.user;
  const hint = !value.enabled
    ? "Shows the pull requests you opened, and those asking for your review, beside GitHub's. Read-only; uses the login of the bkt CLI on this host"
    : status.isLoading
      ? "Checking bkt…"
      : signedIn
        ? `Signed in as ${signedIn}${status.data?.workspace ? ` · workspace ${status.data.workspace}` : ""}. Refreshes with the other lists`
        : status.data && !status.data.found
          ? "The bkt CLI isn't on this host's PATH"
          : `bkt isn't signed in${status.data?.error ? `: ${status.data.error}` : ""}`;
  return (
    <View style={{ gap: 8 }}>
      <SettingsSection title="Bitbucket Cloud">
        <SettingsCard>
          <SettingsSwitch label="Show Bitbucket pull requests" hint={hint} value={value.enabled} disabled={disabled} onValueChange={(enabled) => void onChange({ enabled })} />
          {value.enabled && status.data && !signedIn && status.data.found ? (
            <SettingsAction label="Sign in" hint={`Run ${LOGIN_COMMAND} on this host, with an API token that has the read:pullrequest:bitbucket, read:repository:bitbucket and read:user:bitbucket scopes`} actionLabel="Copy command" onPress={() => copy(LOGIN_COMMAND, "Copied the command")} />
          ) : null}
          {value.enabled
            ? value.workspaces.map((workspace) => (
                <SettingsAction key={workspace} label={`Workspace ${workspace}`} actionLabel="Remove" disabled={disabled} onPress={() => void onChange({ workspaces: value.workspaces.filter((other) => other !== workspace) })} />
              ))
            : null}
          {value.enabled ? (
            <AddRow
              kind="org"
              label="Add a workspace"
              placeholder={status.data?.workspace ?? "acme"}
              existing={value.workspaces}
              disabled={disabled}
              lookUp={(name) => (name.includes("/") ? Promise.resolve({ name: null, error: "Use the workspace's name, like acme" }) : checkRepo({ name }))}
              onAdd={(name) => onChange({ workspaces: [...value.workspaces, name] })}
            />
          ) : null}
          {value.enabled
            ? value.repos.map((repo) => (
                <SettingsAction key={repo} label={repo} actionLabel="Remove" disabled={disabled} onPress={() => void onChange({ repos: value.repos.filter((other) => other !== repo) })} />
              ))
            : null}
          {value.enabled ? (
            <AddRow
              kind="repo"
              label="Always ask this repository for review requests"
              placeholder="acme/shop"
              existing={value.repos}
              disabled={disabled}
              lookUp={(name) => checkRepo({ name })}
              onAdd={(name) => onChange({ repos: [...value.repos, name] })}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {value.enabled ? (
        <Text style={[styles.muted, CAPTION]}>
          {value.workspaces.length ? "Pull requests from these workspaces." : "With none added, the workspace of bkt's active context."} Review requests are asked of your Paseo projects' repositories, the recently active ones in these workspaces, and any added here.
        </Text>
      ) : null}
    </View>
  );
}

// Jira Cloud for Next up, read through the host's twg login; no credential kept here [SRC-04, SEC-02].
const TWG_LOGIN_COMMAND = "twg login";
const JIRA_QUERY_KEY = ["attention-span", "jira-status"] as const;

function JiraSettings({ value, disabled, onChange }: { value: ConfigStatus["jira"]; disabled: boolean; onChange: (next: Partial<ConfigStatus["jira"]>) => Promise<void> }) {
  const styles = useStyles();
  const copy = useCopy();
  const fetchStatus = useRpc(rpc.jiraStatus);
  const checkProject = useRpc(rpc.checkJiraProject);
  const status = useQuery({ queryKey: JIRA_QUERY_KEY, queryFn: () => fetchStatus({}), staleTime: 0, enabled: value.enabled });
  const site = status.data?.site;
  const hint = !value.enabled
    ? "Adds Jira issues assigned to you, or to nobody, in the projects you add here. Claim assigns you on Jira; uses the login of the twg CLI on this host"
    : status.isLoading
      ? "Checking twg…"
      : site
        ? `Reading ${site}. Refreshes with the other lists`
        : status.data && !status.data.found
          ? "The twg CLI isn't on this host's PATH"
          : `twg can't read Jira${status.data?.error ? `: ${status.data.error}` : ""}`;
  return (
    <View style={{ gap: 8 }}>
      <SettingsSection title="Jira">
        <SettingsCard>
          <SettingsSwitch label="Show Jira issues in Next up" hint={hint} value={value.enabled} disabled={disabled} onValueChange={(enabled) => void onChange({ enabled })} />
          {value.enabled && status.data && !site && status.data.found ? (
            <SettingsAction label="Sign in" hint={`Run ${TWG_LOGIN_COMMAND} on this host`} actionLabel="Copy command" onPress={() => copy(TWG_LOGIN_COMMAND, "Copied the command")} />
          ) : null}
          {value.enabled
            ? value.projects.map((project) => (
                <SettingsAction key={project} label={`Project ${project}`} actionLabel="Remove" disabled={disabled} onPress={() => void onChange({ projects: value.projects.filter((other) => other !== project) })} />
              ))
            : null}
          {value.enabled ? (
            <AddRow kind="org" label="Add a project" placeholder="PROJ" existing={value.projects} disabled={disabled} lookUp={(name) => checkProject({ name })} onAdd={(name) => onChange({ projects: [...value.projects, name] })} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {value.enabled ? (
        <Text style={[styles.muted, CAPTION]}>
          {value.projects.length ? "Next up lists these projects' open issues assigned to you or to nobody." : "Add a project by its key to see its issues in Next up."} Starting one asks once which repository holds its code.
        </Text>
      ) : null}
    </View>
  );
}

// Each name is checked on GitHub before it's saved; GitHub's exact name is what's kept.
function AddRow({
  kind,
  placeholder,
  existing,
  disabled,
  onAdd,
  label: given,
  lookUp,
}: {
  kind: CoverageKind;
  placeholder?: string;
  existing: string[];
  disabled: boolean;
  onAdd: (name: string) => Promise<void>;
  // For something other than GitHub: its own words, and how its names are checked.
  label?: string;
  lookUp?: (name: string) => Promise<CoverageCheck>;
}) {
  const styles = useStyles();
  const checkGitHub = useRpc(rpc.checkCoverage);
  const check = lookUp ?? ((name: string) => checkGitHub({ kind, name }));
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const label = given ?? (kind === "org" ? "Add an organization" : "Add a repository");

  async function add() {
    if (!text.trim()) return;
    setChecking(true);
    setError(null);
    try {
      const result = await check(text);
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
