import { openExternalUrl } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import { useHold } from "./held";
import { Text, View } from "react-native";
import { ago } from "../shared/format";
import { type AgentSummary, type Chip, type Hosts, type IssueCloseReason, matchSessions, type NextUpIssue, type ProjectInfo, type UnclaimedSource, type Viewer } from "../shared/attention";
import type { NextUpSource } from "../shared/config";
import { issueOffers, issueWaitSignal, sessionSignal } from "../shared/item-view";
import { closeReasons, numberOf } from "../shared/words";
import { wordsAt } from "../shared/systems";
import { CLEAR_FILTER, type FilterChange, nextUpFilter, repoGroups } from "../shared/next-up-filter";
import type { WorkKind } from "../shared/work";
import type { IconName } from "./icons";
import { type FetchDetails, issueDetailsQueries, useDetails } from "./details";
import { CardList, CardRow, type ConfirmSpec, type Tone } from "./card";
import { sessionEntry, startAnotherEntry } from "./session-menu";
import { ActionSheet, DetailLines, FilterSheet, githubEntry, type SheetEntry, usePrefetchOnRest } from "./sheet";
import { IssuePills, PlaceMeta, RepoText } from "./entity";
import { usePlaces } from "./places";
import { Still } from "./still";
import { Button, FilterButton, SectionHeader, TablerIcon, useStyles } from "./ui";

const KIND_ICONS: Record<WorkKind, IconName> = { bug: "bug", feature: "feature", epic: "epic", debt: "debt", task: "task" };

interface Props {
  // Nothing at all to show: nowhere to look yet, or nothing to pick up after a refresh that worked [NXT-13].
  calm: "setup" | "clear" | null;
  openSettings?: () => void;
  assigned: NextUpIssue[];
  unclaimed: NextUpIssue[];
  unclaimedFrom: UnclaimedSource;
  // Scopes I ticked in the filter; none means all [NXT-03].
  selected: string[];
  // Where Next up looks, and the sources I ticked; none means all [NXT-09].
  sources: NextUpSource[];
  selectedSources: string[];
  // The projects Next up's issues are on, and the statuses I ticked; none means all [NXT-03, NXT-12].
  projects: ProjectInfo[];
  selectedProjects: string[];
  // Change any filter or all at once, so Clear empties them in one go.
  onFilter: (change: FilterChange) => void;
  // Unclaimed grouped by repository, and turning it on or off [NXT-14].
  byRepo: boolean;
  onByRepo: (on: boolean) => void;
  agents: AgentSummary[];
  // Mine, so my repos show without the owner.
  viewer: Viewer | null;
  busy: ReadonlySet<string>;
  fetchDetails: FetchDetails;
  onStart: (issue: NextUpIssue, claim: boolean) => void;
  // The same, choosing the workspace, profile and prompt first [SES-02]; `label` names it.
  onOptions: (issue: NextUpIssue, claim: boolean, label: string) => void;
  // Claim without starting, or give an assigned issue back [NXT-07].
  onClaim: (issue: NextUpIssue, on: boolean) => void;
  // Close it, once I've confirmed the reason [NXT-11].
  onCloseIssue: (issue: NextUpIssue, reason: IssueCloseReason | undefined, comment: string) => void;
  onOpenAgent: (agentId: string) => void;
  // The New issue sheet [ISS-01].
  onNewIssue: () => void;
}

export type IssueRowProps = RowProps;

type RowProps = Omit<
  Props,
  | "calm"
  | "openSettings"
  | "assigned"
  | "unclaimed"
  | "unclaimedFrom"
  | "selected"
  | "sources"
  | "selectedSources"
  | "projects"
  | "selectedProjects"
  | "onFilter"
  | "byRepo"
  | "onByRepo"
  | "onNewIssue"
>;

// Assigned issues first [NXT-06], then unclaimed ones [NXT-01]; both already ranked by the server [NXT-02].
export function NextUpList({
  calm,
  openSettings,
  assigned,
  unclaimed,
  unclaimedFrom,
  selected,
  sources,
  selectedSources,
  projects,
  selectedProjects,
  onFilter,
  byRepo,
  onByRepo,
  onNewIssue,
  ...rowProps
}: Props) {
  const styles = useStyles();
  const filter = useMemo(
    () => nextUpFilter({ unclaimed, selected, sources, selectedSources, projects, selectedProjects }),
    [unclaimed, selected, sources, selectedSources, projects, selectedProjects],
  );
  const { shown, picked, groups } = filter;
  // Only with two repositories or more is there anything to group [NXT-14].
  const repos = useMemo(() => repoGroups(shown), [shown]);
  const [filtering, setFiltering] = useState(false);

  // Both point at where Next up looks: plainly when it has nowhere to look, quietly when it found nothing [NXT-13].
  if (calm === "setup") {
    const way = openSettings ? { label: "Open settings", onPress: openSettings } : undefined;
    return <Still shore="signpost" title="Nowhere to look yet." line="Choose where Next up finds issues." way={way} />;
  }
  if (calm === "clear") {
    const way = openSettings ? { label: "Look in more places", onPress: openSettings, link: true } : undefined;
    return <Still shore="signpost" title="Nothing ready for work." line="Want more to choose from?" way={way} />;
  }

  return (
    <View style={{ gap: 24 }}>
      {assigned.length > 0 ? (
        <View>
          <SectionHeader icon="claim" title="Assigned to you" count={assigned.length} />
          <IssueList issues={assigned} claim={false} {...rowProps} />
        </View>
      ) : null}
      <View>
        <SectionHeader
          icon="nextUp"
          title="Unclaimed"
          count={shown.length}
          action={
            <View style={styles.wrap}>
              {/* Just icons on a phone, so the header stays one line with Filter in it [NXT-14]. */}
              {repos ? (
                <Button
                  label={styles.compact ? undefined : "Group by repo"}
                  accessibilityLabel="Group by repo"
                  icon="folder"
                  variant={byRepo ? "calm" : "ghost"}
                  pressed={byRepo}
                  onPress={() => onByRepo(!byRepo)}
                />
              ) : null}
              <Button label={styles.compact ? undefined : "New issue"} accessibilityLabel="New issue" icon="plus" variant="ghost" onPress={onNewIssue} />
              {groups.length > 0 ? <FilterButton count={picked} onPress={() => setFiltering(true)} /> : null}
            </View>
          }
        />
        {/* Source, project and scope filters behind one button, so they take no room above the list [NXT-03, NXT-09]. */}
        {filtering ? <FilterSheet groups={groups} onToggle={(kind, id) => onFilter(filter.toggle(kind, id))} onClear={() => onFilter(CLEAR_FILTER)} onClose={() => setFiltering(false)} /> : null}
        {unclaimedFrom === "none" ? (
          <Text style={styles.text}>No repos to look in. Register a project in Paseo, or choose where Next up looks in Settings.</Text>
        ) : shown.length === 0 ? (
          <Text style={styles.text}>{filter.empty}</Text>
        ) : byRepo && repos ? (
          <View style={{ gap: 8 }}>
            {repos.map((group, index) => (
              <View key={group.repo} style={{ gap: 8, marginTop: index ? 10 : 0 }}>
                <RepoHeading repo={group.repo} count={group.issues.length} viewer={rowProps.viewer} />
                <IssueList issues={group.issues} claim {...rowProps} />
              </View>
            ))}
          </View>
        ) : (
          <IssueList issues={shown} claim {...rowProps} />
        )}
      </View>
    </View>
  );
}

// A repository's name over its issues, standing out more than History's sub-groups, since it's what the list is sorted by
// [NXT-14]. Cards keep their repo too, for when this has scrolled away [NXT-10].
function RepoHeading({ repo, count, viewer }: { repo: string; count: number; viewer: Viewer | null }) {
  const styles = useStyles();
  return (
    <View style={[styles.row, { gap: 6, paddingVertical: 2 }]} accessibilityRole="header">
      <TablerIcon name="folder" size={14} color={styles.c.foregroundMuted} />
      <Text style={[styles.muted, { fontSize: 13 }]}>
        <RepoText repo={repo} viewer={viewer} bold />
        {` · ${count}`}
      </Text>
    </View>
  );
}

function IssueList({ issues, claim, ...rowProps }: RowProps & { issues: NextUpIssue[]; claim: boolean }) {
  return (
    <CardList>
      {issues.map((issue, index) => (
        <IssueRow key={issue.key} issue={issue} claim={claim} first={index === 0} {...rowProps} />
      ))}
    </CardList>
  );
}

// An open PR that closes it means someone may already be on it [NXT-10]; my PRs under it all merged mean it may be done,
// while Wrap up asks [ATT-24].
function prSignal(issue: NextUpIssue, hosts?: Hosts): Chip[] {
  const { pr, prs } = wordsAt(issue.repo, hosts);
  if (issue.prsMerged) return [{ text: `${prs} merged`, tone: "good" }];
  const [first, ...more] = issue.openPrs;
  if (!first) return [];
  return [{ text: `${pr} by ${first.author ?? "someone"}${more.length ? ` +${more.length}` : ""}`, tone: "warn" }];
}

// The kind as the card's mark: red bugs, green features and epics, amber debt, the rest quiet [NXT-15].
const KIND_TONES: Partial<Record<WorkKind, Tone>> = { bug: "bad", feature: "good", epic: "good", debt: "warn" };
// Its age, then its kind by name, as History's cards end with theirs [NXT-15, HIS-04].
const issueFacts = (issue: NextUpIssue) => [`${ago(issue.createdAt)} old`, ...(issue.work ? [issue.work.name] : [])];

// Its main action and ›; tapping it opens the sheet with the description, Claim or Unclaim [ATT-06, NXT-07].
export function IssueRow({ issue, claim, first, ...rowProps }: RowProps & { issue: NextUpIssue; claim: boolean; first: boolean }) {
  const { viewer, busy, fetchDetails, onStart, onOpenAgent } = rowProps;
  const sheets = useIssueSheets(issue, claim, rowProps);
  const { sessions, offers } = sheets;
  const prefetch = usePrefetchOnRest(issueDetailsQueries(issue, fetchDetails));
  const place = { kind: "issue" as const, repo: issue.repo, number: issue.number };
  return (
    <CardRow
      first={first}
      mark={issueMark(issue)}
      title={issue.title}
      accessibilityLabel={`${issue.work ? `${issue.work.name}: ` : ""}${issue.title}, more`}
      meta={{
        place: { ...place, viewer },
        when: issueFacts(issue).join(" · "),
        signals: [...prSignal(issue, viewer?.hosts), ...issueWaitSignal(issue), ...(sessions[0] ? [sessionSignal(sessions[0])] : [])],
      }}
      extra={<IssuePills issue={issue} />}
      onOpen={sheets.open}
      hover={prefetch}
      busy={busy.has(issue.key)}
      primary={
        sessions[0]
          ? { label: "Open session", icon: "agent", onPress: () => onOpenAgent(sessions[0].id) }
          : // Claim first so teammates see it's taken [NXT-05].
            { label: offers.start, accessibilityLabel: `${offers.start} ${issue.title}`, icon: "agent", onPress: () => onStart(issue, offers.claims) }
      }
      secondary={[{ label: `Details for ${numberOf(place, viewer?.hosts)}`, icon: "chevronRight", onPress: sheets.open }]}
      confirm={sheets.confirm}
      overlay={sheets.overlay}
    />
  );
}

// The card's mark: its kind, or a plain issue.
export const issueMark = (issue: NextUpIssue): { icon: IconName; tone: Tone } => {
  const kind = issue.work?.kind;
  return { icon: kind ? KIND_ICONS[kind] : "issue", tone: (kind && KIND_TONES[kind]) ?? "neutral" };
};

// The sheet an issue's card opens, and Close issue's question: Next up's and In progress's cards and a session's chat footer
// all open it [ATT-06, SES-12]. Closing asks first, with the reason and an optional comment [NXT-11, SAFE-01].
// `opensSessions`: where sessions can be switched to; a chat's footer can't, so its sheet leaves them out.
export function useIssueSheets(issue: NextUpIssue, claim: boolean, rowProps: RowProps, opensSessions = true) {
  const { agents, viewer, fetchDetails, onOptions, onClaim, onCloseIssue, onOpenAgent } = rowProps;
  // The sheet opens at once; what it fetches fills in [ATT-06].
  const [sheet, setSheet] = useState(false);
  const [closing, setClosing] = useState(false);
  useHold(sheet || closing);
  // An open session leads; without one, Start does [SES-03].
  const sessions = matchSessions(agents, [issue.key]);
  const offers = issueOffers(issue, claim, viewer);
  const name = numberOf({ kind: "issue", repo: issue.repo, number: issue.number }, viewer?.hosts);
  const close = (reason?: IssueCloseReason) => (comment: string) => (setClosing(false), onCloseIssue(issue, reason, comment));
  const confirm: ConfirmSpec | null = closing
    ? {
        text: `Close ${name}? A comment is only posted if you write one.`,
        comment: true,
        choices: closeReasons(issue.repo, viewer?.hosts).length
          ? [
              { label: "Completed", icon: "issueClosed", solid: true, onConfirm: close("completed") },
              { label: "Not planned", icon: "notPlanned", onConfirm: close("not_planned") },
            ]
          : [{ label: "Close issue", icon: "issueClosed", solid: true, onConfirm: close() }],
        onCancel: () => setClosing(false),
      }
    : null;
  const overlay = sheet ? (
    <IssueSheet
      issue={issue}
      offers={offers}
      sessions={sessions}
      opensSessions={opensSessions}
      fetchDetails={fetchDetails}
      onOptions={onOptions}
      onClaim={onClaim}
      onOpenAgent={onOpenAgent}
      onCloseIssue={() => setClosing(true)}
      onClose={() => setSheet(false)}
    />
  ) : null;
  return { open: () => setSheet(true), sessions, offers, confirm, overlay };
}

function IssueSheet({
  issue,
  offers,
  sessions,
  opensSessions,
  fetchDetails,
  onOptions,
  onClaim,
  onOpenAgent,
  onCloseIssue,
  onClose,
}: Pick<Props, "fetchDetails" | "onOptions" | "onClaim" | "onOpenAgent"> & {
  issue: NextUpIssue;
  offers: ReturnType<typeof issueOffers>;
  sessions: AgentSummary[];
  opensSessions: boolean;
  onCloseIssue: () => void;
  onClose: () => void;
}) {
  const { hosts } = usePlaces();
  const place = { kind: "issue" as const, repo: issue.repo, number: issue.number };
  const details = useDetails(issueDetailsQueries(issue, fetchDetails));
  const close = (then: () => void) => () => (onClose(), then());
  const withOptions = close(() => onOptions(issue, offers.claims, offers.start));
  // Its sessions in Start's place; until there's one, Start asks first, since the card's button is the one-tap start [SES-01, SES-02, SES-03].
  const entries: SheetEntry[] = [
    ...(sessions.length
      ? (opensSessions ? sessions : []).map((agent) => sessionEntry(agent, "Continue session", (agentId) => close(() => onOpenAgent(agentId))(), sessions))
      : [
          {
            key: "start",
            icon: "agent" as const,
            label: `${offers.start}…`,
            detail: `${offers.claims ? "Assigns you, then an agent" : "An agent"} reads the issue and proposes a plan`,
            onPress: withOptions,
          },
        ]),
    ...(offers.claims ? [{ key: "claim", icon: "claim" as const, label: "Claim", detail: "Assigns you, without starting a session", onPress: close(() => onClaim(issue, true)) }] : []),
    ...(offers.unclaims
      ? [
          {
            key: "unclaim",
            icon: "unclaim" as const,
            label: "Unclaim",
            detail: "Removes you as assignee, so it goes back to Unclaimed",
            housekeeping: true,
            onPress: close(() => onClaim(issue, false)),
          },
        ]
      : []),
    // Someone's PR open against it sits beside the issue [ATT-12].
    githubEntry({ kind: "issue", ...issue }, (url) => close(() => void openExternalUrl(url))(), hosts, issue.openPrs[0]),
    ...(sessions.length ? [startAnotherEntry(true, withOptions)] : []),
    // Giving it up or closing it sits apart, below the work [ATT-06].
    ...(offers.closes
      ? [
          {
            key: "close",
            icon: "issueClosed" as const,
            label: "Close issue",
            detail: `Asks first${closeReasons(issue.repo, hosts).length ? ": as completed or not planned" : ""}, with an optional comment`,
            housekeeping: true,
            onPress: close(onCloseIssue),
          },
        ]
      : []),
  ];
  return (
    <ActionSheet
      title={issue.title}
      onClose={onClose}
      top={
        <>
          {/* The sheet always names the owner, even of my own repos. */}
          <PlaceMeta place={{ ...place, viewer: null }} facts={issueFacts(issue)} chips={prSignal(issue, hosts)} />
          <IssuePills issue={issue} full />
        </>
      }
      entries={entries}
      // One line per open PR the card already knows closes it [ATT-06].
      bottom={<DetailLines details={details.data} loading={details.isLoading} error={details.error} of={place} expected={issue.openPrs.length} />}
    />
  );
}
