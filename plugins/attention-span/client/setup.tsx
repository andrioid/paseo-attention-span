import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { AttentionConfig } from "../shared/config";
import { chooseLabel, chosenAt, type ChecklistLine, checklistIntro, coverageTitle, everyHostOff, type Help, hostLines, projectsLine } from "../shared/hosts";
import type { SetupStatus } from "../shared/setup";
import { useHostSwitch } from "./data";
import { remoteProjects } from "./sessions";
import { type AgentChoices, PROFILE_ROLES, roleUses } from "../shared/providers";
import * as rpc from "../shared/rpc";
import { Button, useHelp, useStyles } from "./ui";

type Line = Omit<ChecklistLine, "help"> & {
  action?: { label: string; busy?: boolean; onPress: () => void };
};

// What's needed and how to fix it, in place of the tabs while nothing can load [SET-01].
// The last three lines don't block; they say what Attention Span will use.
export function SetupChecklist({
  status,
  config: loaded,
  onCheck,
  checking,
  openSettings,
}: {
  status: SetupStatus;
  // The last config that loaded, for the profile names; the defaults otherwise.
  config?: AttentionConfig;
  onCheck: () => void;
  checking: boolean;
  openSettings?: () => void;
}) {
  const styles = useStyles();
  const paseo = usePaseo();
  const toast = useToast();
  const projects = useQuery({ queryKey: ["attention-span", "projects"], queryFn: () => remoteProjects(paseo) });
  const fetchChoices = useRpc(rpc.agentChoices);
  const choices = useQuery({ queryKey: ["attention-span", "agent-choices"], queryFn: () => fetchChoices({}) });
  const { config } = status;
  const getHelp = useHelp();
  const { switchHost, taps } = useHostSwitch();
  const get = (help: Help) =>
    "switchOn" in help ? void switchHost(help.switchOn, true).catch((failure: Error) => toast.error(`Couldn't switch ${help.switchOn} on: ${failure.message}`)) : getHelp(help);

  const lines: Line[] = hostLines(status).map(({ help, ...line }) => ({
    ...line,
    action: help && { label: help.label, busy: "switchOn" in help && taps.some(({ host }) => host === help.switchOn), onPress: () => get(help) },
  }));
  // With every host off nothing is covered, so what would be isn't said.
  const off = everyHostOff(status);
  if (config.error || !off)
    lines.push(
      config.error
        ? { key: "config", state: "missing", title: "Fix config.json", detail: config.error }
        : {
            key: "coverage",
            state: status.hosts.some((of) => !of.off && [chosenAt(of, config)].some(({ orgs, repos }) => orgs.length || repos.length)) ? "done" : "optional",
            title: coverageTitle(status),
            action: openSettings ? { label: chooseLabel(status), onPress: openSettings } : undefined,
          },
    );
  if (projects.data && !off)
    lines.push(
      projectsLine(
        status,
        projects.data.map(({ repo }) => repo),
      ),
    );
  if (choices.data) lines.push(agentLine(choices.data, (loaded ?? AttentionConfig.parse({})).profiles, openSettings));

  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 4 }}>
        <Text style={styles.title}>Set up Attention Span</Text>
        <Text style={styles.muted}>{checklistIntro(status)}</Text>
      </View>
      <View style={styles.card}>
        {lines.map((line, index) => (
          <View key={line.key} style={[styles.item, index > 0 && styles.divider]}>
            <Mark state={line.state} />
            <View style={styles.body}>
              <Text style={styles.text}>{line.title}</Text>
              {line.detail ? <Text style={styles.muted}>{line.detail}</Text> : null}
            </View>
            {line.action ? <Button label={line.action.label} variant="calm" busy={line.action.busy} onPress={line.action.onPress} /> : null}
          </View>
        ))}
      </View>
      <View style={styles.row}>
        <Button label={checking ? "Checking…" : "Check again"} icon="reload" variant="solid" disabled={checking} onPress={onCheck} />
      </View>
    </View>
  );
}

function Mark({ state }: { state: Line["state"] }) {
  const styles = useStyles();
  const { glyph, color } = {
    done: { glyph: "✓", color: styles.c.statusSuccess },
    missing: { glyph: "✗", color: styles.c.statusDanger },
    optional: { glyph: "○", color: styles.c.foregroundMuted },
  }[state];
  return <Text style={{ color, fontSize: 15, fontWeight: "700", width: 16, textAlign: "center" }}>{glyph}</Text>;
}

// Which agent sessions will use: the profiles picked in Settings, else Paseo's default as it is now; one that's gone is said
// [SES-01, SES-06].
function agentLine(choices: AgentChoices, chosen: AttentionConfig["profiles"], openSettings?: () => void): Line {
  const [review, rest] = PROFILE_ROLES.map((role) => roleUses(choices, chosen, role));
  const gone = [...new Set([review.gone, rest.gone].filter((name) => name !== null))];
  const detail = gone.length ? `${gone.join(" and ")} ${gone.length > 1 ? "are" : "is"} no longer a Paseo profile.` : undefined;
  const action = openSettings ? { label: "Pick profiles", onPress: openSettings } : undefined;
  if (!chosen.review && !chosen.default)
    return { key: "agent", state: "optional", title: `Sessions use ${choices.paseoDefault}`, detail: "Pick an agent profile for reviews and for other sessions in Settings.", action };
  return { key: "agent", state: gone.length ? "missing" : "done", title: `Reviews use ${review.uses}; other sessions use ${rest.uses}`, detail, action: gone.length ? action : undefined };
}
