import { type ActionId, forgeOf, issueRef, ownStack, reviewAgain, type Target } from "./attention";
import type { AttentionConfig, SessionKind } from "./config";
import { sessionTemplate, skillsLine, templatePrompt } from "./session-templates";

// Built-in prompt templates [SES-04]. A template in config.json replaces one.
// Placeholders: {{repo}} {{number}} {{title}} {{url}} {{head}} {{base}} {{stack}} {{review}} {{context}} {{skills}}
// For Review of a stack, {{head}} is its top branch and {{review}} the PRs asking for my review.
const SWEEP = `Browser sweep, only if you're equipped to (you can run this repo's app and have browser tools): work out which pages and screens the change affects and check each one. If you can't, skip this and say so. Don't spend the session getting the app to run.`;

const STACK_INTRO = "Review the pull requests {{review}} in {{repo}}, part of the stack {{stack}} (bottom first). You are in a checkout of the top branch, {{head}}, which has every PR's changes.";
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
${again ? `   - ${again}\n` : ""}   - Findings, most important first.
   - Verdict: approve, request changes or comment, with a one-line reason.
   - Draft review comments, ready to paste, each with file:line.

Do not post anything to GitHub.

{{context}}`;
}

export const PROMPT_TEMPLATES: Record<SessionKind, string> = {
  review: reviewTemplate("Review pull request {{repo}}#{{number}}: \"{{title}}\" ({{url}}). You are in a checkout of the PR branch.", "read the description and the diff against {{base}}.", "the code it touches", ""),

  fix: `The checks on pull request {{repo}}#{{number}} "{{title}}" ({{url}}) are failing.

Find the cause and fix it on branch {{head}}. Run the relevant checks locally. Commit, but do not push: tell me what you changed and wait for me.

{{context}}`,

  address: `Pull request {{repo}}#{{number}} "{{title}}" ({{url}}) has review comments. You are on branch {{head}}.

Evaluate each comment: is it right, and what would fixing it take?
- If the fix is trivial, apply it. Trivial means no behavior change: typos, naming, comments, formatting, or a small refactor the reviewer spelled out. Commit, but don't push.
- Anything that changes behavior or needs a judgment call: don't apply it.

Then report back on every comment: what you changed, and for the rest, your evaluation and what you propose. Do not reply on GitHub.

{{context}}`,

  rebase: `Bring pull request {{repo}}#{{number}} "{{title}}" ({{url}}) up to date with its base, {{base}}.

Stack, bottom first: {{stack}}

1. Fetch, then rebase. For a stack, check out the top branch and run \`git rebase --update-refs origin/{{base}}\` so every branch in the stack moves together.
2. If the rebase had no conflicts, push every rebased branch with \`git push --force-with-lease\` and tell me it's done.
3. If you resolved conflicts, do NOT push. Explain each resolution and wait. Push with \`--force-with-lease\` only after I reply "push".

{{context}}`,

  refresh: `Draft pull request {{repo}}#{{number}} "{{title}}" ({{url}}) has gone stale.

Stack, bottom first: {{stack}}

Rebase it onto the latest {{base}} the same way as any update: \`git rebase --update-refs\` for a stack. If there were no conflicts, push with \`git push --force-with-lease\`. If you resolved conflicts, do NOT push: explain each resolution and wait until I reply "push". Then tell me briefly what the draft still needs.

{{context}}`,

  start: `Start work on issue {{repo}}#{{number}} "{{title}}" ({{url}}).

Read the issue and the code it touches, then propose a plan before changing anything.

{{context}}`,

  // Never offered without a `land` template's prompt; here only so every type has one [SES-13].
  land: `Merge pull request {{repo}}#{{number}} "{{title}}" ({{url}}) once you've checked it's approved, its checks passed and it's up to date with {{base}}, following the repository's merge rules. Tell me what you did.`,
};

// Review of a stack, while config.json doesn't replace the review template: one session for every PR asking for my review [ATT-04].
export const REVIEW_STACK_TEMPLATE = reviewTemplate(STACK_INTRO, `${STACK_DIFF} Review only those; the rest of the stack is context.`, "the code they touch", ", for each PR");

// Review asked for again after I reviewed, while config.json doesn't replace the review template: what changed since, and
// whether my earlier comments were taken up; the context says how to find it [REV-02].
export const REVIEW_AGAIN_TEMPLATE = reviewTemplate(
  "Review pull request {{repo}}#{{number}}: \"{{title}}\" ({{url}}) again. You reviewed it before, and review was asked for again. You are in a checkout of the PR branch.",
  `${AGAIN_STEP} For context, the PR's whole diff is against {{base}}.`,
  "the code the new commits touch",
  "",
  AGAIN_REPORT,
);
export const REVIEW_STACK_AGAIN_TEMPLATE = reviewTemplate(
  `${STACK_INTRO} You reviewed some of them before, and review was asked for again.`,
  `${AGAIN_STEP} For a PR asking for your review that you haven't reviewed before, ${STACK_DIFF.replace(/^for each of \{\{review\}\}, r/, "r")} Review only {{review}}; the rest of the stack is context.`,
  "the code the new commits touch",
  ", for each PR",
  AGAIN_REPORT,
);

export const ACTION_SESSION: Partial<Record<ActionId, SessionKind>> = {
  review: "review",
  fix: "fix",
  address: "address",
  rebase: "rebase",
  refresh: "refresh",
  start: "start",
  land: "land",
};

// A Jira issue's start: by its key, on the branch that carries it, leaving the issue itself to me [SRC-04, SES-04].
export const JIRA_START_TEMPLATE = `Start work on Jira issue {{key}} "{{title}}" ({{url}}).

Read the issue and the code it touches, then propose a plan before changing anything. You're on a new branch named after the issue's key, so Jira links the work to it.

{{context}}`;

export const JIRA_HANDS_OFF = "Don't comment on, assign, transition or edit the issue on Jira. Tell me instead what should change there.";

export const BITBUCKET_READ_ONLY =
  "This pull request is on Bitbucket Cloud, which Attention Span reads but never changes: don't comment, approve, request changes, merge or decline there. Report back to me instead.";

export function renderPrompt(
  kind: SessionKind,
  target: Target,
  context: string,
  config: Pick<AttentionConfig, "prompts" | "sessions">,
): string {
  const stack = target.stack ?? [];
  const reviewStack = kind === "review" && stack.length > 1;
  const again = kind === "review" && reviewAgain(target).length > 0;
  const forge = forgeOf({ target });
  const jira = forge === "jira";
  const builtIn = jira ? JIRA_START_TEMPLATE : reviewStack ? (again ? REVIEW_STACK_AGAIN_TEMPLATE : REVIEW_STACK_TEMPLATE) : again ? REVIEW_AGAIN_TEMPLATE : PROMPT_TEMPLATES[kind];
  const bitbucket = forge === "bitbucket";
  const session = sessionTemplate(config, kind);
  // The template's prompt for the forge, then the old per-type one, then the built-in, whose words say Bitbucket there.
  const chosen = templatePrompt(session, forge) ?? config.prompts[kind] ?? (bitbucket ? builtIn.replace(/GitHub/g, "Bitbucket") : builtIn);
  // A prompt that is a slash command goes as written: the command decides what happens, and anything added would be its arguments.
  const command = chosen.trimStart().startsWith("/");
  // The skills go where {{skills}} is, else after the prompt.
  const skills = skillsLine(session.skills);
  const withSkills = command || chosen.includes("{{skills}}") || !skills ? chosen : `${chosen.trimEnd()}\n\n${skills}`;
  // Bitbucket Cloud is read-only here: the agent is told to change nothing there, whatever prompt replaced the built-in [SAFE-02].
  // Land merges, as its prompt (always mine) asks, so it isn't told to leave Bitbucket alone [SES-13].
  // A Jira issue is changed only by Claim and Unclaim, so the agent leaves it alone, unless my own prompt says otherwise [SRC-04].
  const template =
    bitbucket && !command && kind !== "land"
      ? `${withSkills.trimEnd()}\n\n${BITBUCKET_READ_ONLY}`
      : jira && !command && chosen === builtIn
        ? `${withSkills.trimEnd()}\n\n${JIRA_HANDS_OFF}`
        : withSkills;
  // Review reads the whole stack; the rest act on my PRs in it [ATT-04].
  const shown = kind === "review" ? stack : ownStack(target);
  const asking = stack.filter((pr) => pr.review);
  const numbers = (prs: { number: number }[], join: string) => (prs.length ? prs : [{ number: target.number }]).map((pr) => `#${pr.number}`).join(join);
  const values: Record<string, string> = {
    repo: target.repo,
    number: String(target.number),
    key: target.kind === "issue" ? issueRef(target).replace(/^#/, "") : String(target.number),
    title: target.title,
    url: target.url,
    head: (reviewStack ? stack.at(-1)?.head : target.headRefName) ?? "",
    base: target.baseRefName ?? target.defaultBranch ?? "",
    stack: numbers(shown, " → "),
    review: numbers(asking.length ? asking : shown, ", "),
    context: context.trim(),
    skills,
  };
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match).trim();
}
