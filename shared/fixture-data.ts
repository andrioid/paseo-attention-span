// Also read by Node in the preview container to create matching Paseo workspaces.
import type { SessionKind } from "./config";
import type { SessionWorkspaceEntry } from "./item-sessions";

export const previewBranch = (id: string) => id.replace("agent-", "branch-");

// The made-up GitHub's repo, as in server/mock/preview-github.ts.
const REPO = "piedpiper/middle-out";

interface Session {
  id: string;
  itemKey: string;
  kind?: SessionKind;
  status: string;
  minutesAgo: number;
  requiresAttention?: boolean;
  attentionReason?: "error" | "finished" | "permission";
  title?: string;
  workspaceTitle?: string;
  workspace?: Worktree;
  // Sub-agents it started, idle.
  subAgents?: number;
  // Shown only while the view asks for the full Wrap up, so the tabs' Wrap up is short and the edge cases still get a shot.
  fullWrapUp?: true;
}

interface Worktree {
  branch: string;
  dirty?: boolean;
  ahead?: number;
  preview?: SessionWorkspaceEntry["preview"];
}

// A worktree Paseo made, clean or with uncommitted or unpushed work [ATT-22].
const worktree = (branch: string, dirty?: boolean, ahead?: number): Worktree => ({ branch, dirty, ahead });

// Sessions the preview shows as started from items: working, needs me, failed, idle.
// Each sits in its action's line in the sheet. Issue 90 has two: an old one with no kind, which leads, and Rebase stack on its PR.
// #113 waits on CI while its Fix CI session works, though Fix CI isn't one of its actions any more.
// #120's was started outside Attention Span, in a workspace Paseo linked to the PR, so it has no kind [SES-08].
// #197's too, so it shows on its stack, led by #196 [ATT-04].
// #198 is asked to be reviewed again while its Review session is still open: the card opens it [REV-02].
export const SESSIONS: Session[] = [
  { id: "agent-101", workspaceTitle: "Upload score", itemKey: `${REPO}#101`, kind: "fix", status: "running", minutesAgo: 4 },
  { id: "agent-102", workspaceTitle: "Retry uploads", itemKey: `${REPO}#102`, kind: "address", status: "idle", minutesAgo: 30, requiresAttention: true },
  { id: "agent-108", workspaceTitle: "Tenant storage", itemKey: `${REPO}#108`, kind: "rebase", status: "error", requiresAttention: true, attentionReason: "error", minutesAgo: 90 },
  // Started on assigned #150, and on someone else's issue Next up doesn't know, which needs me: In progress [SES-11].
  { id: "agent-150", itemKey: `${REPO}#150`, kind: "start", status: "idle", minutesAgo: 300, title: "Usage export times out for big teams" },
  {
    id: "agent-205",
    workspaceTitle: "Partner sign-on",
    itemKey: "piedpiper/platform#205",
    kind: "start",
    status: "idle",
    minutesAgo: 8,
    requiresAttention: true,
    attentionReason: "finished",
    title: "Plan single sign-on for partners",
  },
  { id: "agent-90", workspaceTitle: "Compression index", itemKey: `${REPO}#90`, status: "idle", minutesAgo: 120, requiresAttention: true },
  { id: "agent-103", title: "Rebase the compression index", itemKey: `${REPO}#103`, kind: "rebase", status: "running", minutesAgo: 6 },
  { id: "agent-113", workspaceTitle: "Video codec", itemKey: `${REPO}#113`, kind: "fix", status: "running", minutesAgo: 2 },
  { id: "agent-109", workspaceTitle: "Local uploads", itemKey: `${REPO}#109`, status: "idle", minutesAgo: 8640, title: "Store uploads locally in development" },
  { id: "agent-120", workspaceTitle: "Status page", itemKey: `${REPO}#120`, status: "running", minutesAgo: 3 },
  { id: "agent-197", workspaceTitle: "Storage tiers", itemKey: `${REPO}#197`, status: "idle", minutesAgo: 15 },
  { id: "agent-198", itemKey: `${REPO}#198`, kind: "review", status: "idle", minutesAgo: 2880, title: "Review PR 198: Show upload estimates in the client" },
  // On a merge request, which only shows with GitLab on.
  { id: "agent-gl-31", itemKey: "gitlab.com/piedpiper/middle-out!31", kind: "address", status: "running", minutesAgo: 5, title: "MR 31: Cache the codec tables" },
  // Wrap up: finished work whose sessions are all idle [ATT-22], one row from each host with code.
  // On a PR under an issue Wrap up asks to close: it joins that row [ATT-24].
  // A session started from the close-issue prompt stays visible while working, even though it cannot be archived.
  { id: "agent-195", itemKey: `${REPO}#195`, kind: "fix", status: "running", minutesAgo: 10, workspace: worktree("statement-pdf-download", false, 0), title: "Statement PDF download" },
  {
    id: "agent-gl-28",
    itemKey: "gitlab.com/piedpiper/middle-out!28",
    kind: "fix",
    status: "idle",
    minutesAgo: 30,
    workspace: worktree("codec-tables-once", false, 0),
    title: "Load the codec tables once",
  },
  // Its sheet counts lines and names the terminals archiving closes, as Paseo's own sheet would.
  {
    id: "agent-bb-19",
    itemKey: "bitbucket.org/aviato/pipercoin#19",
    kind: "fix",
    status: "idle",
    minutesAgo: 40,
    workspace: { ...worktree("pay-out-on-weekends", true, 1), preview: { dirtyFiles: 2, dirtyLines: { added: 12, deleted: 3 }, terminals: ["dev", "shell"] } },
    title: "Pay out on weekends",
  },
  // The rest of Wrap up's cases, in the full Wrap up only.
  { id: "agent-183", itemKey: `${REPO}#183`, kind: "fix", status: "idle", minutesAgo: 20, workspace: worktree("retry-uploads", false, 0), title: "Retry uploads", fullWrapUp: true },
  // Taken over by someone else, with unsaved work.
  {
    id: "agent-186",
    itemKey: `${REPO}#186`,
    kind: "fix",
    status: "idle",
    minutesAgo: 40,
    workspace: { ...worktree("split-thumbnail-job", true, 1), preview: { dirtyFiles: 1, dirtyLines: { added: 4, deleted: 1 }, terminals: [] } },
    title: "Split thumbnail job",
    fullWrapUp: true,
  },
  {
    id: "agent-190",
    itemKey: `${REPO}#190`,
    kind: "review",
    status: "idle",
    minutesAgo: 60,
    workspace: worktree("add-usage-export", false, 0),
    title: "Review PR 190: Add the usage export",
    fullWrapUp: true,
  },
  // With a review sub-agent it started, archived along with it.
  {
    id: "agent-172",
    itemKey: `${REPO}#172`,
    kind: "fix",
    status: "idle",
    minutesAgo: 240,
    workspace: worktree("fix-shared-link-sizes", false, 0),
    title: "Fix sizes on shared links",
    subAgents: 1,
    fullWrapUp: true,
  },
  { id: "agent-172b", itemKey: `${REPO}#172`, kind: "address", status: "idle", minutesAgo: 250, workspace: worktree("shared-link-tests"), title: "Shared link tests", fullWrapUp: true },
];
