import type { FeedStatus, NewHost } from "./attention";
import { atTop } from "./config";
import { type OtherProvider, type ProviderId, repoPlace } from "./identity";
import type { Chosen, ConfigStatus, HostStatus, HostSwitched, SetupStatus } from "./setup";
import { hostName, SYSTEMS } from "./systems";

// What settings' hosts and the setup checklist say and offer, decided here and drawn by client/coverage-settings.tsx and
// client/setup.tsx [SET-01, SRC-07].

// What gets one past what's missing: a command to copy, a page to open, or a host to switch on.
export type Help = { label: string } & ({ command: string } | { url: string } | { switchOn: string });

export interface ChecklistLine {
  key: string;
  state: "done" | "missing" | "optional";
  title: string;
  detail?: string;
  help?: Help;
}

// What a host's CLI still needs; null once it's signed in, and while that isn't known, as when it didn't answer.
function need({ cli, status }: HostStatus): (Pick<ChecklistLine, "title"> & { detail: string; help: Help }) | null {
  if (status && !status.found)
    return {
      title: `Install the ${cli.title}`,
      detail: `On the machine that runs Paseo. Attention Span reads ${cli.site} through it.`,
      help: { label: `${cli.install.replace(/^https:\/\//, "")} ↗`, url: cli.install },
    };
  if (status && !status.login && !status.unanswered)
    return { title: `Sign in to ${cli.site}`, detail: `Run ${cli.signIn} on the machine that runs Paseo. ${cli.name} says: ${status.error}`, help: { label: "Copy command", command: cli.signIn } };
  return null;
}

const unanswered = ({ cli, status }: HostStatus) => (status?.unanswered ? `${cli.site} couldn't be checked: ${status.error}` : null);

export const everyHostOff = ({ hosts }: Pick<SetupStatus, "hosts">): boolean => hosts.length > 0 && hosts.every(({ off }) => off);

// Nothing loads until these are fixed, or a host is switched on, so the checklist takes the tabs' place. One host that's
// signed in is enough: another that isn't is said above the tabs.
export function blocks(status: SetupStatus): boolean {
  const on = status.hosts.filter(({ off }) => !off);
  return !!status.config.error || everyHostOff(status) || (on.length > 0 && on.every(need));
}

// The checklist's lines on hosts. One switched off is said only when none is on: until then nothing is missing.
export function hostLines(status: SetupStatus): ChecklistLine[] {
  const unchecked = uncheckedLines(status).map((title): ChecklistLine => ({ key: title, state: "optional", title }));
  if (everyHostOff(status))
    return [
      ...status.hosts.map(({ host }): ChecklistLine => ({
        key: `off:${host}`,
        state: "optional",
        title: `${host} is switched off`,
        detail: "Nothing from it is shown or fetched.",
        help: { label: "Switch on", switchOn: host },
      })),
      ...unchecked,
    ];
  const lines = status.hosts.flatMap((of): ChecklistLine[] => {
    const { host, cli, status: is } = of;
    if (!is) return [];
    const missing = need(of);
    const late = unanswered(of);
    if (late) return [{ key: `${host}:login`, state: "optional", title: late }];
    const key = `${host}:${is.found ? "login" : "cli"}`;
    const installed: ChecklistLine[] = is.found ? [{ key: `${host}:cli`, state: "done", title: `${cli.title} installed` }] : [];
    return [
      ...installed,
      missing ? { key, state: "missing", ...missing } : { key, state: "done", title: `Signed in to ${cli.site} as ${is.name ?? is.login}`, ...(is.warning ? { detail: is.warning } : {}) },
    ];
  });
  return [...lines, ...unchecked];
}

export const uncheckedLines = ({ unchecked = [] }: Pick<SetupStatus, "unchecked">): string[] => unchecked.map(({ provider, error }) => `${SYSTEMS[provider].provider} couldn't be checked: ${error}`);

export function checklistIntro(status: SetupStatus): string {
  return everyHostOff(status) && !status.config.error ? "Every host is switched off, so there's nothing to show." : "A few things are needed before it can show what's waiting on you.";
}

// The line above the lists after a refresh that didn't work in full, with each problem behind Details, and apart those the lists shown lacked already. `plain` is said
// without a tap: why a feed never loaded, and what to do where I'm signed out.
export function feedLine(
  { error, fetchedAt, problems = error ? [error] : [], lacked = [], waiting, sites }: FeedStatus,
  status?: SetupStatus,
): { text: string; problems: string[]; lacked: string[]; plain: string[] } | null {
  if (problems.length === 0 || waitsOnly({ problems, waiting, sites })) return null;
  const missing = (status?.hosts ?? []).flatMap((of) => (of.off ? [] : (need(of) ?? [])));
  const todo = missing.map(({ title, help }) => `${title}${"command" in help ? `: run ${help.command}` : ""} on the machine that runs Paseo.`);
  const why = problems.filter((problem) => !lacked.includes(problem));
  return { text: waiting ? "Waiting to update" : error ? "Couldn't update" : "Partly updated", problems: why, lacked, plain: error ? [...(fetchedAt ? [] : why), ...todo] : [] };
}

// Hosts that want to be asked nothing for a while are the only problem: the header's ⚠ says so, not the line [GH-01].
const waitsOnly = ({ problems = [], waiting, sites = [] }: Pick<FeedStatus, "problems" | "waiting" | "sites">) => !!waiting && problems.length === sites.filter(({ until }) => until).length;

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

// The header's ⚠ while a host wants to be asked nothing for a while: who, until when in the device's time, and that the
// rest update as usual; null while none does [GH-01].
export function waitHint({ sites = [] }: Pick<FeedStatus, "sites">, time = clock): string | null {
  const waits = sites.flatMap(({ name, until }) => (until ? [{ name, until }] : []));
  if (!waits.length) return null;
  const until = listed(waits.map(({ name, until }, at) => `${name}${at ? "" : " asked for no more requests"} until ${time(until)}`));
  const others = sites.filter(({ until }) => !until).map(({ name }) => name);
  const rest = others.length ? ` ${listed(others)} ${others.length > 1 ? "update" : "updates"} as usual.` : "";
  return `${until}, so ${waits.length > 1 ? "their" : "its"} cards may be behind.${rest}`;
}

// What's chosen of a host, where config.json has its provider's; nothing of one whose provider can't be chosen from.
type Config = Pick<ConfigStatus, "orgs" | "repos" | OtherProvider>;
const NOTHING: Chosen = { orgs: [], repos: [], nextUp: { mine: false, orgs: [], repos: [], mode: "coverage" }, fields: {} };
export function chosenAt({ provider, covers }: Pick<HostStatus, "provider" | "covers">, config: Config): Pick<Chosen, "orgs" | "repos"> & Partial<Chosen> {
  if (!covers) return NOTHING;
  return atTop(provider) ? config : (config[provider as OtherProvider] ?? NOTHING);
}

// The checklist on what's covered: what's chosen, and the hosts where nothing is, which are covered whole. Where only what's
// assigned to me shows, that's all that's said.
export function coverageTitle({ hosts: all, config }: SetupStatus): string {
  const assignedOnly = ({ provider }: HostStatus) => SYSTEMS[provider].shows === "assigned";
  const issuesOnly = all.filter((of) => !of.off && assignedOnly(of)).map(({ host }) => host);
  const hosts = all.filter((of) => !assignedOnly(of));
  const on = hosts
    .filter(({ off }) => !off)
    .map((of) => ({ repositoriesOnly: SYSTEMS[of.provider].shows === "repositories", name: hostName(of.host, of.provider), site: !!SYSTEMS[of.provider].site, ...chosenAt(of, config) }));
  const whole = on.filter(({ repositoriesOnly, orgs, repos }) => !repositoriesOnly && !orgs.length && !repos.length).map(({ name }) => name);
  const chosen = on.flatMap(({ name, site, orgs, repos }) => [...orgs, ...repos].map((of) => (site ? of : `${of} on ${name}`))).join(", ");
  const tickets = on.filter(({ repositoriesOnly, repos }) => repositoriesOnly && !repos.length).map(({ name }) => name);
  const rest = whole.length ? `everything on ${listed(whole)} that involves you` : "";
  const assigned = issuesOnly.length ? `issues assigned to you on ${listed(issuesOnly)}` : "";
  return `Covering ${[chosen, rest, assigned, tickets.length ? `your pull requests and assigned issues on ${listed(tickets)}` : ""].filter(Boolean).join(", and ")}`;
}

// The checklist's way to settings: what's chosen there, in the words of the system that's on where there's one.
export function chooseLabel({ hosts }: Pick<SetupStatus, "hosts">): string {
  const words = new Set(hosts.filter(({ off }) => !off).map(({ provider }) => SYSTEMS[provider].covers.both));
  return words.size === 1 ? `Choose ${[...words][0]}` : "Choose what's covered";
}

// …and on my Paseo projects on these hosts, whose items can start sessions there. Only hosts that hold code can be a
// project's remote, and only those that are on are offered when a session starts.
export function projectsLine({ hosts }: Pick<SetupStatus, "hosts">, repos: string[]): ChecklistLine {
  const of = hosts.filter(({ off, provider }) => !off && SYSTEMS[provider].code);
  const on = of.map(({ host }) => host);
  if (!on.length)
    return {
      key: "projects",
      state: "optional",
      title: "No host with code is on",
      detail: `Sessions start in a Paseo project on ${either(CODE.map((provider) => SYSTEMS[provider].provider))}. Switch one on, and add the repos you work in as projects.`,
    };
  const count = repos.filter((repo) => on.includes(repoPlace(repo).host.toLowerCase())).length;
  const site = of.length === 1 && SYSTEMS[of[0].provider].site;
  const remote = site ? `a ${site} remote` : `a remote on ${either(on)}`;
  if (count) return { key: "projects", state: "done", title: `${count} Paseo ${count === 1 ? "project" : "projects"} with ${remote}` };
  const suggests = hosts.some(({ off, covers }) => !off && covers) ? " and Next up has issues to suggest" : "";
  return { key: "projects", state: "optional", title: `No Paseo projects with ${remote} yet`, detail: `Add the repos you work in as projects, so items can start sessions${suggests}.` };
}

const CODE = (Object.keys(SYSTEMS) as ProviderId[]).filter((provider) => SYSTEMS[provider].code);

const either = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0]);
const listed = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]);

// The notice of a host newly listed beside GitHub.
export const hostNotice = ({ host, cli }: NewHost): string => `Attention Span now shows your work on ${host} too, with the sign-in ${cli} has.`;

export interface HostRow {
  host: string;
  provider: ProviderId;
  text: string;
  // Its account alone, for Accounts: who it's signed in as, or what's missing [SET-02].
  account: string;
  // Something's missing, with what gets past it, and how.
  help: Help | null;
  fix: string | null;
  // Signed out or with no CLI too, so one I don't use can always be switched off. Where the server last said, also while
  // a tap is saved [SRC-07].
  on: boolean;
  // A tap on it isn't answered yet.
  busy: boolean;
  // What's inside shows, and whether the row folds it.
  open: boolean;
  folds: boolean;
  // Names can be checked, so something can be added.
  canAdd: boolean;
}

const some = (count: number, one: string, many: string) => (count ? [`${count} ${count === 1 ? one : many}`] : []);

function coverage(of: HostStatus, config: Config): string {
  const { orgs, repos, nextUp } = chosenAt(of, config);
  if (SYSTEMS[of.provider].shows === "assigned") return ["issues assigned to you", ...some(nextUp?.repos.length ?? 0, "project", "projects")].join(", ");
  if (SYSTEMS[of.provider].shows === "repositories" && !repos.length) return "your pull requests and assigned issues";
  const { org, orgs: many, repo, repos: several } = SYSTEMS[of.provider].covers;
  return [...some(orgs.length, org, many), ...some(repos.length, repo, several)].join(", ") || "everything that involves you";
}

// Settings' rows. `opened` are the ones I opened: none at first, though a lone host always is. `taps` are the switches
// tapped and not answered yet.
export function hostRows(hosts: HostStatus[], config: Config, opened: ReadonlySet<string>, taps: HostTap[] = []): HostRow[] {
  return hosts.map((of) => {
    const { host, off, cli, status, covers } = of;
    const missing = need(of);
    const inside = covers && !off && !!status;
    const text = off
      ? "Off. Nothing from here is shown or fetched"
      : missing
        ? `${missing.title}. ${missing.detail}`
        : status
          ? (unanswered(of) ?? `Signed in as ${status.name ?? status.login} with ${cli.name} · ${coverage(of, config)}${status.warning ? `. ${status.warning}` : ""}`)
          : "Checking…";
    const account = off
      ? "Off. Nothing from here is shown or fetched"
      : missing
        ? missing.title
        : status
          ? (unanswered(of) ?? `${status.name ?? status.login} · ${cli.name}${status.warning ? `. ${status.warning}` : ""}`)
          : "Checking…";
    return {
      host,
      provider: of.provider,
      text,
      account,
      help: missing?.help ?? null,
      fix: missing?.detail ?? null,
      on: !off,
      busy: taps.some((tap) => tap.host === host),
      open: inside && (hosts.length === 1 || opened.has(host)),
      folds: inside && hosts.length > 1,
      canAdd: !off && !!status?.login,
    };
  });
}

export interface HostTap {
  host: string;
  on: boolean;
}

// What's known of every host, with one just switched as the server answered.
export function withSwitched(status: SetupStatus | undefined, { host }: Pick<HostSwitched, "host">): SetupStatus | undefined {
  return status && { ...status, hosts: status.hosts.map((of) => (of.host === host.host ? host : of)) };
}
