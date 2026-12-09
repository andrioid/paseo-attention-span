import { openExternalUrl } from "@getpaseo/plugin/client";
import { Markdown, Modal } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Animated, Platform, Pressable, Text, View } from "react-native";
import { useAnimatedValue } from "./animated-value";
import type { Chip, Hosts, ItemDetails, Target } from "../shared/attention";
import { type BesideIssue, openLabels } from "../shared/item-view";
import type { FilterGroup, FilterOption } from "../shared/next-up-filter";
import { numberOf } from "../shared/words";
import { wordsAt } from "../shared/systems";
import { type ItemQueries, prefetchDetails } from "./details";
import { githubColor } from "./entity";
import { type IconName, providerIcon } from "./icons";
import { PlacesProvider, usePlaces } from "./places";
import { Button, CheckRow, Hint, HintArea, KeepStyles, LINE_HEIGHT, REST_MS, Signal, Skeleton, TablerIcon, toneColor, useCopy, useHover, useStyles } from "./ui";

// Every dialog and sheet in the plugin is Paseo's Modal: a bottom sheet on phones, a dialog on desktop.
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const styles = useStyles();
  const places = usePlaces();
  return (
    <Modal title={title} open onOpenChange={(open) => (open ? null : onClose())}>
      <Modal.Content>
        <KeepStyles styles={styles}>
          <PlacesProvider places={places}>{children}</PlacesProvider>
        </KeepStyles>
      </Modal.Content>
    </Modal>
  );
}

// A filter's ticks in groups, applied right away: Next up's sources, projects and scopes, and what History's weeks show
// [NXT-03, NXT-09, HIS-07].
export function FilterSheet<K extends string>({
  groups,
  onToggle,
  onClear,
  onClose,
}: {
  groups: (Omit<FilterGroup, "kind"> & { kind: K })[];
  onToggle: (kind: K, id: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const styles = useStyles();
  const any = groups.some((group) => group.active.length > 0);
  return (
    <Dialog title="Filter" onClose={onClose}>
      {groups.map((group) => (
        <View key={group.title} style={{ gap: 6 }}>
          <Text style={styles.muted}>{group.title}</Text>
          <View style={[styles.card, { backgroundColor: styles.c.surface2 }]}>
            {group.options.map((option, index) => (
              <FilterRow
                key={`${option.id}:${option.strong ? "project" : "leaf"}`}
                option={option}
                state={option.state ?? (group.active.includes(option.id) ? "on" : "off")}
                first={index === 0}
                onPress={() => onToggle(group.kind, option.id)}
              />
            ))}
          </View>
        </View>
      ))}
      <View style={[styles.row, { justifyContent: "flex-end" }]}>
        <Button label="Clear" variant="ghost" disabled={!any} onPress={onClear} />
        <Button label="Done" variant="solid" onPress={onClose} />
      </View>
    </Dialog>
  );
}

function FilterRow({ option, state, first, onPress }: { option: FilterOption; state: "on" | "partial" | "off"; first: boolean; onPress: () => void }) {
  const styles = useStyles();
  const { hovered, hover } = useHover();
  const color = githubColor(styles, option.color);
  return (
    <CheckRow
      checked={state === "partial" ? "mixed" : state === "on"}
      label={option.label}
      disabled={option.disabled}
      onPress={onPress}
      {...hover}
      style={({ pressed }) => [
        styles.row,
        { paddingVertical: 10, paddingRight: 12, paddingLeft: option.indent ? 40 : 12, backgroundColor: !option.disabled && (pressed || hovered) ? styles.c.border : "transparent" },
        first ? null : { borderTopWidth: 1, borderTopColor: styles.c.surface1 },
        option.disabled ? { opacity: 0.65 } : null,
      ]}
    >
      {option.indent ? (
        <View
          style={{ width: 8, height: 8, borderRadius: 4, ...(option.color ? { backgroundColor: color ?? styles.c.foregroundMuted } : { borderWidth: 1.5, borderColor: styles.c.foregroundMuted }) }}
        />
      ) : null}
      <Text style={[styles.text, { flex: 1 }, option.strong ? { fontWeight: "600" } : null, option.dim ? { opacity: 0.45 } : null]}>{option.label}</Text>
      {option.note ? <Text style={styles.muted}>{option.note}</Text> : null}
    </CheckRow>
  );
}

// Tapping a card opens its sheet at once: what the card knows, every action saying what it will do, then what's fetched.
// Fetched details go last, so the actions don't move when they arrive. A bottom sheet on phones, a dialog on desktop [ATT-06].

export interface SheetEntry {
  key: string;
  icon: IconName;
  label: string;
  detail?: string;
  // In place of `detail`, a line drawn in parts, like Rerun's count, checks and history [PRS-09].
  detailNode?: ReactNode;
  // Said on hover, and to screen readers, for a line that can't show everything [ATT-19].
  hint?: string;
  // What screen readers say in place of the label, where the label alone doesn't say what it opens.
  accessibilityLabel?: string;
  // A line that changes while the sheet is open, so screen readers say it when it does.
  live?: boolean;
  disabled?: boolean;
  onPress: () => void;
  // A copy icon at the end of the line, so copying adds no line to the sheet [ATT-15].
  copy?: { text: string; label: string; done: string };
  // A second half with the same weight, like an issue's PR beside the issue: side by side, or one above the other on
  // phones, so neither half is cut short [ATT-12].
  beside?: Pick<SheetEntry, "icon" | "label" | "detail" | "accessibilityLabel" | "onPress" | "copy">;
  // A running session's state at the end of the line: the line opens it [SES-03, ATT-07].
  badge?: Chip;
  // Muted, for a line that's there on purpose but rarely wanted, like starting another session.
  quiet?: boolean;
  // Taking the item off my list or giving it up (Dismiss, Unclaim, Close): kept apart below the work, icons quiet.
  housekeeping?: boolean;
}

export function ActionSheet({ title, top, entries, bottom, onClose }: { title: string; top: ReactNode; entries: SheetEntry[]; bottom: ReactNode; onClose: () => void }) {
  const work = entries.filter((entry) => !entry.housekeeping);
  const housekeeping = entries.filter((entry) => entry.housekeeping);
  return (
    <Dialog title={title} onClose={onClose}>
      <HintArea style={{ gap: 10 }}>{top}</HintArea>
      <View style={{ gap: 10 }}>
        <EntryGroup entries={work} />
        <EntryGroup entries={housekeeping} />
      </View>
      <View style={{ gap: 10 }}>{bottom}</View>
    </Dialog>
  );
}

// One block of lines. It doesn't clip, so a line's hint can float over the lines above it; each line rounds its own corners.
function EntryGroup({ entries }: { entries: SheetEntry[] }) {
  const styles = useStyles();
  if (entries.length === 0) return null;
  return (
    <HintArea style={[styles.card, { backgroundColor: styles.c.surface2, overflow: "visible" }]}>
      {entries.map((entry, index) => (
        <Entry key={entry.key} entry={entry} first={index === 0} last={index === entries.length - 1} />
      ))}
    </HintArea>
  );
}

const INNER_RADIUS = 11;

function Entry({ entry, first, last }: { entry: SheetEntry; first: boolean; last: boolean }) {
  const styles = useStyles();
  const beside = entry.beside;
  const stacked = !!beside && styles.compact;
  const line = first ? null : { borderTopWidth: 1, borderTopColor: styles.c.surface1 };
  if (!beside) {
    return (
      <View style={[styles.row, { gap: 0, alignItems: "stretch" }, line]}>
        <Half entry={entry} corners={{ topLeft: first, bottomLeft: last, topRight: first, bottomRight: last }} />
      </View>
    );
  }
  // Two halves: side by side with a short divider, or on phones one above the other with a line like the sheet's own.
  return (
    <View style={[stacked ? null : [styles.row, { gap: 0, alignItems: "stretch" }], line]}>
      <Half entry={entry} corners={stacked ? { topLeft: first, topRight: first } : { topLeft: first, bottomLeft: last }} />
      {stacked ? <View style={{ height: 1, backgroundColor: styles.c.surface1 }} /> : <View style={{ width: 1, marginVertical: 8, backgroundColor: styles.c.border }} />}
      <Half entry={{ key: `${entry.key}-beside`, ...beside }} corners={stacked ? { bottomLeft: last, bottomRight: last } : { topRight: first, bottomRight: last }} />
    </View>
  );
}

// A line's pressable part and its copy icon. The pressed and hovered fill follows the block's rounded corners where it
// touches them; the copy icon has its own fill at the right.
function Half({ entry, corners }: { entry: SheetEntry; corners: { topLeft?: boolean; bottomLeft?: boolean; topRight?: boolean; bottomRight?: boolean } }) {
  const styles = useStyles();
  const { hovered, hover } = useHover();
  const copy = useCopy();
  const muted = styles.c.foregroundMuted;
  const dim = entry.disabled || entry.quiet;
  const radius = {
    borderTopLeftRadius: corners.topLeft ? INNER_RADIUS : 0,
    borderBottomLeftRadius: corners.bottomLeft ? INNER_RADIUS : 0,
    borderTopRightRadius: corners.topRight && !entry.copy ? INNER_RADIUS : 0,
    borderBottomRightRadius: corners.bottomRight && !entry.copy ? INNER_RADIUS : 0,
  };
  const detail = entry.detailNode ?? (entry.detail ? <Text style={styles.muted}>{entry.detail}</Text> : null);
  return (
    <View style={[styles.row, { flex: 1, gap: 0, alignItems: "stretch", minWidth: 0 }]}>
      <Pressable
        accessibilityRole="button"
        // The button's name is all a screen reader says of it, so a hint goes in it too.
        accessibilityLabel={[entry.accessibilityLabel ?? entry.label, entry.hint].filter(Boolean).join(". ")}
        accessibilityState={{ disabled: !!entry.disabled }}
        disabled={entry.disabled}
        onPress={entry.onPress}
        {...hover}
        style={({ pressed }) => [
          styles.row,
          radius,
          { flex: 1, alignItems: "flex-start", paddingVertical: 10, paddingHorizontal: 12, backgroundColor: pressed || hovered ? styles.c.border : "transparent" },
        ]}
      >
        <View style={{ paddingTop: 1 }}>
          <TablerIcon name={entry.icon} size={16} color={dim || entry.housekeeping ? muted : styles.action} />
        </View>
        <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
          <Text style={{ color: dim ? muted : styles.c.foreground, fontSize: 14, fontWeight: entry.quiet ? "500" : "600" }}>{entry.label}</Text>
          {detail ? (
            <View accessibilityLiveRegion={entry.live ? "polite" : undefined}>
              {entry.hint ? (
                <Hint text={entry.hint} inline>
                  {detail}
                </Hint>
              ) : (
                detail
              )}
            </View>
          ) : null}
        </View>
        {entry.badge ? <Badge {...entry.badge} /> : null}
      </Pressable>
      {entry.copy ? (
        <View style={{ paddingHorizontal: 6, justifyContent: "center" }}>
          <Button icon="copy" variant="ghost" accessibilityLabel={entry.copy.label} onPress={() => copy(entry.copy!.text, entry.copy!.done)} />
        </View>
      ) : null}
    </View>
  );
}

// The line that opens an item where it is, for anything Attention Span doesn't cover [ATT-12], with its link to share [ATT-15].
// An issue with a PR has the PR beside it, with the same weight, so reaching the PR doesn't mean going through the issue;
// in a stack it's the PR the actions apply to, and says where it sits.
export function githubEntry(item: { kind: "pr" | "issue"; repo: string; number: number; url: string }, onOpen: (url: string) => void, hosts: Hosts | undefined, pr?: BesideIssue): SheetEntry {
  const { copy, beside, ...line } = openLabels(item, pr, hosts);
  const icon = providerIcon(item.repo, hosts);
  const entry = { key: "github", icon, ...line, onPress: () => onOpen(item.url), copy: { text: item.url, ...copy } };
  if (!beside) return entry;
  const { repo, copy: copyPr, ...half } = beside;
  return { ...entry, beside: { icon: providerIcon(repo, hosts), ...half, onPress: () => onOpen(pr!.url), copy: { text: pr!.url, ...copyPr } } };
}

// A state as a pill on a soft tint of its tone.
function Badge(chip: Chip) {
  const styles = useStyles();
  return (
    <View style={{ paddingVertical: 2, paddingHorizontal: 8, borderRadius: 99, overflow: "hidden" }}>
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: toneColor(styles, chip.tone), opacity: 0.16 }} />
      <Signal {...chip} />
    </View>
  );
}

// Resting the pointer on a card fetches its sheet's details ahead, best effort, so on desktop most sheets open complete.
// Tapping opens the sheet at once either way; what isn't in yet fills in [ATT-06, GH-01].
export function usePrefetchOnRest(queries: ItemQueries) {
  const client = useQueryClient();
  const rest = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(rest.current), []);
  return {
    onHoverIn: () => {
      clearTimeout(rest.current);
      rest.current = setTimeout(() => prefetchDetails(client, queries), REST_MS);
    },
    onHoverOut: () => clearTimeout(rest.current),
  };
}

// Whether something that was loading while it showed has just come in, rather than being there from the start.
export function useArrived(loading: boolean): boolean {
  const [waited, setWaited] = useState(loading);
  if (loading && !waited) setWaited(true);
  return waited && !loading;
}

// Lines that came in while the sheet was open fade in, rather than popping over their placeholders.
export function FadeIn({ active, children }: { active: boolean; children: ReactNode }) {
  const opacity = useAnimatedValue(active ? 0 : 1);
  useEffect(() => {
    if (active) Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: Platform.OS !== "web" }).start();
  }, [active, opacity]);
  return <Animated.View style={{ opacity, gap: 10 }}>{children}</Animated.View>;
}

// Skeletons show only once loading has taken this long, so a quick answer doesn't flash them; their room is held from the start.
const SKELETON_DELAY_MS = 150;

// The PR's size and the linked issues or PRs, once fetched. Until then skeleton lines hold the room of the lines the card
// expects (`expected`: a PR's size, the PRs it knows close an issue), so the sheet doesn't jump when they arrive [ATT-06].
// The issues a change closes, or the changes that close an issue. `sizeOf` names the PR the size is of, where the sheet is an issue's.
export function DetailLines({
  details,
  loading,
  error,
  of,
  expected,
  sizeOf,
}: {
  details?: ItemDetails;
  loading: boolean;
  error: unknown;
  of: { kind: "pr" | "issue"; repo: string };
  expected: number;
  sizeOf?: Pick<Target, "repo" | "number">;
}) {
  const styles = useStyles();
  const arrived = useArrived(loading);
  const { hosts } = usePlaces();
  const linked = { kind: of.kind === "issue" ? ("pr" as const) : ("issue" as const), repo: of.repo };
  const line = [styles.muted, { lineHeight: LINE_HEIGHT }];
  if (loading) return <Skeleton lines={expected} label="Loading details" delayMs={SKELETON_DELAY_MS} />;
  if (!details) return error ? <Text style={line}>Couldn't load details: {(error as Error).message}</Text> : null;
  const size = sizeText(details.size);
  return (
    <FadeIn active={arrived}>
      {details.description ? <Markdown>{details.description}</Markdown> : null}
      {size ? <Text style={line}>{sizeOf ? `${wordsAt(sizeOf.repo, hosts).pr} ${numberOf({ kind: "pr", ...sizeOf }, hosts)} · ${size}` : size}</Text> : null}
      {details.linked.map((link) => (
        <Pressable key={link.url} accessibilityRole="link" onPress={() => void openExternalUrl(link.url)}>
          <Text style={line} numberOfLines={1}>
            {linked.kind === "pr" ? wordsAt(of.repo, hosts).pr : "Closes"} {numberOf({ ...linked, number: link.number }, hosts)} {link.title} · {link.state.toLowerCase()}
          </Text>
        </Pressable>
      ))}
    </FadeIn>
  );
}

const sizeText = (size: ItemDetails["size"]) => (size ? `+${size.additions} −${size.deletions} · ${size.files} file${size.files === 1 ? "" : "s"}` : null);
