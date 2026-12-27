import { openExternalUrl } from "@getpaseo/plugin/client";
import { useState } from "react";
import { useHold } from "./held";
import { type InProgressEntry, type StartedIssue } from "../shared/in-progress";
import { sessionSignal } from "../shared/item-view";
import { issueUrl } from "../shared/identity";
import { numberOf } from "../shared/words";
import { providerAt } from "../shared/systems";
import { CardList, CardRow } from "./card";
import { issueDetailsQueries, useDetails } from "./details";
import type { Actions } from "./item-actions";
import { ItemRow } from "./item-row";
import { IssueRow, type IssueRowProps } from "./next-up";
import { PlaceMeta } from "./entity";
import { usePlaces } from "./places";
import { sessionEntry } from "./session-menu";
import { ActionSheet, DetailLines, githubEntry, type SheetEntry, usePrefetchOnRest } from "./sheet";

// In progress: my drafts and the issues I started, in one list, whatever waits on me first [PRS-05, SES-11].
export function InProgress({ entries, actions, issueRow }: { entries: InProgressEntry[]; actions: Actions; issueRow: IssueRowProps }) {
  return (
    <CardList>
      {entries.map((entry, index) =>
        entry.kind === "draft" ? (
          <ItemRow key={entry.item.key} item={entry.item} first={index === 0} actions={actions} />
        ) : entry.started.issue ? (
          // Next up's card, so its sheet keeps Unclaim and Close issue; it's mine to unclaim once assigned [NXT-07].
          <IssueRow key={entry.started.key} issue={entry.started.issue} claim={!entry.started.assigned} first={index === 0} {...issueRow} />
        ) : (
          <PlainIssueRow key={entry.started.key} started={entry.started} first={index === 0} viewer={issueRow.viewer} fetchDetails={issueRow.fetchDetails} onOpenAgent={issueRow.onOpenAgent} />
        ),
      )}
    </CardList>
  );
}

// An issue Next up doesn't know, assigned to someone else or outside where it looks: what its session says, until a PR
// that closes it gives it a full card. Like every card, › and a tap open its sheet [ATT-06, SES-11].
function PlainIssueRow({ started, first, viewer, fetchDetails, onOpenAgent }: { started: StartedIssue; first: boolean } & Pick<IssueRowProps, "viewer" | "fetchDetails" | "onOpenAgent">) {
  const session = started.sessions[0];
  const place = { kind: "issue" as const, repo: started.repo, number: started.number };
  const title = session.title ?? `Issue ${numberOf(place, viewer?.hosts)}`;
  const { open, overlay } = usePlainIssueSheet(started, title, { fetchDetails, onOpenAgent });
  const prefetch = usePrefetchOnRest(issueDetailsQueries(started, fetchDetails));
  return (
    <CardRow
      first={first}
      mark={{ icon: "issue", tone: "neutral" }}
      title={title}
      meta={{ place: { ...place, viewer }, signals: [sessionSignal(session)] }}
      onOpen={open}
      hover={prefetch}
      primary={{ label: "Open session", icon: "agent", onPress: () => onOpenAgent(session.id) }}
      secondary={[{ label: `Details for ${numberOf(place, viewer?.hosts)}`, icon: "chevronRight", onPress: open }]}
      overlay={overlay}
    />
  );
}

// The plain card's sheet; a session's chat footer opens it too, without the sessions, as a chat can't switch to them [SES-12].
export function usePlainIssueSheet(started: StartedIssue, title: string, props: Pick<IssueRowProps, "fetchDetails" | "onOpenAgent">, opensSessions = true) {
  const [sheet, setSheet] = useState(false);
  useHold(sheet);
  const overlay = sheet ? <PlainIssueSheet started={started} title={title} opensSessions={opensSessions} {...props} onClose={() => setSheet(false)} /> : null;
  return { open: () => setSheet(true), overlay };
}

// Its sessions, then the issue where it is, then what the sheet fetches [ATT-06, SES-03].
function PlainIssueSheet({
  started,
  title,
  opensSessions,
  fetchDetails,
  onOpenAgent,
  onClose,
}: { started: StartedIssue; title: string; opensSessions: boolean; onClose: () => void } & Pick<IssueRowProps, "fetchDetails" | "onOpenAgent">) {
  const details = useDetails(issueDetailsQueries(started, fetchDetails));
  const close = (then: () => void) => () => (onClose(), then());
  const { hosts } = usePlaces();
  const place = { kind: "issue" as const, repo: started.repo, number: started.number };
  const url = issueUrl(place, providerAt(place.repo, hosts));
  const entries: SheetEntry[] = [
    ...(opensSessions ? started.sessions : []).map((agent) => sessionEntry(agent, "Continue session", (agentId) => close(() => onOpenAgent(agentId))(), started.sessions)),
    ...(url ? [githubEntry({ ...place, url }, (link) => close(() => void openExternalUrl(link))(), hosts)] : []),
  ];
  return (
    <ActionSheet
      title={title}
      onClose={onClose}
      top={<PlaceMeta place={{ ...place, viewer: null }} facts={[]} chips={[]} />}
      entries={entries}
      bottom={<DetailLines details={details.data} loading={details.isLoading} error={details.error} of={place} expected={0} />}
    />
  );
}
