import { openExternalUrl, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { chatFooter } from "../shared/chat-footer";
import { actionLabel, mergeQuestion } from "../shared/item-view";
import { wordsAt } from "../shared/systems";
import { ConfirmBar } from "./card";
import { useAttention } from "./data";
import { useItemActions } from "./item-actions";
import { ACTION_ICONS } from "./item-row";
import { usePlaces, ViewPlaces } from "./places";
import { useSessions } from "./sessions";
import { Button, StylesProvider, TablerIcon, useStyles } from "./ui";

// At the bottom of a session's chat: the item it works on, why it's there, and its main action when that's mine [SES-12].
export function ChatFooter({ theme, layout, agentId }: PluginChatFooterItemProps) {
  return (
    <StylesProvider theme={theme} compact={layout.compact}>
      <ViewPlaces>
        <Footer agentId={agentId} />
      </ViewPlaces>
    </StylesProvider>
  );
}

function Footer({ agentId }: { agentId: string }) {
  const styles = useStyles();
  const attention = useAttention();
  const sessions = useSessions(attention.data);
  const act = useItemActions(attention);
  const { hosts } = usePlaces();
  const [confirm, setConfirm] = useState<"merge" | "close" | null>(null);
  const view = attention.data;
  const footer = view && sessions.data ? chatFooter(view, sessions.data, agentId) : null;
  if (!view || !sessions.data || !footer) return null;
  const { item, refs, status, mine, action } = footer;
  const actions = act.itemActions(view, sessions.data);
  // Calm while it's out of my hands, as Waiting is [ATT-11].
  const color = mine ? styles.c.foreground : styles.c.foregroundMuted;
  const { pr } = wordsAt(item.target.repo, hosts);
  // Merge and Close ask first, as on the card [SAFE-01].
  const press = (chosen: NonNullable<typeof action>) => (chosen === "merge" || chosen === "close" ? setConfirm(chosen) : actions.act(item, chosen));
  const confirmed = (chosen: "merge" | "close") => (comment: string) => (setConfirm(null), actions.confirm(item, chosen, comment));
  return (
    <View style={{ gap: 8 }}>
      <View style={[styles.row, { justifyContent: "space-between" }]}>
        <View style={[styles.row, { flexShrink: 1 }]}>
          {refs.map((ref) => (
            <Pressable
              key={ref.url}
              accessibilityRole="link"
              accessibilityLabel={`Open ${ref.kind === "pr" ? pr : "issue"} ${ref.label}`}
              onPress={() => void openExternalUrl(ref.url)}
              style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <TablerIcon name={ref.kind} size={14} color={color} />
              <Text style={{ color, fontSize: 13 }}>{ref.label}</Text>
            </Pressable>
          ))}
          <Text style={{ color: styles.c.foregroundMuted, fontSize: 13 }}>·</Text>
          <Text style={{ color, fontSize: 13, flexShrink: 1 }} numberOfLines={1}>
            {status}
          </Text>
        </View>
        {action ? <Button label={actionLabel(action, item)} icon={ACTION_ICONS[action]} variant="calm" busy={actions.busy.has(item.key)} onPress={() => press(action)} /> : null}
      </View>
      {confirm === "merge" ? (
        <ConfirmBar text={mergeQuestion(item, hosts)} choices={[{ label: "Merge", icon: "merge", solid: true, onConfirm: confirmed("merge") }]} onCancel={() => setConfirm(null)} />
      ) : confirm === "close" ? (
        <ConfirmBar
          text={`Close ${pr} ${item.target.number}? A comment is only posted if you write one.`}
          comment
          choices={[{ label: `Close ${pr}`, icon: "close", solid: true, onConfirm: confirmed("close") }]}
          onCancel={() => setConfirm(null)}
        />
      ) : null}
      {/* What the footer changed, with Undo, as the screen shows it [ATT-14]. */}
      {act.undoable.map((row) => (
        <View key={row.id} style={[styles.row, { justifyContent: "space-between" }]}>
          <Text style={[styles.muted, { flexShrink: 1 }]} numberOfLines={1}>
            {row.text}
          </Text>
          <Button label="Undo" variant="calm" onPress={() => act.undo(row)} />
        </View>
      ))}
    </View>
  );
}
