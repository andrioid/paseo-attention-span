import { TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { Chip, GithubColor } from "../shared/attention";
import type { IconName } from "./icons";
import { githubColor, type Place, PlaceMeta } from "./entity";
import { Button, CheckRow, HintArea, TablerIcon, toneColor, useStyles } from "./ui";

// Every card in every list has this anatomy; tabs fill it in with data and slots, not layout [ATT-05].
//
//   [mark]  title (2 lines at most)                 [actions]   ← desktop
//           #number · repo · when · signals
//           extra (slot)
//           [actions]                                           ← phone, labelled
//           confirm bar
//
// Tones follow the theme; merged PRs use GitHub's theme-aware purple.

export type Tone = Chip["tone"];

export interface CardAction {
  label: string;
  icon: IconName;
  onPress: () => void;
  // Defaults to the label.
  accessibilityLabel?: string;
  // Icon only, still in the main action's style, for an action whose icon says it all, like Got it's check [HIS-07].
  iconOnly?: boolean;
}

export interface ConfirmSpec {
  text: string;
  // A comment field whose text each choice receives.
  comment?: boolean;
  // A tick box, off at first, whose state each choice receives too, with what it leaves out beside it: Close's "Also close
  // #12" [PRS-16].
  option?: { label: string; note?: string };
  choices: { label: string; icon: IconName; solid?: boolean; onConfirm: (comment: string, option: boolean) => void }[];
  onCancel: () => void;
}

export interface CardProps {
  mark: { icon: IconName; tone: Tone; color?: GithubColor };
  title: string;
  // "#number · repo", then when it happened, then signals [ATT-05, ATT-20].
  meta: { place: Place; when?: string; signals: Chip[] };
  // Defaults to "<title>, more".
  accessibilityLabel?: string;
  // Tapping the card opens its sheet, at once [ATT-06].
  onOpen: () => void;
  // Resting the pointer on the card, to fetch its sheet's details ahead.
  hover?: { onHoverIn: () => void; onHoverOut: () => void };
  // The labelled main action; secondary ones are icon-only (›, copy).
  primary?: CardAction;
  secondary: CardAction[];
  // "working…" in place of the actions while a GitHub change runs.
  busy?: boolean;
  // Content only some lists have: tags, a quote, a stack line.
  extra?: ReactNode;
  confirm?: ConfirmSpec | null;
  // Sheets and pickers opened from the card.
  overlay?: ReactNode;
}

export function CardList({ children }: { children: ReactNode }) {
  const styles = useStyles();
  // Unclipped, so an action's hint can show above it on the first row.
  return <View style={[styles.card, { overflow: "visible" }]}>{children}</View>;
}

export function CardRow({ first, mark, title, meta, accessibilityLabel, onOpen, hover, primary, secondary, busy, extra, confirm, overlay }: CardProps & { first: boolean }) {
  const styles = useStyles();
  const actions = (
    <View style={styles.wrap}>
      {primary ? (
        <Button
          label={primary.iconOnly ? undefined : primary.label}
          accessibilityLabel={primary.accessibilityLabel ?? primary.label}
          icon={primary.icon}
          variant="calm"
          busy={busy}
          onPress={primary.onPress}
        />
      ) : busy ? (
        <ActivityIndicator size="small" color={styles.c.foregroundMuted} />
      ) : null}
      {/* On phones › and copy sit at the far edge, apart from the labelled action. */}
      {styles.compact && secondary.length ? <View style={{ flex: 1 }} /> : null}
      {secondary.map((action) => (
        <Button key={action.accessibilityLabel ?? action.label} icon={action.icon} variant="ghost" accessibilityLabel={action.accessibilityLabel ?? action.label} onPress={action.onPress} />
      ))}
    </View>
  );
  return (
    <View style={first ? null : styles.divider}>
      <View style={styles.item}>
        <Mark {...mark} />
        <HintArea style={styles.body}>
          <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? `${title}, more`} onPress={onOpen} {...hover} style={{ gap: 6 }}>
            <Text style={styles.title} numberOfLines={2}>
              {title}
            </Text>
            <PlaceMeta place={meta.place} facts={meta.when ? [meta.when] : []} chips={meta.signals} />
            {extra}
          </Pressable>
          {/* On phones the actions sit under the text, labelled, so mixed actions stay readable. */}
          {styles.compact ? actions : null}
          {confirm ? <ConfirmBar {...confirm} /> : null}
        </HintArea>
        {styles.compact ? null : actions}
      </View>
      {overlay}
    </View>
  );
}

// What the card is, as an icon on a softly tinted square.
export function Mark({ icon, tone, color: github }: CardProps["mark"]) {
  const styles = useStyles();
  const color = githubColor(styles, github) ?? toneColor(styles, tone);
  return (
    <View style={{ width: 30, height: 30, borderRadius: 8, alignItems: "center", justifyContent: "center" }}>
      <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 8, backgroundColor: color, opacity: 0.16 }} />
      <TablerIcon name={icon} size={17} color={color} />
    </View>
  );
}

// A change on GitHub asks first, on the card [SAFE-01].
export function ConfirmBar({ text, comment, option, choices, onCancel }: ConfirmSpec) {
  const styles = useStyles();
  const [value, setValue] = useState("");
  const [ticked, setTicked] = useState(false);
  return (
    <View style={styles.panel}>
      <Text style={styles.text}>{text}</Text>
      {comment ? <TextInput style={styles.input} placeholder="Closing comment (optional)" placeholderTextColor={styles.c.foregroundMuted} value={value} onChangeText={setValue} multiline /> : null}
      {option ? (
        <CheckRow checked={ticked} label={option.label} onPress={() => setTicked(!ticked)} style={[styles.row, { gap: 8 }]}>
          <Text style={styles.text}>{option.label}</Text>
          {option.note ? <Text style={[styles.text, { color: styles.c.foregroundMuted }]}>{option.note}</Text> : null}
        </CheckRow>
      ) : null}
      <View style={styles.wrap}>
        {choices.map((choice) => (
          <Button key={choice.label} label={choice.label} icon={choice.icon} variant={choice.solid ? "solid" : "plain"} onPress={() => choice.onConfirm(value, ticked)} />
        ))}
        <Button label="Cancel" variant="ghost" onPress={onCancel} />
      </View>
    </View>
  );
}
