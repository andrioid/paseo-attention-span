import { type PluginScreenParams, usePaseo, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AttentionView } from "../shared/attention";
import { savedCodeRepos } from "../shared/config";
import { sameName } from "../shared/names";
import { CodeRepoSearch } from "./code-picker";
import { prefillRepo } from "../shared/new-issue";
import { configuredProfile, namedProfile, paseoDefault } from "../shared/providers";
import { repoPlace, repoText } from "../shared/identity";
import * as rpc from "../shared/rpc";
import { wordsAt } from "../shared/systems";
import type { Settle, StartElsewhere } from "./item-actions";
import { Dialog } from "./sheet";
import { codeRepoOf, listProfiles, remoteProjects, usableCodeRepos } from "./sessions";
import { useCalls } from "./calls";
import { newIssueStart, sourceWorkspace } from "./starts";
import { Button, Loading, TablerIcon, Toggle, useStyles } from "./ui";

// A new issue in a repository I cover, from ⌘K anywhere in Paseo or from Next up [ISS-01]. A line or two here, then an agent in
// my checkout asks until it's clear, checks for duplicates [ISS-02] and posts only once I approve the draft [SAFE-01].

// Where the sheet was opened from. ⌘K can't show a sheet of its own, so it opens the screen with these as its params.
export interface NewIssueRequest {
  // A fresh one per pick, so a screen opened again with the same params doesn't show the sheet twice.
  at: string;
  workspaceId?: string;
  agentId?: string;
  // The repository Next up is narrowed to.
  nextUp?: string;
}

export function newIssueParams(request: Pick<NewIssueRequest, "workspaceId" | "agentId">): PluginScreenParams {
  return { newIssue: String(Date.now()), ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}), ...(request.agentId ? { agentId: request.agentId } : {}) };
}

const seen = new Set<string>();

// The request in the screen's params, once per pick.
export function takeNewIssueRequest(params: PluginScreenParams | undefined): NewIssueRequest | null {
  const at = params?.newIssue;
  if (!at || seen.has(at)) return null;
  seen.add(at);
  return { at, workspaceId: params.workspaceId, agentId: params.agentId };
}

export function NewIssueSheet({
  request,
  view,
  settle,
  startElsewhere,
  onClose,
}: {
  request: Omit<NewIssueRequest, "at">;
  view: AttentionView;
  settle: Settle;
  startElsewhere: StartElsewhere;
  onClose: () => void;
}) {
  const styles = useStyles();
  const paseo = usePaseo();
  const calls = useCalls({ readyProviders: rpc.readyProviders, setNewIssueChoice: rpc.setNewIssueChoice });
  const setCodeRepo = useRpc(rpc.setCodeRepo);
  const projects = useQuery({ queryKey: ["attention-span", "projects"], queryFn: () => remoteProjects(paseo) });
  const profiles = useQuery({ queryKey: ["attention-span", "profiles"], queryFn: () => listProfiles(paseo) });
  const paseoDefaultName = useQuery({ queryKey: ["attention-span", "paseo-default"], queryFn: async () => paseoDefault((await calls.readyProviders({})).providers) });
  const from = useQuery({
    queryKey: ["attention-span", "new-issue-source", request.workspaceId ?? null],
    queryFn: () => (request.workspaceId ? sourceWorkspace(paseo, request.workspaceId) : null),
  });
  const { repos } = view.newIssue;
  const [message, setMessage] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [withContext, setWithContext] = useState(true);
  const [profileId, setProfileId] = useState<string | null | undefined>(undefined);
  const [options, setOptions] = useState(false);
  const [starting, setStarting] = useState(false);
  const [placing, setPlacing] = useState(false);

  const workspaceRepo = from.data ? projects.data?.find((project) => project.projectId === from.data?.projectId)?.repo : null;
  const repo = picked ?? prefillRepo(repos, { workspace: workspaceRepo, nextUp: request.nextUp, last: view.newIssue.repo });
  // The profile it last started with, else the one Settings picked for sessions; one that's gone is passed over [SES-02].
  const remembered = profiles.data && namedProfile(profiles.data, view.newIssue.profileId ?? undefined);
  const knownProfile = (remembered ?? (profiles.data && configuredProfile(profiles.data, view.config.profiles, "start")))?.id ?? null;
  const profile = profileId === undefined ? knownProfile : profileId;
  // Where its code lives, if it's kept apart, and my checkout of that [SES-05, SES-07].
  // Of several, the one I came from if it's one of them, else the one I picked [SES-07].
  // Those on a host that's switched off are kept, but not offered; with only those, it asks [SRC-07].
  const configured = repo ? savedCodeRepos(view.config, repo) : [];
  const saved = usableCodeRepos(configured, view.hosts);
  const allOff = configured.length > 0 && saved.length === 0;
  const [codePicked, setCodePicked] = useState<{ repo: string; code: string } | null>(null);
  const [searching, setSearching] = useState(false);
  const preset = repo && !allOff ? (saved.find((one) => sameName(one, workspaceRepo ?? "")) ?? codeRepoOf({ kind: "issue", repo }, saved) ?? null) : null;
  const codeRepo = (codePicked && repo && sameName(codePicked.repo, repo) ? codePicked.code : null) ?? preset;
  const checkout = codeRepo ? (projects.data?.find((project) => sameName(project.repo, codeRepo)) ?? null) : null;
  const loading = projects.isLoading || from.isLoading;
  // Start waits for where I came from and my profiles, so a quick tap doesn't fall back to the project's checkout or the
  // default profile.
  // Nor while another repository for its code is being found or saved, which the one shown as picked isn't [SES-07].
  const ready = !loading && !profiles.isLoading && !searching && !placing;
  const noCheckout = !!repo && !loading && !checkout;
  const asksCode = !!repo && !loading && (saved.length > 1 || allOff || !checkout);
  const fromSession = !!request.agentId;
  // Whose it goes to before a repository is picked: one system's, or, of several, "its host".
  const systems = new Set(repos.map((choice) => wordsAt(choice, view.hosts).provider));

  // Saved for the repository's issues, so the next one goes straight there, and picked for this one [SES-07, FRESH-04].
  async function place(code: string) {
    if (!repo) return;
    setPlacing(true);
    setCodePicked({ repo, code });
    setSearching(false);
    await settle(null, "Saving where the code lives", async (write) => write({ view: await setCodeRepo({ issueRepo: repo, codeRepo: code }) }));
    setPlacing(false);
  }

  // Through the session source like every start; next time's starting point is remembered before the sheet closes, so it
  // opens with it at once [FRESH-04].
  async function start() {
    if (!repo || !codeRepo || !checkout || !ready) return;
    setStarting(true);
    const make = newIssueStart(paseo, calls, { view, repo, codeRepo, checkout, message, profile, request, from: from.data ?? null, withContext });
    const started = await startElsewhere(make);
    setStarting(false);
    if (started) onClose();
  }

  const defaultName = paseoDefaultName.data ?? "Paseo default";
  const profileName = profile ? `${profiles.data?.find((choice) => choice.id === profile)?.name ?? profile} profile` : defaultName;
  const summary = [repo ?? "Pick a repository", fromSession ? (withContext ? "with this session's context" : "without this session's context") : null, profileName].filter(Boolean).join(" · ");

  return (
    <Dialog title="New issue" onClose={onClose}>
      <View style={{ gap: 10 }}>
        <Text style={styles.muted}>What should the issue be about?</Text>
        <TextInput
          style={[styles.input, { minHeight: 110 }]}
          value={message}
          onChangeText={setMessage}
          placeholder={fromSession ? "File what we just found: …" : "Export fails when a month has no entries…"}
          multiline
          textAlignVertical="top"
          autoFocus
        />
        {repos.length === 0 ? (
          <Text style={styles.danger}>{view.everyHostOff ? "Every host is switched off in Settings." : "No repositories to file in yet. Choose what Attention Span covers in Settings."}</Text>
        ) : (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: options }} onPress={() => setOptions(!options)} style={styles.row} hitSlop={6}>
            <TablerIcon name={options ? "chevronDown" : "chevronRight"} size={14} color={styles.c.foregroundMuted} />
            <Text style={[styles.muted, { flexShrink: 1 }]}>{summary}</Text>
          </Pressable>
        )}
        {options || (!repo && repos.length > 0) ? (
          <View style={{ gap: 10 }}>
            <Text style={styles.muted}>Repository</Text>
            <View style={styles.wrap}>
              {repos.map((choice) => (
                <Toggle key={choice} label={choice} active={choice === repo} onPress={() => (placing ? undefined : (setPicked(choice), setSearching(false)))} />
              ))}
            </View>
            {options && fromSession ? (
              <>
                <Text style={styles.muted}>Context</Text>
                <View style={styles.wrap}>
                  <Toggle label="Include this session's last messages" active={withContext} onPress={() => setWithContext(!withContext)} />
                </View>
              </>
            ) : null}
            {options ? (
              <>
                <Text style={styles.muted}>Agent profile</Text>
                <View style={styles.wrap}>
                  <Toggle label={defaultName} active={!profile} onPress={() => setProfileId(null)} />
                  {profiles.data?.map((choice) => (
                    <Toggle key={choice.id} label={choice.name} active={profile === choice.id} onPress={() => setProfileId(choice.id)} />
                  ))}
                </View>
              </>
            ) : null}
          </View>
        ) : null}
        {loading && repo ? <Loading text="Finding your checkout…" /> : null}
        {asksCode ? (
          <View style={{ gap: 8 }}>
            <Text style={styles.muted}>{`Code for ${repoPlace(repo).path}`}</Text>
            <View style={styles.wrap}>
              {saved.map((one) => (
                <Toggle
                  key={one}
                  label={repoText(one, saved)}
                  active={!searching && sameName(one, codeRepo ?? "")}
                  onPress={() => (placing ? undefined : (setCodePicked({ repo, code: one }), setSearching(false)))}
                />
              ))}
              <Toggle label="Other…" active={searching || !codeRepo} onPress={() => (placing ? undefined : setSearching(true))} />
            </View>
            {noCheckout && codeRepo && !searching ? <Text style={styles.danger}>{`No Paseo project has ${codeRepo} as its ${wordsAt(codeRepo, view.hosts).provider} remote.`}</Text> : null}
            {searching || !codeRepo ? <CodeRepoSearch source={repo} saved={saved} disabled={placing} onPick={(code) => void place(code)} /> : null}
          </View>
        ) : null}
        <Text style={styles.muted}>
          An agent in your checkout asks what else it needs and shows you the issue before anything goes to{" "}
          {repo ? wordsAt(repo, view.hosts).provider : systems.size === 1 ? [...systems][0] : "its host"}.
        </Text>
        <View style={styles.wrap}>
          <Button label={starting ? "Starting…" : "Start"} icon="agent" variant="solid" disabled={starting || !ready || !message.trim() || !checkout} onPress={() => void start()} />
          <Button label="Cancel" onPress={onClose} />
        </View>
      </View>
    </Dialog>
  );
}
