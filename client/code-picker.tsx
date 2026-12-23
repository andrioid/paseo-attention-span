import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AgentSummary, Hosts } from "../shared/attention";
import { type CodeRepoChoice, rankCodeRepos } from "../shared/code-repos";
import { isProject, repoPlace, repoText } from "../shared/identity";
import { sameName } from "../shared/names";
import { wordsAt } from "../shared/systems";
import * as rpc from "../shared/rpc";
import { usePlaces } from "./places";
import { projectsFor } from "./sessions";
import { Loading, TablerIcon, useStyles } from "./ui";

// What's suggested for a source, asked once a minute at most.
export const CODE_SUGGESTIONS_KEY = (source: string) => ["attention-span", "code-repo-suggestions", source] as const;

// More than this many rows and the rest wait for a search, so a long list of projects stays quick to scan [SES-13].
const SHOWN = 8;

// Where an issue source's code lives, searched for among my Paseo projects on the hosts that are on: the saved ones first,
// the last one used marked, then the ones merged work was made in, then by name, each saying why [SES-07, SES-13].
// `sessions`: the item's, so a repository it has one in is marked [SES-02]. `hosts`: the ones on, where no view says.
export function CodeRepoSearch({
  source,
  saved,
  last = null,
  hosts: given,
  sessions = [],
  disabled = false,
  onPick,
}: {
  source: string;
  saved: string[];
  last?: string | null;
  hosts?: Hosts;
  sessions?: AgentSummary[];
  disabled?: boolean;
  onPick: (repo: string) => void;
}) {
  const styles = useStyles();
  const paseo = usePaseo();
  const places = usePlaces();
  const hosts = given ?? places.hosts;
  const fetchSuggestions = useRpc(rpc.codeRepoSuggestions);
  const projects = useQuery({ queryKey: ["attention-span", "projects", source, Object.keys(hosts)], queryFn: () => projectsFor(paseo, source, hosts) });
  const suggestions = useQuery({ queryKey: CODE_SUGGESTIONS_KEY(source), queryFn: () => fetchSuggestions({ source }), staleTime: 60_000 });
  const [query, setQuery] = useState("");
  const choices = rankCodeRepos(
    source,
    (projects.data ?? []).map(({ repo }) => repo),
    saved,
    suggestions.data?.suggestions ?? [],
    last,
    query,
  );
  const shown = choices.slice(0, query ? SHOWN * 2 : SHOWN);
  const { host } = repoPlace(source);
  const onHosts = [...new Set([...(isProject(source) ? [] : [host]), ...Object.keys(hosts).filter((on) => on !== host)])];
  return (
    <View style={{ gap: 8 }}>
      <TextInput
        style={styles.input}
        placeholder="Search your Paseo projects"
        placeholderTextColor={styles.c.foregroundMuted}
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => (shown[0] && !disabled ? onPick(shown[0].repo) : undefined)}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Search your Paseo projects"
      />
      {projects.isLoading ? <Loading text="Loading projects…" /> : null}
      {shown.map((choice) => (
        <RepoRow
          key={choice.repo}
          choice={choice}
          among={choices.map(({ repo }) => repo)}
          hosts={hosts}
          has={sessions.some((agent) => agent.workspace?.repo && sameName(agent.workspace.repo, choice.repo))}
          disabled={disabled}
          onPress={() => onPick(choice.repo)}
        />
      ))}
      {choices.length > shown.length ? <Text style={styles.muted}>{`${choices.length - shown.length} more; search to find one`}</Text> : null}
      {!projects.isLoading && !choices.length ? (
        <Text style={styles.muted}>
          {query ? `No Paseo project matches “${query}”. ` : `No Paseo project has a remote on ${onHosts.join(" or ") || "a host that's on"}. `}
          Add the repository as a project in Paseo, then it shows here.
        </Text>
      ) : null}
    </View>
  );
}

function RepoRow({ choice, among, has, hosts, disabled, onPress }: { choice: CodeRepoChoice; among: string[]; has: boolean; hosts: Hosts; disabled: boolean; onPress: () => void }) {
  const styles = useStyles();
  const why = reasonOf(choice, hosts);
  const marks = [has ? "has a session" : null, why].filter(Boolean).join(" · ");
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={choice.repo} disabled={disabled} onPress={onPress} style={[styles.row, { paddingVertical: 4, gap: 8, opacity: disabled ? 0.5 : 1 }]}>
      <TablerIcon name={choice.why && "saved" in choice.why ? "check" : "folder"} size={16} color={styles.c.foregroundMuted} />
      <View style={{ flexShrink: 1 }}>
        <Text style={{ color: styles.c.foreground, fontSize: 13 }}>{repoText(choice.repo, among)}</Text>
        {marks ? <Text style={[styles.muted, { fontSize: 12 }]}>{marks}</Text> : null}
      </View>
    </Pressable>
  );
}

// Why a project is offered, in a few words.
function reasonOf({ why }: CodeRepoChoice, hosts: Hosts): string | null {
  if (!why) return null;
  if ("saved" in why) return why.last ? "last used" : "saved";
  if ("named" in why) return why.named === "owner" ? "same owner" : "name matches";
  const { change, issue } = why.seen;
  const { sigil } = wordsAt(why.seen.repo, hosts);
  return `${sigil.pr}${change.number} was for ${issue}`;
}
