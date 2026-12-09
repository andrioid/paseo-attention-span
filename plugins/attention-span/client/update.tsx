import { openExternalUrl } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Platform, Text, View } from "react-native";
import type { FeedStatus } from "../shared/attention";
import { feedLine } from "../shared/hosts";
import type { SetupStatus } from "../shared/setup";
import type { UpdateNotice as Notice } from "../shared/update";
import { useCalls } from "./calls";
import { ActionSheet } from "./sheet";
import { UPDATE_RPCS, updateActions, updateQuery } from "./update-notice";
import { Button, TablerIcon, useCopy, useStyles } from "./ui";

const MONO = Platform.select({ ios: "Menlo", default: "monospace" });
const FROM: Record<Notice["source"], string> = { registry: "the Paseo plugin registry", npm: "npm", git: "GitHub" };

// A newer version, what changed, Update, and Not now until the next one [UPD-01].
// Update runs `paseo plugin update` on the daemon, which installs it and restarts the plugin; the app then loads the new
// version. Once the restart is done, the check says it's current and the notice goes.
export function UpdateNotice() {
  const styles = useStyles();
  const toast = useToast();
  const copy = useCopy();
  const queryClient = useQueryClient();
  const calls = useCalls(UPDATE_RPCS);
  const [updating, setUpdating] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const { data: notice } = useQuery(updateQuery(queryClient, calls, updating));
  const { update: apply, notNow: skip } = updateActions(queryClient, calls);
  if (!notice) return null;
  const busy = updating && !notice.error;

  const update = async () => {
    setUpdating(true);
    try {
      await apply(notice.latest);
    } catch (error) {
      setUpdating(false);
      toast.error(`Updating failed: ${(error as Error).message}`);
    }
  };

  const notNow = async () => {
    setSkipping(true);
    try {
      await skip(notice.latest);
    } catch (error) {
      toast.error(`Couldn't put it off: ${(error as Error).message}`);
    } finally {
      setSkipping(false);
    }
  };

  return (
    <View style={styles.panel} accessibilityRole="summary" accessibilityLiveRegion="polite">
      <View style={styles.row}>
        <TablerIcon name="update" size={16} color={styles.action} />
        <Text style={styles.title}>Attention Span {notice.latest} is out</Text>
      </View>
      {notice.error ? (
        <>
          <Text style={styles.danger}>Updating failed: {notice.error}</Text>
          <Text style={styles.muted}>To see more, run this where Paseo's daemon runs:</Text>
          <Text selectable style={[styles.text, { fontFamily: MONO, fontSize: 13 }]}>
            {notice.command}
          </Text>
        </>
      ) : (
        <Text style={styles.muted}>
          {busy
            ? `Installing it from ${FROM[notice.source]}. Attention Span restarts when it's done.`
            : `You have ${notice.current}. Update installs it from ${FROM[notice.source]} and restarts Attention Span, which takes a few seconds.`}
        </Text>
      )}
      <View style={styles.wrap}>
        <Button label={busy ? "Updating…" : notice.error ? "Try again" : "Update"} icon="update" variant="solid" busy={busy} onPress={() => void update()} />
        {notice.error ? <Button label="Copy command" icon="copy" onPress={() => copy(notice.command, "Copied the update command")} /> : null}
        <Button label="What's new" icon="github" onPress={() => void openExternalUrl(notice.notes)} />
        {busy ? null : (
          <Button label="Not now" variant="ghost" accessibilityLabel={`Not now: hide until a version newer than ${notice.latest}`} busy={skipping} disabled={skipping} onPress={() => void notNow()} />
        )}
      </View>
    </View>
  );
}

const LOG_COMMAND = "paseo plugin logs attention-span";

// That the lists aren't all they should be, and behind Details, why.
export function FeedLine({ feed, setup }: { feed: FeedStatus; setup?: SetupStatus }) {
  const styles = useStyles();
  const copy = useCopy();
  const [open, setOpen] = useState(false);
  const line = feedLine(feed, setup);
  if (!line) return null;
  const said = (problem: string) => (
    <Text key={problem} selectable style={styles.text}>
      {problem}
    </Text>
  );
  const lacked = line.lacked.length
    ? [
        <Text key="lacked" style={styles.muted}>
          The list shown also lacked:
        </Text>,
        ...line.lacked.map(said),
      ]
    : [];
  const details = [
    ...line.problems.map(said),
    ...lacked,
    <Text key="log" style={styles.muted}>
      The log says more. Run this on the machine that runs Paseo:
    </Text>,
  ];
  return (
    <View style={{ gap: 4 }} accessibilityLiveRegion="polite">
      <View style={styles.row}>
        <Text style={feed.error && !feed.waiting ? styles.danger : styles.muted}>{line.text}</Text>
        <Button label="Details" variant="ghost" onPress={() => setOpen(true)} />
      </View>
      {line.plain.map((text) => (
        <Text key={text} style={styles.danger}>
          {text}
        </Text>
      ))}
      {open ? (
        <ActionSheet
          title={line.text}
          top={details}
          entries={[{ key: "log", icon: "copy", label: "Copy command", detail: LOG_COMMAND, onPress: () => copy(LOG_COMMAND, "Copied the log command") }]}
          bottom={null}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}
