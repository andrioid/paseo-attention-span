import { useState } from "react";
import { useHold } from "./held";
import { View, Text, Pressable } from "react-native";
import { type AttentionView, type Item, type WaitingOn, waitingKey } from "../shared/attention";
import { ago } from "../shared/format";
import { copyRequests, outstanding, requestLabel } from "../shared/follow-up";
import { waitingName } from "../shared/places";
import { Button, CheckRow, TablerIcon, useCopy, useStyles, useHover, tint } from "./ui";
import { Dialog } from "./sheet";

// Reviewer follow-up from chat [WAI-05, WAI-06].
export function PersonWait({ item, view, open }: { item: Item; view: AttentionView; open: () => void }) {
  const styles = useStyles();
  const { hover, hovered } = useHover();
  const [focused, focus] = useState(false);
  const [selected, select] = useState<WaitingOn | "choose" | null>(null);
  useHold(!!selected);
  const people = (item.waitingOn ?? []).filter((w) => !w.bot).sort((a, b) => a.since.localeCompare(b.since));
  if (!item.wait || !people.length) return null;
  const first = people[0];
  const reason = item.wait.reason ?? "reply";
  const who = people.length > 1 ? people.length + (reason.endsWith("review") ? " reviewers" : " people") : waitingName(first, view.waiting);
  const label = people.length > 1 ? who : who + " · " + reason;
  const description = people.length > 1 ? label + " · " + people.map((w) => waitingName(w, view.waiting)).join(", ") + " · " + reason : label;
  const duration = ago(first.since);
  const { c } = styles;
  const emphasis = focused || hovered;
  const color = item.wait.tooLong ? c.statusWarning : emphasis ? c.foreground : c.foregroundMuted;
  const pick = (who: WaitingOn) => {
    if (who.team) {
      select(null);
      open();
    } else select(who);
  };
  return (
    <>
      <Pressable
        {...hover}
        accessibilityRole="button"
        accessibilityLabel={"Waiting on " + description + " · " + duration}
        onFocus={() => focus(true)}
        onBlur={() => focus(false)}
        onPress={() => (people.length === 1 ? pick(first) : select("choose"))}
        style={({ pressed }) => [
          styles.row,
          {
            cursor: "pointer",
            alignSelf: "flex-start",
            gap: 4,
            maxWidth: "100%",
            borderWidth: 1,
            borderColor: focused ? c.foregroundMuted : hovered ? tint(c.foreground, 0.38) : c.border,
            backgroundColor: pressed ? tint(c.foreground, 0.15) : emphasis ? tint(c.foreground, 0.08) : "transparent",
          },
          { paddingHorizontal: 10, minHeight: 28, borderRadius: 16 },
        ]}
      >
        <Text style={[styles.muted, { flexShrink: 1 }]} numberOfLines={1}>
          {label} ·
        </Text>
        {item.wait.tooLong ? <TablerIcon name="hourglass" size={12} color={color} /> : null}
        <Text style={[styles.muted, { color }]}>{duration}</Text>
      </Pressable>
      {selected === "choose" ? (
        <Dialog title="Waiting on" onClose={() => select(null)}>
          {people.map((w) => (
            <Button key={waitingKey(w)} label={waitingName(w, view.waiting) + " · " + ago(w.since)} onPress={() => pick(w)} />
          ))}
        </Dialog>
      ) : selected ? (
        <Requests who={selected} view={view} close={() => select(null)} />
      ) : null}
    </>
  );
}

function Requests({ who, view, close }: { who: WaitingOn; view: AttentionView; close: () => void }) {
  const copy = useCopy();
  const styles = useStyles();
  const [excluded, setExcluded] = useState<string[]>([]);
  const items = outstanding(view, who);
  const picked = items.filter((i) => !excluded.includes(i.url));
  return (
    <Dialog title={waitingName(who, view.waiting)} onClose={close}>
      {items.length === 0 ? (
        <Text style={styles.muted}>No outstanding requests to copy.</Text>
      ) : (
        items.map((i) => {
          const checked = !excluded.includes(i.url);
          return (
            <CheckRow style={styles.row} key={i.url} label={i.title} checked={checked} onPress={() => setExcluded(checked ? [...excluded, i.url] : excluded.filter((url) => url !== i.url))}>
              <View style={{ flex: 1 }}>
                <Text style={styles.text}>{i.title}</Text>
                <Text style={styles.muted}>{requestLabel(i)}</Text>
              </View>
            </CheckRow>
          );
        })
      )}
      <Button
        icon="copy"
        label={"Copy list · " + picked.length}
        disabled={!picked.length}
        onPress={() => copy(copyRequests(picked), "Copied " + picked.length + (picked.length === 1 ? " link" : " links"))}
      />
    </Dialog>
  );
}
