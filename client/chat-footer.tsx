import { openExternalUrl, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { ActionId, Item } from "../shared/attention";
import { chatFooter } from "../shared/chat-footer";
import { actionLabel, asksReviewers, mergeQuestion } from "../shared/item-view";
import { wordsAt } from "../shared/systems";
import { ConfirmBar } from "./card";
import { useFollowView, useView } from "./data";
import { useItemActions } from "./item-actions";
import { ACTION_ICONS } from "./item-row";
import { AcknowledgeSheet, ReviewerSheet } from "./pickers";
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

// In line with the agent's messages above it, and apart from the last of them.
const FRAME = { gap: 8, paddingHorizontal: 8, marginTop: 8 };

// What the footer asked about, for the item and the PR it was asked of: a confirmation or a picker.
type Asking = { kind: "merge" | "close" | "acknowledge" | "reviewers" | "reviewers-after-ready"; key: string; target: string };

function Footer({ agentId }: { agentId: string }) {
  const styles = useStyles();
  // The view as the app holds it; one footer follows the server's changes for them all.
  const view = useView();
  const sessions = useSessions(view.data);
  const act = useItemActions(view);
  const { hosts } = usePlaces();
  const [asking, setAsking] = useState<Asking | null>(null);
  const footer = view.data && sessions.data ? chatFooter(view.data, sessions.data, agentId) : null;
  // Every footer takes part, showing an item or not, so one whose session gets an item hears of it [FRESH-01].
  const leads = useLead(useQueryClient(), useId());
  // What was asked of an item goes when the item, or the PR its actions apply to, is no longer what it was [SAFE-01].
  const current = (one: Asking | null) => (one && footer && footer.item.key === one.key && footer.item.target.url === one.target ? one : null);
  const shownAsking = current(asking);
  if (asking && !shownAsking) setAsking(null);
  const undo = act.undoable.map((row) => (
    <View key={row.id} style={[styles.row, { justifyContent: "space-between" }]}>
      <Text style={[styles.muted, { flexShrink: 1 }]} numberOfLines={1}>
        {row.text}
      </Text>
      <Button label="Undo" variant="calm" onPress={() => act.undo(row)} />
    </View>
  ));
  // What the footer changed keeps its Undo after the item leaves the list, as the screen's does [ATT-14].
  if (!footer || !view.data || !sessions.data)
    return (
      <>
        {leads ? <Follow /> : null}
        {undo.length ? <View style={FRAME}>{undo}</View> : null}
      </>
    );
  const { item, refs, status, mine, action } = footer;
  const actions = act.itemActions(view.data, sessions.data);
  // Calm while it's out of my hands, as Waiting is [ATT-11].
  const color = mine ? styles.c.foreground : styles.c.foregroundMuted;
  const { pr } = wordsAt(item.target.repo, hosts);
  const ask = (kind: Asking["kind"]) => setAsking({ kind, key: item.key, target: item.target.url });
  // As the card's main action does: Merge and Close ask first, and what needs choosing opens its picker [SAFE-01, PRS-11].
  function perform(chosen: ActionId) {
    if (chosen === "merge" || chosen === "close") ask(chosen);
    else if (chosen === "acknowledge") ask("acknowledge");
    else if (chosen === "request_review") ask("reviewers");
    else if (chosen === "ready" && asksReviewers(item, view.data ?? null)) {
      actions.act(item, chosen);
      ask("reviewers-after-ready");
    } else actions.act(item, chosen);
  }
  const done = (then: (item: Item) => void) => (setAsking(null), then(item));
  return (
    <View style={FRAME}>
      {leads ? <Follow /> : null}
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
        {action ? <Button label={actionLabel(action, item)} icon={ACTION_ICONS[action]} variant="calm" busy={actions.busy.has(item.key)} onPress={() => perform(action)} /> : null}
      </View>
      {shownAsking?.kind === "merge" ? (
        <ConfirmBar
          text={mergeQuestion(item, hosts)}
          choices={[{ label: "Merge", icon: "merge", solid: true, onConfirm: (comment) => done((one) => actions.confirm(one, "merge", comment)) }]}
          onCancel={() => setAsking(null)}
        />
      ) : shownAsking?.kind === "close" ? (
        <ConfirmBar
          text={`Close ${pr} ${item.target.number}? A comment is only posted if you write one.`}
          comment
          choices={[{ label: `Close ${pr}`, icon: "close", solid: true, onConfirm: (comment) => done((one) => actions.confirm(one, "close", comment)) }]}
          onCancel={() => setAsking(null)}
        />
      ) : null}
      {shownAsking?.kind === "acknowledge" ? <AcknowledgeSheet item={item} onReact={(ids) => done((one) => actions.acknowledge(one, ids))} onClose={() => setAsking(null)} /> : null}
      {shownAsking?.kind === "reviewers" || shownAsking?.kind === "reviewers-after-ready" ? (
        <ReviewerSheet
          item={item}
          afterReady={shownAsking.kind === "reviewers-after-ready"}
          onRequest={(reviewers) => done((one) => actions.requestReviewers(one, reviewers))}
          onClose={() => setAsking(null)}
        />
      ) : null}
      {undo}
    </View>
  );
}

// Follows the server's changes to the view for every footer.
function Follow() {
  useFollowView();
  return null;
}

// The footers mounted, by the app they're in; the first follows the server for them all, so each chat that's open doesn't
// add a stream of its own.
const showing = new WeakMap<QueryClient, { ids: string[]; listeners: Set<() => void> }>();

function footersOf(queryClient: QueryClient) {
  if (!showing.has(queryClient)) showing.set(queryClient, { ids: [], listeners: new Set() });
  return showing.get(queryClient)!;
}

function changeShowing(queryClient: QueryClient, change: (ids: string[]) => string[]) {
  const footers = footersOf(queryClient);
  footers.ids = change(footers.ids);
  footers.listeners.forEach((listener) => listener());
}

function listenShowing(queryClient: QueryClient, listener: () => void) {
  const { listeners } = footersOf(queryClient);
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function useLead(queryClient: QueryClient, id: string): boolean {
  useEffect(() => {
    changeShowing(queryClient, (ids) => [...ids, id]);
    return () => changeShowing(queryClient, (ids) => ids.filter((other) => other !== id));
  }, [queryClient, id]);
  return useSyncExternalStore(
    (listener) => listenShowing(queryClient, listener),
    () => footersOf(queryClient).ids[0] === id,
  );
}
