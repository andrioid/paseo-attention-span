import type { StackPr } from "../shared/attention";
import type { ProviderId } from "../shared/identity";
import { sameName } from "../shared/names";
import { SYSTEMS } from "../shared/systems";
import { clip, join, notShown, sinceSteps } from "./prompt-text";

// What a session's prompt is told of its item [SES-04]: read by each provider's adapter, and written out here, once for all.

// Someone's words; null for an account that's gone.
export interface Remark {
  by: string | null;
  body: string;
}

export interface TalkThread {
  // Where in the code it is.
  place: string;
  resolved: boolean;
  remarks: Remark[];
  // How many more it has.
  more: number;
}

export interface SessionContext {
  provider: ProviderId;
  // Where the rest of a part is.
  url: string;
  // Said first, in the adapter's words: where the item is, or that it couldn't be read.
  first?: string[];
  // My branches, bottom first, or a whole stack's, each with the page of one asking for my review.
  branches?: StackPr[];
  stack?: (StackPr & { asks?: string })[];
  talk?: { description: string; comments: Remark[]; more: boolean; total?: number };
  feedback?: {
    // With what each reviewer wrote, where that's told apart from the comments.
    reviews: { by: string | null; state: string; body?: string }[];
    // The unresolved ones, and whether there may be others.
    threads: TalkThread[];
    moreThreads: boolean;
    comments?: Remark[];
    unread: string[];
  };
  // What failed and the logs of some of it, each with its heading; or a line saying that nothing did.
  checks?: string | { heading: string; failed: { name: string; url?: string }[]; logs: { heading: string; text: string }[] };
  again?: LastReview[];
}

// Where I left off on one asking for my review again [REV-02].
export interface LastReview {
  // Where several are told apart.
  number?: number;
  url: string;
  me: string;
  did: string;
  // The commit I reviewed, or in `gone` why it isn't known.
  reviewed: string | undefined;
  gone: string;
  head: string;
  base: string;
  reviews: { state: string; at: string | null; body: string }[];
  comments: Remark[];
  // Those I'm in.
  threads: TalkThread[];
  unread: string[];
}

const LOG_LINES = 120;

const who = (by: string | null, me?: string) => (me && sameName(by, me) ? "you" : `@${by ?? "ghost"}`);
const says = ({ by, body }: Remark, max: number, me?: string) => `${who(by, me)}: ${clip(body, max)}`;
const list = (heading: string, lines: string[], between = "\n") => (lines.length ? `${heading}:\n${lines.join(between)}` : "");

function thread({ place, resolved, remarks, more }: TalkThread, url: string, max: number, me?: string): string {
  const state = me === undefined ? "" : ` (${resolved ? "resolved" : "unresolved"})`;
  const left = notShown(more, "more comments", url);
  return [`- ${place}${state}`, ...remarks.map((remark) => `  ${says(remark, max, me).replace(/\n/g, "\n  ")}`), left && `  ${left}`].filter(Boolean).join("\n");
}

function talkText({ description, comments, more, total }: NonNullable<SessionContext["talk"]>, url: string): string {
  const older = more ? `Showing the last ${comments.length}${total ? ` of ${total}` : ""} comments; the rest are at ${url}` : "";
  const said = comments.map((remark) => says(remark, 800));
  return join(`Description:\n${description.trim() || "(empty)"}`, list("Recent comments", said.length && older ? [older, ...said] : said, "\n\n"));
}

function feedbackText({ reviews, threads, moreThreads, comments = [], unread }: NonNullable<SessionContext["feedback"]>, url: string): string {
  const worded = reviews.some(({ body }) => body);
  const none = moreThreads ? "" : "No unresolved review threads.";
  return join(
    list(
      worded ? "Review summaries" : "Reviews",
      reviews.map(({ by, state, body }) => `- ${who(by)}${body ? ` (${state}): ${clip(body, 1500)}` : `: ${state}`}`),
    ),
    list(
      "Unresolved review threads",
      threads.map((of) => thread(of, url, 1500)),
    ) || none,
    list(
      "Latest comments outside threads",
      comments.map((remark) => says(remark, 800)),
      "\n\n",
    ),
    ...unread,
  );
}

function againText({ number, url, me, did, reviewed, gone, head, base, reviews, comments, threads, unread }: LastReview, provider: ProviderId): string {
  const { sigil, pr } = SYSTEMS[provider];
  return join(
    `Your last review${number === undefined ? "" : ` of ${sigil.pr}${number}`}: ${did}.\n${sinceSteps(reviewed, head, base, { gone, pr })}`,
    list(
      "What you wrote in your reviews",
      reviews.map(({ state, at, body }) => `- ${state}${at ? `, ${at}` : ""}: ${clip(body, 1500)}`),
    ),
    list(
      "What you wrote outside threads",
      comments.map((remark) => says(remark, 800, me)),
      "\n\n",
    ),
    list(
      "Review threads you're in, with the replies",
      threads.map((of) => thread(of, url, 800, me)),
    ),
    ...unread,
  );
}

function checksText(checks: NonNullable<SessionContext["checks"]>): string {
  if (typeof checks === "string") return checks;
  return join(
    list(
      checks.heading,
      checks.failed.map(({ name, url }) => `- ${name}${url === undefined ? "" : ` ${url}`}`),
    ),
    ...checks.logs.map(({ heading, text }) => `${heading} (last ${LOG_LINES} lines):\n${text.trim().split("\n").slice(-LOG_LINES).join("\n")}`),
  );
}

export function contextText({ provider, url, first = [], branches, stack, talk, feedback, checks, again = [] }: SessionContext): string {
  const branch = ({ number, head, base }: StackPr) => `- ${SYSTEMS[provider].sigil.pr}${number}: ${head} (on ${base})`;
  return join(
    ...first,
    branches ? `Branches, bottom first:\n${branches.map(branch).join("\n")}` : "",
    stack ? `Stack, bottom first:\n${stack.map((pr) => `${branch(pr)}${pr.asks ? `, review requested: ${pr.asks}` : ", mine"}`).join("\n")}` : "",
    checks ? checksText(checks) : "",
    feedback ? feedbackText(feedback, url) : "",
    talk ? talkText(talk, url) : "",
    ...again.map((review) => againText(review, provider)),
  );
}
