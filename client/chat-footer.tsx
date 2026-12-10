import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { isWorking, type Item, type WrapItem } from "../shared/attention";
import { type ChatFooter as Shown, chatFooter } from "../shared/chat-footer";
import { waitChips } from "../shared/item-view";
import { wordsAt } from "../shared/systems";
import { useAnimatedValue } from "./animated-value";
import { type CardProps, ConfirmBar } from "./card";
import { githubColor } from "./entity";
import { useFollowView, useView } from "./data";
import { type Actions, useItemActions } from "./item-actions";
import { useItemSheets } from "./item-row";
import { stackMark, stateMark } from "./mark";
import { CodeRepoPicker, SessionOptions } from "./pickers";
import { usePlaces, ViewPlaces } from "./places";
import { useSessions } from "./sessions";
import { useWrapSheets, type WrapSheetProps } from "./wrap-up";
import { mix, StylesProvider, TablerIcon, toneColor, useStyles } from "./ui";

// At the bottom of a session's chat: the item it works on and why it's there, opening its card's sheet [SES-12].
export function ChatFooter({ theme, layout, agentId }: PluginChatFooterItemProps) {
  return (
    <StylesProvider theme={theme} compact={layout.compact}>
      <ViewPlaces>
        <Footer agentId={agentId} />
      </ViewPlaces>
    </StylesProvider>
  );
}

// In line with the agent's messages above it, and apart from the last of them. Padding, not margin, so it closes with the
// footer as it goes.
const FRAME = { gap: 8, paddingHorizontal: 8, paddingTop: 20, paddingBottom: 4 };

// In the look of the pills over the composer, so it reads as Paseo's and not as the agent's last line.
const PILL = { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, height: 28, paddingHorizontal: 11, borderRadius: 999, borderWidth: 1 };
const PILL_TEXT = { fontSize: 12.5 };

function Footer({ agentId }: { agentId: string }) {
  const styles = useStyles();
  // The view as the app holds it; one footer follows the server's changes for them all.
  const view = useView();
  const sessions = useSessions(view.data);
  const act = useItemActions(view);
  // Every footer takes part, showing an item or not, so one whose session gets an item hears of it [FRESH-01].
  const leads = useLead(useQueryClient(), useId());
  // Nothing while the session works, Undo included; it's back when the turn ends.
  const working = !!sessions.data?.some((agent) => agent.id === agentId && isWorking(agent));
  const footer = !working && view.data && sessions.data ? chatFooter(view.data, sessions.data, agentId) : null;
  const actions = view.data && sessions.data ? act.itemActions(view.data, sessions.data) : null;
  // What its sheet changed keeps its Undo after the item leaves the list, as the screen's does [ATT-14].
  const undo = working
    ? []
    : act.undoable.map((row) => (
        <View key={row.id} style={[styles.row, { gap: 6 }]}>
          <View style={[PILL, { borderColor: styles.c.border, flexShrink: 1 }]}>
            <Text style={[PILL_TEXT, { color: styles.c.foregroundMuted, flexShrink: 1 }]} numberOfLines={1}>
              {row.text}
            </Text>
          </View>
          <UndoPill onPress={() => act.undo(row)} />
        </View>
      ));
  return (
    <>
      {leads ? <Follow /> : null}
      <Reveal shown={!!(footer && actions) || undo.length > 0}>
        <View style={FRAME}>
          {footer && actions ? (
            isWrap(footer.item) ? (
              <WrapPill
                footer={footer}
                item={footer.item}
                actions={actions}
                wrap={{
                  ...act.askActions,
                  fixture: !!view.data?.fixture,
                  onArchive: (item, confirm, terminals) => act.archiveRows([item], confirm, item.key, terminals),
                }}
              />
            ) : (
              <CardPill footer={footer} actions={actions} />
            )
          ) : null}
          {undo}
        </View>
      </Reveal>
      {/* What the sheet's session starts ask, as on the screen [SES-02, SES-07]. */}
      {act.options && view.data ? <SessionOptions spec={act.options} config={view.data.config} onStart={act.startWithChoice} onClose={act.closeOptions} /> : null}
      {act.placing ? <CodeRepoPicker issueRepo={act.placing.target.repo} missing={act.placing.missing} onPick={act.place} onClose={act.cancelPlacing} /> : null}
    </>
  );
}

const isWrap = (item: Item): item is WrapItem => item.section === "wrap" && !!item.wrap;

// The card's sheet, where every action is, with what the card knows beside it.
function CardPill({ footer, actions }: { footer: Shown; actions: Actions }) {
  const sheets = useItemSheets(footer.item, actions, waitChips(footer.item, false, actions.config.waitingTooLongDays), false);
  return (
    <ItemPill footer={footer} onOpen={sheets.open}>
      {sheets.confirm ? <ConfirmBar {...sheets.confirm} /> : null}
      {sheets.overlay}
    </ItemPill>
  );
}

// Finished work's sheet, as its Wrap up row has it: Archive, or Close and Keep open for an issue to close [ATT-22, ATT-24].
function WrapPill({
  footer,
  item,
  actions,
  wrap,
}: {
  footer: Shown;
  item: WrapItem;
  actions: Actions;
  wrap: Pick<WrapSheetProps, "fixture" | "onArchive" | "onCloseIssue" | "onKeepOpen" | "onStartSession">;
}) {
  const { busy, agents, viewer, openAgent, fetchDetails } = actions;
  const sheets = useWrapSheets(item, { busy, agents, viewer, openAgent, fetchDetails, ...wrap }, false);
  return (
    <ItemPill footer={footer} onOpen={sheets.open}>
      {sheets.overlay}
    </ItemPill>
  );
}

// The item, by number, title and why it's there; muted while it's out of my hands [ATT-11]. Tapping it opens the card's
// sheet over the chat, with what the card knows beside it.
function ItemPill({ footer, onOpen, children }: { footer: Shown; onOpen: () => void; children: ReactNode }) {
  const styles = useStyles();
  const { item, title, status, mine } = footer;
  const { hosts } = usePlaces();
  const { pr } = wordsAt(item.target.repo, hosts);
  // On a phone only the item's own number, so the title keeps the room; the sheet names the rest.
  const refs = styles.compact ? footer.refs.slice(0, 1) : footer.refs;
  const color = mine ? styles.c.foreground : styles.c.foregroundMuted;
  return (
    <>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Details for ${refs.map((ref) => `${ref.kind === "pr" ? pr : "issue"} ${ref.label}`).join(", ")}: ${title}`}
          onPress={onOpen}
          style={({ pressed }) => [PILL, { borderColor: styles.c.border, flexShrink: 1, minWidth: 0, opacity: pressed ? 0.8 : 1 }]}
        >
          {refs.map((ref, at) => {
            // In the card's colors: the item as its card marks it, the PR its actions apply to as its stack row does [ATT-05].
            const row = item.children.find((child) => child.url === ref.url);
            const mark: CardProps["mark"] = at === 0 ? stateMark(item) : row ? stackMark(row) : { icon: "pr", tone: "good" };
            return (
              <View key={ref.url} style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <TablerIcon name={mark.icon} size={14} color={githubColor(styles, mark.color) ?? toneColor(styles, mark.tone)} />
                <Text style={[PILL_TEXT, { color }]}>{ref.label}</Text>
              </View>
            );
          })}
          <Text style={[PILL_TEXT, { color, flexShrink: 1 }]} numberOfLines={1}>
            {title}
          </Text>
          {/* Why it's there stays whole; the title gives way. */}
          <Text style={[PILL_TEXT, { color: styles.c.foregroundMuted, flexShrink: 0 }]}>· {status}</Text>
          <TablerIcon name="chevronRight" size={14} color={styles.c.foregroundMuted} />
        </Pressable>
      </View>
      {children}
    </>
  );
}

function UndoPill({ onPress }: { onPress: () => void }) {
  const { c, action } = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Undo"
      onPress={onPress}
      style={({ pressed }) => [PILL, { flexShrink: 0, borderColor: mix(action, c.border, 0.35), backgroundColor: mix(action, c.surface0, 0.12), opacity: pressed ? 0.8 : 1 }]}
    >
      <Text style={[PILL_TEXT, { color: action }]}>Undo</Text>
    </Pressable>
  );
}

const REVEAL_MS = 200;

// Comes and goes by opening and closing its height as it fades, so the chat above slides instead of jumping. What's inside
// is measured where it can't push anything; while it goes it keeps what it last showed.
function Reveal({ shown, children }: { shown: boolean; children: ReactNode }) {
  const progress = useAnimatedValue(shown ? 1 : 0);
  const [height, setHeight] = useState(0);
  const [present, setPresent] = useState(shown);
  const [kept, setKept] = useState(children);
  if (shown && kept !== children) setKept(children);
  if (shown && !present) setPresent(true);
  useEffect(() => {
    const run = Animated.timing(progress, { toValue: shown ? 1 : 0, duration: REVEAL_MS, easing: Easing.out(Easing.cubic), useNativeDriver: false });
    run.start(({ finished }) => finished && !shown && setPresent(false));
    return () => run.stop();
  }, [shown, progress]);
  if (!present) return null;
  return (
    <Animated.View
      style={{
        overflow: "hidden",
        opacity: progress,
        height: progress.interpolate({ inputRange: [0, 1], outputRange: [0, height] }),
      }}
    >
      <Animated.View
        onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
        style={{ position: "absolute", left: 0, right: 0, top: 0, transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }] }}
      >
        {shown ? children : kept}
      </Animated.View>
    </Animated.View>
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
