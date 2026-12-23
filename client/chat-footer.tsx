import { display } from "./preferences";
import { PersonWait } from "./person-wait";
import { ACTION_AT, mergedItem } from "../shared/sidebar";
import { usePaseo, useSettings, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode, useEffect, useId, useState, useSyncExternalStore } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { type AttentionView, type Item, type NextUpIssue, type WrapItem } from "../shared/attention";
import { type ChatFooter as Shown, chatFooter } from "../shared/chat-footer";
import type { StartedIssue } from "../shared/in-progress";
import { waitChips } from "../shared/item-view";
import { wordsAt } from "../shared/systems";
import { useAnimatedValue } from "./animated-value";
import { type CardProps, ConfirmBar } from "./card";
import { githubColor } from "./entity";
import { useFollowView, useView } from "./data";
import { type Actions, useItemActions } from "./item-actions";
import { usePlainIssueSheet } from "./in-progress";
import { useItemSheets } from "./item-row";
import { stackMark, stateMark } from "./mark";
import { type IssueRowProps, issueMark, useIssueSheets } from "./next-up";
import { CodeRepoPicker, SessionOptions } from "./pickers";
import { usePlaces, ViewPlaces } from "./places";
import { useSessions } from "./sessions";
import { useWrapSheets, type WrapSheetProps } from "./wrap-up";
import { StateIcon, mix, tint, useHover, StylesProvider, TablerIcon, toneColor, useStyles } from "./ui";

// At the bottom of a session's chat: the item it works on and why it's there, opening its card's sheet [SES-12].
export function ChatFooter({ theme, layout, agentId }: PluginChatFooterItemProps) {
  const prefs = useSettings(display);
  if (prefs.status === "ready" && !prefs.values.footer) return null;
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
  // The view as the app holds it; one footer follows the server's changes for them all.
  const view = useView();
  const sessions = useSessions(view.data);
  const act = useSessionActions(view, agentId);
  const footer = view.data && sessions.data ? chatFooter(view.data, sessions.data, agentId) : null;
  const actions = view.data && sessions.data ? act.itemActions(view.data, sessions.data) : null;
  return (
    <>
      <SessionFeed />
      <Reveal shown={!!(footer && actions) || act.undoable.length > 0}>
        <View style={FRAME}>
          {footer && actions && view.data ? <SessionPill footer={footer} view={view.data} actions={actions} act={act} /> : null}
          <SessionUndo act={act} />
        </View>
      </Reveal>
      {act.options && view.data ? <SessionOptions spec={act.options} config={view.data.config} onStart={act.startWithChoice} onClose={act.closeOptions} /> : null}
      {act.placing ? <CodeRepoPicker placing={act.placing} onPick={act.place} onClose={act.cancelPlacing} /> : null}
    </>
  );
}

// A successful action belongs to the session that opened the sheet, even when another chat is selected.
export function useSessionActions(view: { data?: AttentionView }, agentId?: string) {
  const paseo = usePaseo();
  return useItemActions(view, undefined, () => {
    if (agentId && !view.data?.fixture)
      void paseo.agents
        .ref(agentId)
        .setMetadata({ [ACTION_AT]: new Date().toISOString() })
        .catch(() => {});
  });
}

export function SessionUndo({ act }: { act: ReturnType<typeof useItemActions> }) {
  const styles = useStyles();
  return act.undoable.map((row) => (
    <View key={row.id} style={[styles.row, { gap: 6 }]}>
      <View style={[PILL, { borderColor: styles.c.border, flexShrink: 1 }]}>
        <Text style={[PILL_TEXT, { color: styles.c.foregroundMuted, flexShrink: 1 }]} numberOfLines={1}>
          {row.text}
        </Text>
      </View>
      <UndoPill label={row.label} onPress={() => act.undo(row)} />
    </View>
  ));
}

type SidebarLayout = (button: ReactNode, wait: ReactNode) => ReactNode;
const PillContext = createContext<{ view: AttentionView; sidebar?: SidebarLayout; onInspect?: () => void } | null>(null);
// Chat and sidebar share a single reference control and card, independent of the selected session [NAV-10].
export function SessionPill({
  footer,
  actions,
  view,
  act,
  onInspect,
  children,
}: {
  children?: SidebarLayout;
  footer: Shown;
  actions: Actions;
  view: AttentionView;
  act: ReturnType<typeof useItemActions>;
  onInspect?: () => void;
}) {
  return (
    <PillContext.Provider value={{ view, sidebar: children, onInspect }}>
      {footer.started ? (
        <StartedPill
          footer={footer}
          started={footer.started}
          issueRow={{ agents: actions.agents, viewer: actions.viewer, busy: act.busy, fetchDetails: act.fetchDetails, onOpenAgent: act.openAgent, ...act.issueActions }}
        />
      ) : isWrap(footer.item) ? (
        <WrapPill
          footer={footer}
          item={footer.item}
          actions={actions}
          wrap={{
            ...act.askActions,
            fixture: !!view.fixture,
            onArchive: (item, confirm, terminals) => act.archiveRows([item], confirm, item.key, terminals),
          }}
        />
      ) : (
        <CardPill footer={footer} actions={actions} />
      )}
    </PillContext.Provider>
  );
}

const isWrap = (item: Item): item is WrapItem => item.section === "wrap" && !!item.wrap;

type CardShown = Shown & { item: Item };

// The card's sheet, where every action is, with what the card knows beside it.
function CardPill({ footer, actions }: { footer: CardShown; actions: Actions }) {
  const sheets = useItemSheets(footer.item, actions, waitChips(footer.item, false, actions.config.waitingTooLongDays), false);
  return (
    <ItemPill footer={footer} marks={cardMarks(footer)} onOpen={sheets.open}>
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
  footer: CardShown;
  item: WrapItem;
  actions: Actions;
  wrap: Pick<WrapSheetProps, "fixture" | "onArchive" | "onCloseIssue" | "onKeepOpen" | "onStartSession">;
}) {
  const { busy, agents, viewer, openAgent, fetchDetails } = actions;
  const sheets = useWrapSheets(item, { busy, agents, viewer, openAgent, fetchDetails, ...wrap }, false);
  return (
    <ItemPill footer={footer} marks={cardMarks(footer)} onOpen={sheets.open}>
      {sheets.overlay}
    </ItemPill>
  );
}

// An issue I started with no card yet: In progress's card's sheet, Next up's where it knows the issue, else the plain one
// [SES-11].
function StartedPill({ footer, started, issueRow }: { footer: Shown; started: StartedIssue; issueRow: IssueRowProps }) {
  return started.issue ? (
    <NextUpIssuePill footer={footer} issue={started.issue} claim={!started.assigned} issueRow={issueRow} />
  ) : (
    <PlainIssuePill footer={footer} started={started} issueRow={issueRow} />
  );
}

function NextUpIssuePill({ footer, issue, claim, issueRow }: { footer: Shown; issue: NextUpIssue; claim: boolean; issueRow: IssueRowProps }) {
  const sheets = useIssueSheets(issue, claim, issueRow, false);
  return (
    <ItemPill footer={footer} marks={[issueMark(issue)]} onOpen={sheets.open}>
      {sheets.confirm ? <ConfirmBar {...sheets.confirm} /> : null}
      {sheets.overlay}
    </ItemPill>
  );
}

function PlainIssuePill({ footer, started, issueRow }: { footer: Shown; started: StartedIssue; issueRow: IssueRowProps }) {
  const sheet = usePlainIssueSheet(started, footer.title, issueRow, false);
  return (
    <ItemPill footer={footer} marks={[{ icon: "issue", tone: "neutral" }]} onOpen={sheet.open}>
      {sheet.overlay}
    </ItemPill>
  );
}

// In the card's colors: the item as its card marks it, the PR its actions apply to as its stack row does [ATT-05].
function cardMarks({ item, refs }: CardShown): CardProps["mark"][] {
  return refs.map((ref, at) => {
    const row = item.children.find((child) => child.url === ref.url);
    return at === 0 ? stateMark(item) : row ? stackMark(row) : { icon: "pr", tone: "good" };
  });
}

// The item, by number, title and why it's there; muted while it's out of my hands [ATT-11]. Tapping it opens the card's
// sheet over the chat, with what the card knows beside it.
function ItemPill({ footer, marks, onOpen, children }: { footer: Shown; marks: CardProps["mark"][]; onOpen: () => void; children: ReactNode }) {
  const styles = useStyles();
  const { repo, title, status, mine } = footer;
  const { hosts } = usePlaces();
  const { pr } = wordsAt(repo, hosts);
  const { view, sidebar, onInspect } = useContext(PillContext)!;
  const inspect = () => {
    onInspect?.();
    onOpen();
  };
  const refs = footer.refs;
  const [width, setWidth] = useState(0);
  const person = !!footer.item?.wait && footer.item.waitingOn?.some((w) => !w.bot);
  const short = !!sidebar || (width > 0 && width < (person ? 490 : 320));
  const { hover, hovered } = useHover();
  const [focused, focus] = useState(false);
  const color = sidebar || mine ? styles.c.foreground : styles.c.foregroundMuted;
  const pill = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Details for ${refs.map((ref) => `${ref.kind === "pr" ? pr : "issue"} ${ref.label}`).join(", ")}: ${title}`}
      onPress={inspect}
      {...hover}
      onFocus={() => focus(true)}
      onBlur={() => focus(false)}
      style={({ pressed }) => [
        sidebar
          ? {
              ...styles.row,
              cursor: "pointer",
              gap: 6,
              paddingVertical: 3,
              paddingHorizontal: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: focused ? styles.c.foregroundMuted : hovered ? tint(styles.c.foreground, 0.3) : "transparent",
              backgroundColor: tint(styles.c.foreground, pressed ? 0.25 : hovered || focused ? 0.16 : 0.08),
            }
          : { ...PILL, borderColor: styles.c.border },
        { flexShrink: sidebar ? 0 : 1, minWidth: 0, opacity: pressed ? 0.8 : 1 },
      ]}
    >
      {footer.check ? <StateIcon state={footer.check} /> : null}
      {refs.map((ref, at) => {
        const mark = marks[at];
        return (
          <View key={ref.url} style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
            <TablerIcon name={mark.icon} size={14} color={githubColor(styles, mark.color) ?? toneColor(styles, mark.tone)} />
            <Text style={[PILL_TEXT, { color }]}>{ref.label}</Text>
          </View>
        );
      })}
      {!short ? (
        <Text style={[PILL_TEXT, { color, flexShrink: 1 }]} numberOfLines={1}>
          {title}
        </Text>
      ) : null}
      {!sidebar && !person ? (
        <Text style={[PILL_TEXT, { color: styles.c.foregroundMuted }]} numberOfLines={1}>
          · {mergedItem(footer) ? "Merged" : status}
        </Text>
      ) : null}
      {!sidebar ? <TablerIcon name="chevronRight" size={14} color={styles.c.foregroundMuted} /> : null}
    </Pressable>
  );

  const wait = person && footer.item ? <PersonWait item={footer.item} view={view} open={inspect} compact={!!sidebar} /> : null;
  return (
    <>
      {sidebar ? (
        sidebar(pill, wait)
      ) : (
        <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={styles.wrap}>
          {pill}
          {wait}
        </View>
      )}
      {children}
    </>
  );
}

function UndoPill({ label = "Undo", onPress }: { label?: string; onPress: () => void }) {
  const { c, action } = useStyles();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [PILL, { flexShrink: 0, borderColor: mix(action, c.border, 0.35), backgroundColor: mix(action, c.surface0, 0.12), opacity: pressed ? 0.8 : 1 }]}
    >
      <Text style={[PILL_TEXT, { color: action }]}>{label}</Text>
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

// One stream follows server changes for every footer and the sidebar [FRESH-01].
export function SessionFeed() {
  const leads = useLead(useQueryClient(), useId());
  return leads ? <Follow /> : null;
}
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
