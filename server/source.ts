import {
  EVERY_ACTION,
  type FailingChecks,
  type IssueCloseReason,
  type ItemDetails,
  type ProjectsAccess,
  type Reviewer,
  type ReviewerChoices,
  type SourceAction,
  type Target,
  type UnclaimedSource,
} from "../shared/attention";
import type { AttentionConfig, SessionKind } from "../shared/config";
import type { ProviderId } from "../shared/identity";
import type { CliStatus, CoverageCheck, CoverageKind, FoundProject, HostCli, IssueField } from "../shared/setup";
import type { Hands, HistoryData, LiveData, ReferencedIssue, Reopening } from "./model";
import type { IssueRef } from "./references";
import type { SessionContext } from "./session-context";

// A source is one host Attention Span works with: what it reads there, answered in its own models (model.ts), and what it
// does there. GitHub's is github/source.ts; the port lists the adapters that make them, and the service finds one by host. Each has its own feeds,
// pending changes, notes and schedule (source-feeds.ts), so one that fails or answers late affects no other.

// Answered for someone else than the rest of its refresh, or than a tap's cards are: it fails [PRIV-01]. `done` is a change that
// was made all the same. `otherAccount` in the words most systems use.
export class OtherAccount extends Error {
  constructor(
    message: string,
    readonly done = false,
  ) {
    super(message);
  }
}
export const otherAccount = (host: string, done = false) => new OtherAccount(`Another account signed in to ${host} meanwhile.`, done);

// The host wants to be asked nothing until `until`: it said so now (`sent`), or before, and nothing was sent.
export class Waiting extends Error {
  constructor(
    readonly site: string,
    readonly until: number,
    readonly sent: boolean,
    now: number,
  ) {
    super();
    this.message = this.left(now);
  }

  // As it's said by then.
  left(now: number): string {
    const seconds = Math.ceil((this.until - now) / 1000);
    return seconds > 0 ? `${this.site} takes no requests for the next ${seconds} s, as there were too many.` : `${this.site} took no requests for a while, as there were too many.`;
  }
}

// Hears what a refresh that worked went without, a short plain sentence each; the raw words go to the log.
// `settled` when nothing that could need me, and no Merge, is in doubt, so the lists may still be calm.
export type Partly = (sentence: string, settled?: boolean) => void;

// A kind of source, which is there where its CLI is signed in, or always.
export interface Adapter {
  provider: ProviderId;
  // The hosts it lists whatever is signed in, known without asking: listed from the start, never waited for, never news,
  // and a fetch there failing is no reason to look again. GitHub's, so setup can say what's missing.
  always?: string[];
  // The source at a host, always the same one, with nothing asked.
  source(host: string): Source;
  // The hosts it lists now, with `listed` the ones it ever did; null without its CLI, and it fails when it can't tell: neither
  // changes what's listed. It gives up on a CLI that doesn't answer.
  hosts(listed: string[]): Promise<string[] | null>;
}

// An adapter of one source that's always listed.
export const alwaysListed = (source: Source): Adapter => ({ provider: source.provider, always: [source.host], source: () => source, hosts: async () => [source.host] });

// What a live refresh asks with.
export interface LiveAsk {
  config: AttentionConfig;
  now: Date;
  // My Paseo projects' repositories on this host, where Next up looks when none are chosen [NXT-08].
  projectRepos: string[];
  // The account the last answer was from; null when there's been none.
  login: string | null;
  partly: Partly;
}

export interface LiveFound {
  data: LiveData;
  // Where unclaimed issues came from [NXT-08].
  unclaimedFrom?: UnclaimedSource;
}

// The changes I tap [SAFE-01], each done once it resolves. A source has those it can make; the rest aren't offered on its
// items, and are refused. Merge, Update branch and turning auto-merge on only go ahead on the head I saw
// (`target.headRefOid`), which the server makes sure is there [PRS-04].
export interface Changes {
  updateBranch(target: Target): Promise<void>;
  merge(target: Target, includeDownstack?: boolean): Promise<void>;
  close(target: Target, comment?: string): Promise<void>;
  // Close's Undo, where it has one.
  reopen(target: Target): Promise<void>;
  claim(target: Target): Promise<void>;
  unclaim(target: Target): Promise<void>;
  // With a reason where there's one to give (`closeReasons` in shared/words.ts).
  closeIssue(target: Target, reason: IssueCloseReason | undefined, comment?: string): Promise<void>;
  reopenIssue(target: Target): Promise<void>;
  setReady(target: Target, ready: boolean): Promise<void>;
  setAutoMerge(target: Target, on: boolean): Promise<void>;
  react(subjectIds: string[], on: boolean): Promise<void>;
  requestReviewers(target: Target, reviewers: string[], on: boolean): Promise<void>;
  // Who may be asked, fetched when the picker opens.
  reviewerChoices(target: Target, recent: Reviewer[], login: string | null): Promise<ReviewerChoices>;
  // With the failing checks its sheet showed, of my stack.
  rerunFailed(target: Target, failing: FailingChecks[]): Promise<void>;
}

// What goes with a change: its Undo, or what it's chosen from.
const ALONG = { claim: "unclaim", closeIssue: "reopenIssue", requestReviewers: "reviewerChoices" } as const;
type Along = typeof ALONG;
type Methods<A extends SourceAction> = A | (A extends keyof Along ? Along[A] : never);
export const methodsOf = (action: SourceAction): (keyof Changes)[] => [action, ...(action in ALONG ? [ALONG[action as keyof Along]] : [])];

// A source that can make a change, and which of them one can.
export type Able<A extends SourceAction> = Source & Pick<Changes, Methods<A>>;
export const canDo = <A extends SourceAction>(source: Source, action: A): source is Able<A> => methodsOf(action).every((method) => source[method]);
export const supportsOf = (source: Source): SourceAction[] => EVERY_ACTION.filter((action) => canDo(source, action));

// What a sheet is on.
export interface Subject {
  kind: "pr" | "issue";
  repo: string;
  number: number;
}

// What's fetched on demand [GH-01].
export interface Asks {
  revision?(target: Target): Promise<string>;
  itemDetails(subject: Subject, target: Target | undefined, checks: boolean): Promise<ItemDetails>;
  defaultBranch(repo: string): Promise<string | null>;
  sessionContext(kind: SessionKind, target: Target): Promise<SessionContext>;

  // For setup and settings: is the host's CLI there, and who's signed in [SET-01]; what it said as its adapter was asked, where
  // that was just now.
  cliStatus(justLooked?: boolean): Promise<CliStatus>;
}

// For settings' coverage: my orgs, or groups [NXT-04], and whether an org or repo (a group or project) exists there, under the exact name it has [SRC-02].
export interface Coverage {
  myOrgs(): Promise<string[]>;
  checkCoverage(kind: CoverageKind, input: string): Promise<CoverageCheck>;
  // Projects I can see whose key or name has the words, or the first few without any, to add [SRC-02].
  findProjects?(query: string): Promise<FoundProject[]>;
}

export interface Source extends Partial<Changes>, Partial<Coverage>, Asks {
  // As shared/identity.ts spells it, so an item's repository says whose it is.
  readonly host: string;
  readonly provider: ProviderId;
  readonly cli: HostCli;
  // Whether settings chooses what it covers.
  readonly covers?: boolean;
  // Its updateBranch is done once it answers, or left to what a fetch says of it: nothing is shown on its own.
  readonly followsUpdates?: boolean;
  // Hears whose cards show, which what a tap is answered has to be for.
  cardsOf?(login: string): void;
  // Its taps are made as whoever's signed in by then, as its CLI takes no account to make them as: one made after another
  // account signed in is theirs, unrefused.
  readonly tapsAsWhoever?: boolean;
  // How long a change takes to show: a fetch begun this long after one shows it [FRESH-02].
  readonly settleMs: number;
  live(ask: LiveAsk): Promise<LiveFound>;
  // Who has these now and who changed hands, and which closed changes are open again, by the provider's own ids, for what others
  // did to my work [HIS-07], where it follows that. Null when it's gone or hidden; what couldn't be looked up is left out, to be
  // asked again; `missed` hears each.
  hands?(ids: string[], missed: (id: string) => void): Promise<Map<string, Hands | null>>;
  reopenings?(ids: string[], missed: (id: string) => void): Promise<Map<string, Reopening | null>>;
  // From the oldest week's Monday in the device's `timeZone` [HIS-01].
  history(config: AttentionConfig, now: Date, timeZone: string, partly: Partly): Promise<HistoryData>;
  // The issues Wrap up asks to close, by key; what couldn't be looked up is left out [ATT-24].
  issues?(refs: IssueRef[], partly: Partly): Promise<Record<string, ReferencedIssue>>;
  // Settings' Next up fields: whether the login may read projects, GitHub's only [NXT-12], and the fields there are, merged by
  // name [NXT-04], of these orgs or where Next up looks.
  projectsAccess?(force: boolean): Promise<ProjectsAccess>;
  issueFields?(of: { owners: string[] } & Pick<LiveAsk, "config" | "projectRepos">): Promise<IssueField[]>;
}
