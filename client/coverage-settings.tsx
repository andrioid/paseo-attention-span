import { display } from "./preferences";
import { useSettings, type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import * as rpc from "../shared/rpc";
import type { ConfigStatus } from "../shared/setup";
import { namedProfile, type ProfileRole, roleUses } from "../shared/providers";
import { type HostRow, hostRows, uncheckedLines } from "../shared/hosts";
import { useHostSwitch, useSetup } from "./data";
import { useCalls } from "./calls";
import { COVERAGE_QUERY_KEY, SAVING_RPCS, settingsSaving } from "./settings-save";
import { ViewPlaces } from "./places";
import { AddPage, type Does, HostPage, hostsOn, SourceList, SourcePage, type SourcesPage } from "./source-settings";
import { Button, StylesProvider, Switch, TablerIcon, Toggle, useHelp, useStyles } from "./ui";

const AGENT_CHOICES_KEY = ["attention-span", "agent-choices"] as const;

type Tab = "sources" | "general" | "accounts";
const TABS: { tab: Tab; label: string }[] = [
  { tab: "sources", label: "Sources" },
  { tab: "general", label: "General" },
  { tab: "accounts", label: "Accounts" },
];

// Settings → Plugins → Attention Span, in three tabs: Sources, each place my work comes from once, with what it shows, Next
// up and its code; General, my own preferences; Accounts, the tools it reads each host through. A broken connection is
// above them all, and nothing is while everything works. All of it is saved to config.json [SET-02, SET-03, SRC-02, SRC-07,
// NXT-04, NXT-16, SES-01, SES-07].
export function CoverageSettings({ theme, layout }: PluginSurfaceProps) {
  return (
    <StylesProvider theme={theme} compact={layout.compact}>
      <ViewPlaces>
        <NavigationSettings />
        <Coverage />
      </ViewPlaces>
    </StylesProvider>
  );
}

function NavigationSettings() {
  const prefs = useSettings(display);
  return (
    <SettingsSection title="Navigation">
      <SettingsCard>
        <SettingsRow label="Attention sidebar" hint="Choose Attention Span or Default in Settings → Sidebar → Sidebar view." />
        {prefs.status === "ready" ? (
          <SettingsSwitch
            label="Show Attention chat footer"
            value={prefs.values.footer}
            disabled={prefs.saving}
            onValueChange={(footer) => void prefs.save({ ...prefs.values, footer }, prefs.revision)}
          />
        ) : null}
        {prefs.saveError || prefs.status === "error" || prefs.status === "invalid" ? <SettingsRow label="Couldn’t load or save display settings" /> : null}
      </SettingsCard>
    </SettingsSection>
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
  // Why the last save failed, shown where it was made: at a host, or in General.
  const [error, setError] = useState<{ host: string | null; text: string } | null>(null);
  const setup = useSetup();
  const { switchHost, taps } = useHostSwitch();
  const [tab, setTab] = useState<Tab>("sources");
  const [page, setPage] = useState<SourcesPage>(null);

  if (!coverage.data)
    return (
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsRow label={coverage.error ? "Couldn't read the settings" : "Loading…"} error={coverage.error ? coverage.error.message : null} />
        </SettingsCard>
      </SettingsSection>
    );
  const config = coverage.data;
  const { followThreads, onlyQuestionsWait } = config;
  // A file that doesn't parse is left for the person who edited it.
  if (config.error)
    return (
      <SettingsSection title="General">
        <SettingsCard>
          <SettingsRow label="config.json can't be read" hint="Fix the file by hand. Nothing here overwrites it." error={config.error} />
        </SettingsCard>
      </SettingsSection>
    );

  // Busy while saving, and why it failed, shown where it was made: at a host, or in General.
  const does: Does = async (host, work) => {
    setSaving(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError({ host, text: `Saving failed: ${(failure as Error).message}` });
    } finally {
      setSaving(false);
    }
  };
  const flip = (host: string, on: boolean) =>
    void switchHost(host, on).then(
      () => setError((held) => (held?.host === host ? null : held)),
      (failure: Error) => setError({ host, text: `Saving failed: ${failure.message}` }),
    );
  const hosts = setup.data?.hosts ?? [];
  const rows = setup.data ? hostRows(hosts, config, new Set(), taps) : [];
  // Only a connection that's on and broken needs me [SET-03].
  const broken = rows.filter((row) => row.on && row.help);
  const errorAt = (host: string) => (error?.host === host ? error.text : null);
  const of = page ? hosts.find(({ host }) => host === page.host) : undefined;
  const row = page ? rows.find(({ host }) => host === page.host) : undefined;
  const back = () => setPage(null);
  const shared = { row, config, save, saving, does, onBack: back };

  return (
    <View style={{ gap: 24, paddingBottom: 24 }}>
      {broken.length ? <NeedsYou rows={broken} checking={setup.isFetching} onCheck={() => void setup.refetch()} /> : null}
      <View style={[styles.row, { gap: 6 }]} accessibilityRole="tablist">
        {TABS.map(({ tab: one, label }) => (
          <Toggle key={one} label={label} active={tab === one} onPress={() => (setTab(one), setPage(null))} />
        ))}
      </View>
      {tab === "general" ? (
        <View style={{ gap: 24 }}>
          <SettingsSection title="Attention">
            <SettingsCard>
              <SettingsSwitch
                label="Show replies on threads I've commented on"
                hint={followThreads ? "Recent replies after your comment on other people's threads show under Answered" : "Only tags bring other people's threads back"}
                value={followThreads}
                disabled={saving}
                onValueChange={(on) => void does(null, () => save.followThreads(on))}
              />
              <SettingsSwitch
                label="Only questions count as waiting"
                hint={onlyQuestionsWait ? "A tag alone waits on nobody" : "Your issues and comments wait on whoever they tag, and on an answer to any question"}
                value={onlyQuestionsWait}
                disabled={saving}
                onValueChange={(on) => void does(null, () => save.onlyQuestionsWait(on))}
              />
            </SettingsCard>
          </SettingsSection>
          <SessionProfiles chosen={config.profiles} disabled={saving} onChange={(role, profileId) => void does(null, () => save.profile(role, profileId))} />
          {error?.host === null ? <Text style={styles.danger}>{error.text}</Text> : null}
          <Text style={styles.muted}>More options in ~/.config/paseo-attention-span/config.json</Text>
        </View>
      ) : tab === "accounts" ? (
        <SettingsSection title="Accounts">
          {setup.data
            ? uncheckedLines(setup.data).map((line) => (
                <Text key={line} style={styles.muted}>
                  {line}
                </Text>
              ))
            : null}
          <SettingsCard>
            {setup.data ? (
              rows.map((one) => <Account key={one.host} row={one} error={errorAt(one.host)} onSwitch={(on) => flip(one.host, on)} />)
            ) : (
              <SettingsRow label={setup.error ? "Couldn't check your hosts" : "Checking your hosts…"} error={setup.error ? setup.error.message : null} />
            )}
          </SettingsCard>
          <Text style={styles.muted}>Switching off an account keeps its settings and stops fetching its work.</Text>
        </SettingsSection>
      ) : page && of ? (
        page.kind === "source" ? (
          <SourcePage {...shared} of={of} hosts={hostsOn(hosts)} page={page} error={errorAt(of.host)} />
        ) : page.kind === "host" ? (
          <HostPage {...shared} of={of} error={errorAt(of.host)} />
        ) : (
          <AddPage {...shared} of={of} error={errorAt(of.host)} onAdded={setPage} />
        )
      ) : setup.data ? (
        <SourceList hosts={hosts} config={config} onOpen={setPage} />
      ) : (
        <SettingsCard>
          <SettingsRow label={setup.error ? "Couldn't check your hosts" : "Checking your hosts…"} error={setup.error ? setup.error.message : null} />
        </SettingsCard>
      )}
    </View>
  );
}

// A connection that's on and broken, and how to fix it, above every tab until it works [SET-03, SRC-07].
function NeedsYou({ rows, checking, onCheck }: { rows: HostRow[]; checking: boolean; onCheck: () => void }) {
  const styles = useStyles();
  const getHelp = useHelp();
  return (
    <SettingsSection title="Needs you">
      <SettingsCard>
        {rows.map(({ host, account, fix, help }) => (
          <View key={host} style={[styles.divider, { gap: 6, padding: 16, alignItems: "flex-start" }]}>
            <Text style={styles.text}>{`${account} · ${host}`}</Text>
            {fix ? <Text style={styles.muted}>{fix}</Text> : null}
            <View style={[styles.wrap, { marginTop: 4 }]}>
              {help ? <Button label={help.label} variant="calm" onPress={() => getHelp(help)} /> : null}
              <Button label={checking ? "Checking…" : "Check again"} variant="ghost" disabled={checking} onPress={onCheck} />
            </View>
          </View>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

// Which agent profile sessions use: one picker for every session, named Paseo default when none is picked, with what that
// is now in its hint; and one for reviews, the same unless picked. A profile that's gone is still shown, so it can be changed
// [SES-01, SES-06].
function SessionProfiles({ chosen, disabled, onChange }: { chosen: ConfigStatus["profiles"]; disabled: boolean; onChange: (role: ProfileRole, profileId: string | null) => void }) {
  const fetchChoices = useRpc(rpc.agentChoices);
  const choices = useQuery({ queryKey: AGENT_CHOICES_KEY, queryFn: () => fetchChoices({}), staleTime: 0 });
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
  // What each picker's empty choice is now, whatever is picked, so it's known before it's chosen [SES-06].
  const everyHint = loaded && (loaded.paseoAgent ? `Paseo default is ${loaded.paseoAgent} now` : "No agent provider is ready on this host, so Paseo default can't start");
  const reviewsHint = loaded && `Same as Agent profile is ${roleUses(loaded, chosen, "default").uses} now`;
  return (
    <SettingsSection title="Sessions">
      <SettingsCard>
        {picker("default", "Agent profile", "Paseo default", everyHint)}
        {picker("review", "Review profile", "Same as agent profile", reviewsHint)}
      </SettingsCard>
    </SettingsSection>
  );
}

// An account: the host, who it's signed in as through which tool, and its switch. What gets it signed in is below its text,
// so nothing is squeezed on a phone [SET-02, SRC-07].
function Account({ row, error, onSwitch }: { row: HostRow; error: string | null; onSwitch: (on: boolean) => void }) {
  const styles = useStyles();
  const getHelp = useHelp();
  const { host, provider, account, help, on, busy } = row;
  return (
    <View>
      <View style={[styles.row, { gap: 12, padding: 16, alignItems: help ? "flex-start" : "center" }]}>
        <View style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: styles.c.surface2 }}>
          <TablerIcon name={provider} size={18} color={styles.c.foreground} />
        </View>
        <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start", gap: 4 }}>
          <Text style={styles.text}>{host}</Text>
          <Text style={[styles.muted, help ? { color: styles.c.statusDanger } : null]}>{account}</Text>
          {help ? (
            <View style={{ flexDirection: "row", marginTop: 6 }}>
              <Button label={help.label} variant="calm" onPress={() => getHelp(help)} />
            </View>
          ) : null}
          {error ? <Text style={styles.danger}>{error}</Text> : null}
        </View>
        <Switch label={host} value={on} busy={busy} onChange={onSwitch} />
      </View>
    </View>
  );
}
