import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { checkoutPr, type Item, type Reviewer } from "../shared/attention";
import { type AttentionConfig, savedCodeRepos } from "../shared/config";
import { lastUsed } from "../shared/code-repos";
import { ago } from "../shared/format";
import { isProject, repoText } from "../shared/identity";
import { renderPrompt } from "../shared/prompts";
import { sameName, shownName } from "../shared/names";
import { asksTeams, numberOf } from "../shared/words";
import { wordsAt } from "../shared/systems";
import * as rpc from "../shared/rpc";
import type { OptionsChoice, OptionsSpec, Placing } from "./item-actions";
import { CodeRepoSearch } from "./code-picker";
import { configuredProfile } from "../shared/providers";
import { paseoDefaultName, branchWorkspaces, codeRepoOf, findCheckout, listProfiles, noProjectMessage, usableCodeRepos, useSessions, useStartRpcs } from "./sessions";
import { useAttention, writeView } from "./data";
import { COVERAGE_QUERY_KEY } from "./settings-save";
import { usePlaces } from "./places";
import { useSessionSource } from "./session-source";
import { Dialog } from "./sheet";
import { Avatar, Button, CheckRow, Loading, TablerIcon, Toggle, useStyles } from "./ui";

// The dialogs a card or the screen opens before acting: which comments to 👍, who should review, a session's options, and
// where an issue's code lives.

// Pick which waiting comments get a 👍, after reading them in full; all are picked to start [MEN-07].
export function AcknowledgeSheet({ item, onReact, onClose }: { item: Item; onReact: (ids: string[]) => void; onClose: () => void }) {
  const styles = useStyles();
  const comments = item.person?.comments ?? [];
  const [picked, setPicked] = useState(() => new Set(comments.map((c) => c.id)));
  const toggle = (id: string) => setPicked((now) => (now.has(id) ? new Set([...now].filter((other) => other !== id)) : new Set([...now, id])));
  return (
    <Dialog title={`Acknowledge: ${item.title}`} onClose={onClose}>
      <View style={styles.row}>
        <TablerIcon name="thumbUp" size={14} />
        <Text style={[styles.muted, { flexShrink: 1 }]}>Tells them you've seen it, and clears it from your list.</Text>
      </View>
      {comments.map((c) => (
        <CheckRow key={c.id} checked={picked.has(c.id)} label={`Comment from ${c.author}`} onPress={() => toggle(c.id)} style={[styles.quote, styles.row, { alignItems: "flex-start", gap: 10 }]}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ color: styles.c.foreground, fontSize: 12, fontWeight: "600" }}>
              {c.author} <Text style={[styles.muted, { fontWeight: "400" }]}>· {ago(c.createdAt)}</Text>
            </Text>
            <Markdown>{c.body}</Markdown>
          </View>
        </CheckRow>
      ))}
      <View style={styles.wrap}>
        <Button
          label={`${picked.size} comment${picked.size === 1 ? "" : "s"}`}
          icon="thumbUp"
          accessibilityLabel={`Acknowledge ${picked.size} comment${picked.size === 1 ? "" : "s"}`}
          variant="solid"
          disabled={picked.size === 0}
          onPress={() => onReact(comments.filter((c) => picked.has(c.id)).map((c) => c.id))}
        />
        <Button label="Cancel" onPress={onClose} />
      </View>
    </Dialog>
  );
}

// Who should review a PR: the provider's suggestions, who reviewed my other PRs in the repo, its teams, or anyone typed in.
// All start unticked; requesting keeps whoever is already asked [PRS-12].
export function ReviewerSheet({ item, afterReady, onRequest, onClose }: { item: Item; afterReady: boolean; onRequest: (reviewers: string[]) => void; onClose: () => void }) {
  const styles = useStyles();
  const { hosts } = usePlaces();
  const words = wordsAt(item.target.repo, hosts);
  const fetchReviewers = useRpc(rpc.reviewerChoices);
  const choices = useQuery({ queryKey: ["attention-span", "reviewers", item.target.repo, item.target.number], queryFn: () => fetchReviewers({ target: item.target }), staleTime: 60_000 });
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [typed, setTyped] = useState<Reviewer[]>([]);
  const [text, setText] = useState("");
  const toggle = (login: string) => setPicked((now) => (now.has(login) ? new Set([...now].filter((other) => other !== login)) : new Set([...now, login])));
  // Each person or team once, in the first group that has them.
  const seen = new Set<string>();
  const once = (list: Reviewer[]) => list.filter((reviewer) => !seen.has(reviewer.login.toLowerCase()) && seen.add(reviewer.login.toLowerCase()));
  const groups = [
    { title: "Added", list: once(typed) },
    { title: `Suggested by ${words.provider}`, list: once(choices.data?.suggested ?? []) },
    { title: `Recent on your ${words.prs} here`, list: once(choices.data?.recent ?? []) },
    { title: "Teams", list: once(choices.data?.teams ?? []) },
    { title: "In the project", list: once(choices.data?.members ?? []) },
  ];
  const add = () => {
    const login = text.trim().replace(/^@/, "");
    if (!login) return;
    setTyped((now) => [...now, { login, team: login.includes("/") }]);
    setPicked((now) => new Set([...now, login]));
    setText("");
  };
  const count = `${picked.size} reviewer${picked.size === 1 ? "" : "s"}`;
  return (
    <Dialog title={`${afterReady ? "Ready for review" : "Request review"}: ${item.title}`} onClose={onClose}>
      <Text style={styles.muted}>{afterReady ? `${words.pr} ${item.target.number} is out of draft. Who should review it?` : `Who should review ${words.pr} ${item.target.number}?`}</Text>
      {choices.isLoading ? <Loading text="Loading suggestions…" /> : null}
      {choices.error ? <Text style={styles.danger}>Couldn't load suggestions: {choices.error.message}</Text> : null}
      {groups.map(({ title, list }) =>
        list.length > 0 ? (
          <View key={title} style={{ gap: 4 }}>
            <Text style={[styles.muted, { fontSize: 12 }]}>{title}</Text>
            {list.map((reviewer) => (
              <CheckRow key={reviewer.login} checked={picked.has(reviewer.login)} label={shownName(reviewer)} onPress={() => toggle(reviewer.login)} style={[styles.row, { paddingVertical: 4 }]}>
                {reviewer.team ? <TablerIcon name="claim" size={18} color={styles.c.foregroundMuted} /> : <Avatar url={reviewer.avatarUrl} />}
                <Text style={{ color: styles.c.foreground, fontSize: 13 }}>{shownName(reviewer)}</Text>
              </CheckRow>
            ))}
          </View>
        ) : null,
      )}
      {choices.data?.teamsNote ? <Text style={styles.muted}>{choices.data.teamsNote}</Text> : null}
      <View style={styles.row}>
        <TextInput
          style={[styles.input, { flex: 1 }]}
          placeholder={asksTeams(item.target.repo, hosts) ? "Login, or org/team" : "Username"}
          placeholderTextColor={styles.c.foregroundMuted}
          value={text}
          onChangeText={setText}
          onSubmitEditing={add}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Button label="Add" variant="calm" disabled={!text.trim()} onPress={add} />
      </View>
      <View style={styles.wrap}>
        <Button label={`Request ${count}`} icon="claim" variant="solid" disabled={picked.size === 0} onPress={() => onRequest([...picked])} />
        <Button label={afterReady ? "Skip" : "Cancel"} onPress={onClose} />
      </View>
    </Dialog>
  );
}

// Session options in a modal: a bottom sheet on phones [SES-02].
// Start keeps the sheet open, saying so, until the session is written or the start failed [FRESH-04].
// An issue whose code lives elsewhere picks its repository too: the saved ones, one the item has a session in marked, a
// new one found by searching and saved for its source [SES-02, SES-07].
export function SessionOptions({
  spec,
  config,
  onStart,
  onClose,
}: {
  spec: OptionsSpec;
  config: AttentionConfig;
  onStart: (spec: OptionsSpec, choice: OptionsChoice) => Promise<boolean>;
  onClose: () => void;
}) {
  const styles = useStyles();
  const paseo = usePaseo();
  const { data: view } = useAttention();
  const sessionSource = useSessionSource(view);
  const everySession = useSessions(view).data;
  const setCodeRepo = useRpc(rpc.setCodeRepo);
  const { fetchContext, defaultBranch, fetchProviders } = useStartRpcs();
  const { itemKey, kind, target } = spec;
  const configured = target.kind === "issue" ? savedCodeRepos(view?.config ?? config, target.repo) : [];
  const saved = usableCodeRepos(configured, view?.hosts);
  // Its code is kept apart, but on hosts that are all off: it asks, rather than start in the issues' own repository.
  const allOff = configured.length > 0 && saved.length === 0;
  const sessions = (everySession ?? []).filter((agent) => agent.itemKey === itemKey);
  const hasSession = (repo: string) => sessions.some((agent) => agent.workspace?.repo && sameName(agent.workspace.repo, repo));
  // Another session on it starts where it has none yet; else where it went last [SES-02, SES-07].
  const preset = allOff
    ? null
    : codeRepoOf(target, saved) && !(saved.length && sessions.length)
      ? codeRepoOf(target, saved)
      : (saved.find((repo) => !hasSession(repo)) ?? lastUsed(everySession ?? [], target.repo, saved) ?? saved[0] ?? null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const [searching, setSearching] = useState(false);
  const repo = chosen ?? preset;
  const options = useQuery({
    queryKey: ["attention-span", "options", itemKey, kind],
    queryFn: async () => {
      const [{ context }, profiles, paseoDefault] = await Promise.all([
        fetchContext({ kind, target }),
        listProfiles(paseo),
        // Without a ready provider, still show the options; starting reports the error.
        paseoDefaultName(sessionSource!, fetchProviders),
      ]);
      return { context, profiles, paseoDefault };
    },
    staleTime: 60_000,
    enabled: !!sessionSource,
  });
  const place = useQuery({
    queryKey: ["attention-span", "options-checkout", itemKey, kind, repo],
    queryFn: async () => {
      const checkout = await findCheckout(paseo, target, repo!, defaultBranch);
      const workspaces = checkout.project ? await branchWorkspaces(paseo, checkout.project.projectId, checkoutPr(kind, target).head) : [];
      return { checkout, workspaces };
    },
    staleTime: 60_000,
    enabled: !!repo,
  });
  const [workspaceId, setWorkspaceId] = useState<string>();
  // Untouched, the profile config.json gives this session type now is picked; null is Paseo's default.
  const [picked, setProfileId] = useState<string | null>();
  const [prompt, setPrompt] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // A repository being saved as picked: until it is, nothing starts, so a start goes where was last picked [SES-02].
  const [saving, setSaving] = useState<string | null>(null);
  const data = options.data;
  const checkout = place.data?.checkout;
  const shownPrompt = data ? renderPrompt(kind, target, data.context, config, view?.hosts, sessions, repo ?? undefined) : "";
  const profileId = picked === undefined ? ((data && configuredProfile(data.profiles, config.profiles, kind)?.id) ?? null) : picked;
  // Only where an issue's code is kept apart from it, or where its own repository isn't checked out.
  const asksRepo = target.kind === "issue" && (configured.length > 0 || isProject(target.repo) || (!!checkout && !checkout.project));

  // A repository's control does nothing while another is being saved, so the save doesn't undo a later pick.
  const unlessSaving = (change: () => void) => () => {
    if (!saving) change();
  };
  // While another is being found or saved, the one shown as picked isn't started in.
  const ready = !!checkout?.project && !searching && !saving;
  async function start() {
    if (!data || !checkout || !ready) return;
    setStarting(true);
    const started = await onStart(spec, { prompt: prompt ?? shownPrompt, generatedPrompt: prompt === null, checkout, profileId, workspaceId });
    setStarting(false);
    if (started) onClose();
  }

  // Saved before it's picked, so the next start, and Settings, know it [SES-07, FRESH-04].
  async function pick(next: string) {
    if (saving) return;
    setSaveError(null);
    setSaving(next);
    try {
      writeView(queryClient, await setCodeRepo({ issueRepo: target.repo, codeRepo: next }));
      void queryClient.invalidateQueries({ queryKey: COVERAGE_QUERY_KEY });
      setChosen(next);
      setSearching(false);
      setWorkspaceId(undefined);
    } catch (failure) {
      setSaveError(`Saving ${next} failed: ${(failure as Error).message}`);
    } finally {
      setSaving(null);
    }
  }

  return (
    <Dialog title={spec.title} onClose={onClose}>
      {options.isLoading ? <Loading text="Loading context…" /> : null}
      {!options.isLoading && !data ? <Text style={styles.danger}>{(options.error as Error)?.message ?? "No options"}</Text> : null}
      {data ? (
        <View style={{ gap: 10 }}>
          {asksRepo ? (
            <>
              <Text style={styles.muted}>Repository</Text>
              <View style={styles.wrap}>
                {saved.map((one) => (
                  <Toggle
                    key={one}
                    label={`${repoText(one, [...saved, repo ?? ""])}${hasSession(one) ? " · has a session" : ""}`}
                    active={!searching && sameName(one, repo ?? "")}
                    onPress={unlessSaving(() => (setChosen(one), setSearching(false), setWorkspaceId(undefined)))}
                  />
                ))}
                {repo && !saved.some((one) => sameName(one, repo)) ? <Toggle label={repoText(repo, saved)} active={!searching} onPress={unlessSaving(() => setSearching(false))} /> : null}
                <Toggle label="Other…" active={searching || !repo} onPress={unlessSaving(() => setSearching(true))} />
              </View>
              {saveError ? <Text style={styles.danger}>{saveError}</Text> : null}
              {searching || !repo ? (
                <CodeRepoSearch source={target.repo} saved={saved} last={lastUsed(everySession ?? [], target.repo, saved)} sessions={sessions} disabled={!!saving} onPick={(next) => void pick(next)} />
              ) : null}
            </>
          ) : null}
          {checkout && !checkout.project && !searching ? <Text style={styles.danger}>{noProjectMessage(checkout, target, view?.hosts)}</Text> : null}
          {place.isLoading ? <Loading text="Finding your checkout…" /> : null}
          {place.error ? <Text style={styles.danger}>{`Couldn't find your checkout of ${repo ?? "it"}: ${place.error.message}`}</Text> : null}
          {checkout?.project ? (
            <>
              <Text style={styles.muted}>Workspace</Text>
              <View style={styles.wrap}>
                <Toggle label="New worktree" active={!workspaceId} onPress={() => setWorkspaceId(undefined)} />
                {place.data?.workspaces.map((w) => (
                  <Toggle key={w.id} label={w.name} active={workspaceId === w.id} onPress={() => setWorkspaceId(w.id)} />
                ))}
              </View>
            </>
          ) : null}
          <Text style={styles.muted}>Agent profile</Text>
          <View style={styles.wrap}>
            <Toggle label={data.paseoDefault} active={!profileId} onPress={() => setProfileId(null)} />
            {data.profiles.map((p) => (
              <Toggle key={p.id} label={p.name} active={profileId === p.id} onPress={() => setProfileId(p.id)} />
            ))}
          </View>
          <Text style={styles.muted}>Prompt</Text>
          <TextInput style={[styles.input, { minHeight: 180 }]} value={prompt ?? shownPrompt} onChangeText={setPrompt} multiline textAlignVertical="top" />
          <View style={styles.wrap}>
            <Button label={starting ? "Starting…" : "Start session"} icon="agent" variant="solid" disabled={starting || !ready} onPress={() => void start()} />
            <Button label="Cancel" onPress={onClose} />
          </View>
        </View>
      ) : null}
    </Dialog>
  );
}

// Where an issue's code lives, asked before a start that doesn't know: found among my Paseo projects and saved for its
// source [SES-07, SES-13].
export function CodeRepoPicker({ placing, onPick, onClose }: { placing: Placing; onPick: (repo: string) => void; onClose: () => void }) {
  const styles = useStyles();
  const { hosts } = usePlaces();
  const { data: view } = useAttention();
  const every = useSessions(view).data ?? [];
  const sessions = every.filter((agent) => agent.itemKey === placing.itemKey);
  const { target, missing, saved } = placing;
  return (
    <Dialog title={`Where's the code for ${numberOf(target, hosts)}?`} onClose={onClose}>
      <View style={{ gap: 10 }}>
        {missing && !isProject(missing) ? <Text style={styles.danger}>{`No Paseo project has ${missing} as its ${wordsAt(missing, hosts).provider} remote.`}</Text> : null}
        <CodeRepoSearch source={target.repo} saved={saved} last={lastUsed(every, target.repo, saved)} sessions={sessions} onPick={onPick} />
        <View style={styles.wrap}>
          <Button label="Cancel" onPress={onClose} />
        </View>
      </View>
    </Dialog>
  );
}
