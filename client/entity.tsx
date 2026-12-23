import { Text, View } from "react-native";
import { type GithubColor, type IssueProject, type NextUpIssue, type Viewer } from "../shared/attention";
import type { FieldRole } from "../shared/config";
import { shortValue } from "../shared/format";
import { isProject, repoPlace } from "../shared/identity";
import { placeText, sourceName } from "../shared/places";
import { type Named, numberOf } from "../shared/words";
import type { IconName } from "./icons";
import { usePlaces } from "./places";
import { LINE_HEIGHT, Meta, Pill, type Styles, TablerIcon, useStrongText, useStyles } from "./ui";

// How an issue or PR is presented wherever it shows, on a card or in its sheet: which one it is, and the facts that help
// pick it up. Tabs and sheets compose these rather than format their own.

// ---- Which item [ATT-20] ----

// An item's number and repo. My own repos go without their owner where `viewer` is given; a sheet passes none, so it always
// names the owner.
export interface Place extends Named {
  viewer: Viewer | null;
}

// "#160", standing out a little from the quiet text it leads, like a stack's rows in a sheet.
function NumberText({ of }: { of: Named }) {
  const { hosts } = usePlaces();
  return <Text style={useStrongText()}>{numberOf(of, hosts)}</Text>;
}

// A row under a card: its number, led by whether it's an issue or a PR. `marked` rows show that elsewhere.
export function RowMeta({ of, marked, ...rest }: { of: Named; marked: boolean } & Omit<Parameters<typeof Meta>[0], "lead" | "mark">) {
  return <Meta mark={marked ? null : <KindMark kind={of.kind} />} lead={<NumberText of={of} />} {...rest} />;
}

// "#160 · acme/shop", to lead a Meta line: the number on its own first, then its source with the name standing out from its
// owner, so cards from several sources scan; a Jira project by its own name, and the host only where two share a name.
function PlaceText({ place }: { place: Place }) {
  const places = usePlaces();
  const { host, path } = repoPlace(place.repo);
  const named = sourceName(place.repo, places);
  const twin = places.twins.has(path.toLowerCase());
  const strong = useStrongText();
  return (
    <>
      <NumberText of={place} />
      {/* "OPS-87" names its project already, unless the project has a name of its own. */}
      {place.kind === "issue" && isProject(place.repo) ? (
        named ? (
          <>
            {" · "}
            <Text style={strong}>{named}</Text>
          </>
        ) : null
      ) : (
        <>
          {" · "}
          <RepoText repo={place.repo} viewer={place.viewer} />
          {twin ? ` · ${host}` : null}
        </>
      )}
    </>
  );
}

// "acme/shop" with its name standing out from its owner; mine without the owner where `viewer` is given. Bold where it heads
// a group [NXT-14].
export function RepoText({ repo, viewer, bold }: { repo: string; viewer: Viewer | null; bold?: boolean }) {
  const { c } = useStyles();
  const text = useStrongText();
  const strong = bold ? { color: c.foreground, fontWeight: "600" as const } : text;
  const { owner, name } = placeText(repo, viewer);
  return (
    <>
      {owner}
      <Text style={strong}>{name}</Text>
    </>
  );
}

// Whether it's an issue or a pull request, to lead its number; never the tool it lives in [ATT-20].
function KindMark({ kind }: { kind: Named["kind"] }) {
  return (
    <View accessibilityRole="image" accessibilityLabel={kind === "issue" ? "Issue" : "Pull request"} style={{ height: LINE_HEIGHT, justifyContent: "center" }}>
      <TablerIcon name={kind === "issue" ? "issue" : "pr"} size={13} />
    </View>
  );
}

// An item's Meta line: its place, then the rest.
export function PlaceMeta({ place, ...rest }: { place: Place } & Omit<Parameters<typeof Meta>[0], "lead" | "mark">) {
  return <Meta mark={<KindMark kind={place.kind} />} lead={<PlaceText place={place} />} {...rest} />;
}

// ---- GitHub's option colors [NXT-10] ----

// The colors GitHub offers for issue field and project options, as GitHub draws them on dark and on light.
const GITHUB_COLORS: Record<GithubColor, { dark: string; light: string }> = {
  GRAY: { dark: "#8b949e", light: "#6e7781" },
  BLUE: { dark: "#4493f8", light: "#0969da" },
  GREEN: { dark: "#3fb950", light: "#1a7f37" },
  YELLOW: { dark: "#d29922", light: "#9a6700" },
  ORANGE: { dark: "#db6d28", light: "#bc4c00" },
  RED: { dark: "#f85149", light: "#cf222e" },
  PINK: { dark: "#db61a2", light: "#bf3989" },
  PURPLE: { dark: "#ab7df8", light: "#8250df" },
};

// An option's color for this theme. GRAY is what an option looks like when nobody chose a color, so it tints nothing.
export function githubColor(styles: Styles, color: GithubColor | undefined): string | undefined {
  return color && color !== "GRAY" ? GITHUB_COLORS[color]?.[styles.dark ? "dark" : "light"] : undefined;
}

// ---- An issue to pick up [NXT-10, NXT-12] ----

// Each field's pill: its icon says which field the value is.
const FIELDS = [
  { role: "priority", label: "Priority", icon: "flag" },
  { role: "effort", label: "Effort", icon: "weight" },
  { role: "scope", label: "Scope", icon: "layers" },
] as const satisfies { role: FieldRole; label: string; icon: IconName }[];

// Priority in the color the org gave it; where it colored none, the top priority is warm, the next accent, the rest quiet.
function priorityColor(styles: Styles, issue: NextUpIssue): string | undefined {
  if (issue.priorityColor) return githubColor(styles, issue.priorityColor);
  return issue.priorityRank === 0 ? styles.c.statusWarning : issue.priorityRank === 1 ? styles.action : undefined;
}

// A board it's on, and its column there in the board's color.
export function ProjectPill({ project }: { project: IssueProject }) {
  const styles = useStyles();
  return <Pill icon="kanban" label={project.title} value={project.status} color={githubColor(styles, project.color)} hint={`Project ${project.title}: ${project.status ?? "no status"}`} />;
}

// One of its fields. `full` (the sheet) names the field and keeps the value whole, as phones can't show a pill's hint;
// the card trims the value's emoji and notes in brackets.
export function FieldPill({ issue, role, full = false }: { issue: NextUpIssue; role: FieldRole; full?: boolean }) {
  const styles = useStyles();
  const field = FIELDS.find((f) => f.role === role)!;
  const raw = issue[role];
  if (!raw) return null;
  const value = full ? raw : shortValue(raw);
  const color = role === "priority" ? priorityColor(styles, issue) : undefined;
  return <Pill icon={field.icon} label={full ? field.label : undefined} value={value} color={color} hint={`${field.label}: ${value}`} />;
}

// What helps decide whether to pick it up: the boards it's on, then priority, effort and scope. Nothing when it has none.
export function IssuePills({ issue, full = false }: { issue: NextUpIssue; full?: boolean }) {
  const styles = useStyles();
  const projects = issue.projects ?? [];
  const fields = FIELDS.filter(({ role }) => issue[role]);
  if (projects.length === 0 && fields.length === 0) return null;
  return (
    <View style={[styles.wrap, { gap: 4, marginTop: 2 }]}>
      {projects.map((project) => (
        <ProjectPill key={project.id} project={project} />
      ))}
      {fields.map(({ role }) => (
        <FieldPill key={role} issue={issue} role={role} full={full} />
      ))}
    </View>
  );
}
