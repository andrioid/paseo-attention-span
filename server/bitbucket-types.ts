// The slices of Bitbucket Cloud's 2.0 API that Attention Span reads, as the `fields` filters in bitbucket.ts ask for them.

export interface BbUser {
  display_name?: string;
  uuid?: string;
  account_id?: string;
  links?: { avatar?: { href?: string } };
}

export interface BbParticipant {
  role: "REVIEWER" | "PARTICIPANT";
  approved: boolean;
  // What the participant decided; null while they haven't.
  state: "approved" | "changes_requested" | null;
  participated_on: string | null;
  user: BbUser;
}

export interface BbPr {
  id: number;
  title: string;
  draft?: boolean;
  created_on: string;
  updated_on: string;
  comment_count?: number;
  task_count?: number;
  author: BbUser;
  source: { branch: { name: string }; commit?: { hash: string } };
  destination: { branch: { name: string }; repository: { full_name: string } };
  links: { html: { href: string } };
  participants: BbParticipant[];
  // Read for History only: when and by whom it was merged [BB-02].
  closed_on?: string | null;
  closed_by?: BbUser | null;
}

export interface BbComment {
  id: number;
  created_on: string;
  deleted?: boolean;
  content: { raw: string };
  user: BbUser;
  parent?: { id: number };
  // Set on comments in the diff.
  inline?: { path: string; to?: number | null; from?: number | null };
  // Set once a thread is resolved.
  resolution?: { user?: BbUser; created_on?: string } | null;
  links?: { html?: { href?: string } };
}

export interface BbStatus {
  // SUCCESSFUL, FAILED, INPROGRESS or STOPPED.
  state: string;
  name?: string;
  url?: string;
}

// One refresh's worth of Bitbucket, before it's classified [SRC-03].
export interface BitbucketData {
  me: BbUser;
  // Open PRs I opened, and others' where I'm a reviewer.
  mine: BbPr[];
  reviewing: BbPr[];
  // Keyed by prKey.
  comments: Record<string, BbComment[]>;
  statuses: Record<string, BbStatus[]>;
  // When the latest commit of each PR was made.
  commits: Record<string, string>;
}

// History's worth of Bitbucket, since the Monday its weeks start [BB-02, HIS-01, HIS-02].
export interface BitbucketHistory {
  me: BbUser;
  // My PRs merged since then.
  merged: BbPr[];
  // Others' PRs merged since then that I reviewed: decided on, or took part in as a reviewer.
  reviewed: BbPr[];
}

// The item key of a Bitbucket PR; the host keeps it apart from a GitHub "owner/name#12" of the same name.
export const bbKey = (repo: string, id: number) => `bitbucket.org/${repo}#${id}`;
export const bbPrKey = (pr: BbPr) => bbKey(pr.destination.repository.full_name, pr.id);
