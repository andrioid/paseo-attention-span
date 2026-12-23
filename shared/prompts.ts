import { type ActionId, type AgentSummary, type Hosts, ownStack, reviewAgain, type Target } from "./attention";
import type { AttentionConfig, SessionKind } from "./config";
import { issueName, itemKey, providerOf, repoText } from "./identity";
import { SYSTEMS } from "./systems";

// Built-in prompt templates, one set for every provider [SES-04]. A template in config.json replaces one.
// Placeholders: {{repo}} {{number}} {{title}} {{url}} {{head}} {{base}} {{stack}} {{review}} {{context}}
// For Review of a stack, {{head}} is its top branch and {{review}} the PRs asking for my review.
// And the provider's words, from shared/words.ts: {{provider}} {{change}} {{Change}} {{changes}} {{pr}} {{aPr}} {{prs}} {{sigil}}, the target's own

const SWEEP = `Browser sweep, only if you're equipped to (you can run this repo's app and have browser tools): work out which pages and screens the change affects and check each one. If you can't, skip this and say so. Don't spend the session getting the app to run.`;

const STACK_INTRO = "Review the {{changes}} {{review}} in {{repo}}, part of the stack {{stack}} (bottom first). You are in a checkout of the top branch, {{head}}, which has every {{pr}}'s changes.";
const STACK_DIFF = "for each of {{review}}, read its description (linked below) and its diff against its own base (`git diff origin/<base>...origin/<head>`, branches below).";
const AGAIN_STEP = "what changed since your last review, that is the commits after the one you reviewed, found as the context below says. Check whether each of your earlier comments was addressed.";
const AGAIN_REPORT = "Your earlier comments, each: addressed, partly, or not, with where.";

// The built-in Review prompt: what to review, the sweep, and what to report.
function reviewTemplate(intro: string, read: string, touched: string, each: string, again?: string): string {
  return `${intro}

1. Review: ${read}
2. Investigate: dig into anything risky or unclear in ${touched}.
3. ${SWEEP}
4. Report back${each}:
${again ? `   - ${again}\n` : ""}   - Findings, most important first, each with its severity (🔴 blocking, 🟠 should fix, 🔵 nit), file:line and a concrete failure scenario. If there are none, say so.
   - Verdict: approve, request changes or comment, with a one-line reason.
   - Draft review comments, ready to paste, each with file:line.

Do not post anything to {{provider}}.

{{context}}`;
}

export const PROMPT_TEMPLATES: Record<SessionKind, string> = {
  review: reviewTemplate(
    'Review {{change}} {{repo}}{{sigil}}{{number}}: "{{title}}" ({{url}}). You are in a checkout of the {{pr}} branch.',
    "read the description and the diff against {{base}}.",
    "the code it touches",
    "",
  ),

  fix: `The checks on {{change}} {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}) are failing.

Find the cause and fix it on branch {{head}}. Run the relevant checks locally. Commit, but do not push: tell me what you changed and wait for me.

{{context}}`,

  address: `{{Change}} {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}) has review comments. You are on branch {{head}}.

Evaluate each comment: is it right, and what would fixing it take?
- If the fix is trivial, apply it. Trivial means no behavior change: typos, naming, comments, formatting, or a small refactor the reviewer spelled out. Commit, but don't push.
- Anything that changes behavior or needs a judgment call: don't apply it.

Then report back on every comment: what you changed, and for the rest, your evaluation and what you propose. Do not reply on {{provider}}.

{{context}}`,

  rebase: `Bring {{change}} {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}) up to date with its base, {{base}}.

Stack, bottom first: {{stack}}

1. Fetch, then rebase. For a stack, check out the top branch and run \`git rebase --update-refs origin/{{base}}\` so every branch in the stack moves together.
2. If the rebase had no conflicts, push every rebased branch with \`git push --force-with-lease\` and tell me it's done.
3. If you resolved conflicts, do NOT push. Explain each resolution and wait. Push with \`--force-with-lease\` only after I reply "push".

{{context}}`,

  refresh: `Draft {{change}} {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}) has gone stale.

Stack, bottom first: {{stack}}

Rebase it onto the latest {{base}} the same way as any update: \`git rebase --update-refs\` for a stack. If there were no conflicts, push with \`git push --force-with-lease\`. If you resolved conflicts, do NOT push: explain each resolution and wait until I reply "push". Then tell me briefly what the draft still needs.

{{context}}`,

  start: `Start work on issue {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}).

Read the issue and the code it touches, then propose a plan before changing anything.{{naming}}

{{context}}`,

  fixPr: `Investigate my {{change}} {{repo}}{{sigil}}{{number}} "{{title}}" ({{url}}), on branch {{head}}. Fix what needs fixing. Ask until clear.

Don't push or post anything to {{provider}} unless I ask.

{{context}}`,
};

// Review of a stack, while config.json doesn't replace the review template: one session for every PR asking for my review [ATT-04].
export const REVIEW_STACK_TEMPLATE = reviewTemplate(STACK_INTRO, `${STACK_DIFF} Review only those; the rest of the stack is context.`, "the code they touch", ", for each {{pr}}");

// Review asked for again after I reviewed, while config.json doesn't replace the review template: what changed since, and
// whether my earlier comments were taken up; the context says how to find it [REV-02].
export const REVIEW_AGAIN_TEMPLATE = reviewTemplate(
  'Review {{change}} {{repo}}{{sigil}}{{number}}: "{{title}}" ({{url}}) again. You reviewed it before, and review was asked for again. You are in a checkout of the {{pr}} branch.',
  `${AGAIN_STEP} For context, the {{pr}}'s whole diff is against {{base}}.`,
  "the code the new commits touch",
  "",
  AGAIN_REPORT,
);
export const REVIEW_STACK_AGAIN_TEMPLATE = reviewTemplate(
  `${STACK_INTRO} You reviewed some of them before, and review was asked for again.`,
  `${AGAIN_STEP} For {{aPr}} asking for your review that you haven't reviewed before, ${STACK_DIFF.replace(/^for each of \{\{review\}\}, r/, "r")} Review only {{review}}; the rest of the stack is context.`,
  "the code the new commits touch",
  ", for each {{pr}}",
  AGAIN_REPORT,
);

export const ACTION_SESSION: Partial<Record<ActionId, SessionKind>> = {
  review: "review",
  fix: "fix",
  address: "address",
  rebase: "rebase",
  refresh: "refresh",
  start: "start",
};

// An issue kept apart from the code is linked by its name in what's made for it, so that's asked for [ATT-03].
function naming(target: Target, sigil: string): string {
  const name = target.kind === "issue" && sigil === "-" ? issueName(itemKey(target.repo, target.number, "-")) : null;
  return name ? ` Name the branch after ${name} (as in ${name}-short-description), and begin the title of the pull or merge request with it, so the work is linked to the issue.` : "";
}

// `others`: the item's other open sessions, named so they keep in step [SES-15].
export function renderPrompt(kind: SessionKind, target: Target, context: string, config: Pick<AttentionConfig, "prompts">, hosts?: Hosts, others: AgentSummary[] = [], here?: string): string {
  const stack = target.stack ?? [];
  const reviewStack = kind === "review" && stack.length > 1;
  const again = kind === "review" && reviewAgain(target).length > 0;
  const builtIn = reviewStack ? (again ? REVIEW_STACK_AGAIN_TEMPLATE : REVIEW_STACK_TEMPLATE) : again ? REVIEW_AGAIN_TEMPLATE : PROMPT_TEMPLATES[kind];
  const template = config.prompts[kind] ?? builtIn;
  // Review reads the whole stack; the rest act on my PRs in it [ATT-04].
  const shown = kind === "review" ? stack : ownStack(target);
  const asking = stack.filter((pr) => pr.review);
  const { sigil, provider, change, Change, changes, pr, aPr, prs } = SYSTEMS[providerOf(target.repo, hosts)];
  const numbers = (prs: { number: number }[], join: string) => (prs.length ? prs.map((pr) => `${sigil.pr}${pr.number}`) : [`${sigil[target.kind]}${target.number}`]).join(join);
  const values: Record<string, string> = {
    provider,
    change,
    Change,
    changes,
    pr,
    aPr,
    prs,
    sigil: sigil[target.kind],
    repo: target.repo,
    number: String(target.number),
    title: target.title,
    url: target.url,
    head: (reviewStack ? stack.at(-1)?.head : target.headRefName) ?? "",
    base: target.baseRefName ?? target.defaultBranch ?? "",
    stack: numbers(shown, " → "),
    review: numbers(asking.length ? asking : shown, ", "),
    context: context.trim(),
    naming: naming(target, sigil.issue),
  };
  const prompt = template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match).trim();
  return others.length ? `${prompt}\n\n${othersLine(others, target.kind === "issue" ? "issue" : pr, here)}` : prompt;
}

// The item's other sessions, each by its title and the repository it works in, with its host where one on another host,
// this session's `here` too, has the same path [SES-15].
function othersLine(others: AgentSummary[], of: string, here?: string): string {
  const repos = [...(here ? [here] : []), ...others.flatMap(({ workspace }) => (workspace?.repo ? [workspace.repo] : []))];
  const named = others.map((agent) => [agent.title ? `"${agent.title}"` : "a session", agent.workspace?.repo ? `in ${repoText(agent.workspace.repo, repos)}` : null].filter(Boolean).join(" "));
  return `Other sessions work on this ${of} too: ${named.join("; ")}. Keep your changes in step with theirs.`;
}
