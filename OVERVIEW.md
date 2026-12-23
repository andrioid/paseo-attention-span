I made Attention Span because my attention was getting spread across too many repos, reviews and agent sessions, and GitHub's answer to that is... more notifications.

So this goes the other way. You get one short list of the issues and PRs that are actually waiting on you, grouped by *why*, and a button to start a Paseo agent session when you want help. The sidebar entry shows a count, so you can ignore it with confidence.

It reads GitHub, GitLab, Bitbucket, Tangled and Jira, whichever of them you're signed in to, and puts it all in the same list. Your work doesn't care which system it's on, so I figured the list shouldn't either.

There are four tabs: what needs me now, what's out of my hands, what I'll pick up next, and what I actually got done.

## Doing

This is the tab you'll live in. Items are grouped by reason: someone's waiting for your reply, a review was requested, CI is failing, it's ready to merge, and so on. Each item shows up once, under its most urgent reason. An issue and the PRs that close it count as one item, and so does a stack of PRs.

At the top is **Wrap up**. It lists merged, closed or handed-off work that still has a Paseo session open. Archive puts the session and its worktree away. It leaves alone worktrees another session still uses, and your own checkout. It also checks for uncommitted or unpushed work first, because there's no Undo.

![Doing](docs/screenshots/desktop-dark-doing.png)

Every item has one main button that matches why it's there: Reply, Review, Fix CI, Merge. Open the item to see every action, each with a line saying what it'll do. I wanted buttons you can press without wondering what's about to happen to your repo.

![An item's actions](docs/screenshots/desktop-dark-doing-sheet.png)

When someone asks what you're up to, **Copy doing** at the bottom of Doing (or in ⌘K) gives you your own work as a Markdown list, tagged by kind like History's. Reviews and replies stay out of it.

Mentions clear when you reply or react (Bitbucket has no reactions, so there it's a reply). Team mentions don't count, because "@everyone-in-backend" isn't really a question for *me*. If something's just an FYI, dismiss it.

## Waiting

This is your work where someone else has the next move: a review you asked for, CI running, a question nobody's answered, someone you tagged who hasn't replied. It's grouped by who you're waiting on. After three days an item turns amber, but only when a nudge would be fair. **Copy list** gives you that person's items as Markdown, ready to paste into a message.

Otherwise there's nothing to do here, and that's kind of the point. It's tracked, so you can stop holding it in your head.

![Waiting](docs/screenshots/desktop-dark-waiting.png)

## Next up

For when your plate is clear. It does happen. Issues assigned to you come first, then unclaimed ones from the repos you point it at. It ranks by priority and effort where it can find them: GitHub's issue fields, or GitLab's scoped labels like `priority::1`. Jira issues bring their own priority along. It also shows whether someone already has a PR open, which has saved me from redoing a colleague's work more than once.

**Start** launches an agent that reads the issue and proposes a plan. **New issue** (also in ⌘K) takes a line or two, and an agent turns that into a proper issue. It checks for duplicates and shows you the result before anything is posted.

![Next up](docs/screenshots/desktop-dark-next-up.png)

## History

What you finished in recent weeks, grouped by week. There's a copy button per week for a Markdown list, tagged 🐞 bug, 🚀 feature or 🔧 task. That's my standup prep now. It takes about four seconds, or less with **Copy this week** in ⌘K.

Things other people did to your work, like merging your PR or taking an issue over, wait at the top until you've seen them. None of it is a to-do, but it shouldn't happen behind your back either.

![History](docs/screenshots/desktop-dark-history.png)

## Agent sessions

Review reviews and reports back. It doesn't post anything, so you're still the one with opinions in public. Fix CI and Address comments commit but don't push. Rebase and Refresh draft push only if the rebase had no conflicts. Everything else (merge, rerun jobs, request review) changes things there right away, so merge and close ask first, and most actions offer an Undo. I mis-tap more than I'd like to admit.

Sessions start in a worktree with the item's context already in the prompt. Once an item has a session, its button opens that session instead of starting another.

Issues don't always live with their code. A Jira project, or a GitHub repo that only holds issues, can have its code in one repo or several, on any host. The first time you start on one, it asks where, with a search over your Paseo projects and the likely ones first (say, the repo a PR for one of its issues was merged in). It remembers every pick. With one known, it goes straight there, and **Change repo** right after takes it back if that was the wrong one. With several, it asks each time. When one issue has sessions in two repos, each knows about the other.

## Setup

It works with whichever of these CLIs is signed in on the machine running the Paseo daemon. One is enough. It borrows their sign-ins and keeps no token of its own.

| System | CLI | What shows up | What it can change there |
|---|---|---|---|
| GitHub | `gh` | Issues and PRs, in every tab | Merge, close, ready, reviewers, rerun, auto-merge, claim, reactions, and a few more |
| GitLab | `glab` | Issues and MRs, in every tab | About the same as GitHub |
| Bitbucket Cloud | `bkt` | PRs in Doing, Waiting and History. It has no issues | Merge, close, ready and reviewers |
| Tangled | `tangled` | PRs, assignments, mentions, CI and completed work | Merge, close, reopen, claim, unclaim, react and retry failed workflows |
| Jira Cloud | `twg` | Your issues and unclaimed ones in Next up and History, and leading the PRs made for them | Claim and Unclaim. That's it |

- Your repos registered as Paseo projects with their GitHub, GitLab, Tangled or Bitbucket remote, so it can start sessions in them. Items from other repos still show up; you just open them where they live.
- Paseo 0.20.0 or later. I've only tested it on Linux, so other platforms are either a pleasant surprise or a bug report.

If nothing's signed in, or `config.json` won't parse, you get a checklist instead of the lists. If one system is signed out and another isn't, it says so above the tabs and gets on with the rest. If GitLab doesn't show: check `glab auth status` on that machine. If that's fine, its token is probably in a keyring the daemon can't reach. You don't need to configure anything to start. The gear on the screen opens Settings: **Sources** lists each place your work comes from once, with what shows, whether Next up suggests from it and where its code lives; **General** has your own preferences and the agent profiles; **Accounts** has a switch per host. A broken connection shows at the top until it works again, and nothing does while everything works. The rest (prompts, merge methods) lives in `~/.config/paseo-attention-span/config.json`, in JSON. Sorry.

It doesn't read your GitHub notifications or mark GitLab to-dos done. It looks for what needs you, so you can [turn GitHub's off](https://github.com/settings/notifications) without missing anything it would have shown you. I did, and it's been nice.

### Tangled

An assigned PR shows up under **Pull requests assigned to you**. A comment or a thumbs-up never counts as formal approval. A PR with no verified passing pipeline stays in progress unless there’s another reason to act. History checks up to 50 merged PRs and 50 closed issues per search, newest by opening date. Older tickets finished recently can be missing.

Merge checks the submitted round, branch, conflicts and pipeline again. The CLI merges the latest round, so another submission during the final request could replace the one you saw. If the result is uncertain, check the target branch and ticket before trying again. The code can land even if the ticket stays open.

## Your data

- **GitHub:** it reads through `gh`, limited to what you've configured. It stays well inside the hourly API allowance, extra refreshes after your sessions' turns, while your CI runs and when you open it included, and it backs off when GitHub asks it to. I didn't want to be the reason the org hits its rate limit.
- **GitLab:** it reads through `glab`, on the one host it uses. A refresh sends at most 15 requests, and waits when GitLab asks it to.
- **Bitbucket:** it reads through `bkt`, a few dozen requests a refresh. Merge, Close, Ready and reviewers are all it changes there.
- Tangled uses the active account in `tangled auth status`. It searches across repositories by default. To narrow that search, add repositories such as `tangled.org/core` in Settings. It reads conversations for mentions and replies. New PR worktrees use a local branch at the submitted commit. A push to the source branch only changes the PR when you resubmit.
- **Local:** a cache and your dismissals live in `~/.config/paseo-attention-span/state.json`. That's it.
- **Updates:** about twice a day it asks Paseo whether there's a newer version. Nothing installs until you tap Update.
- **Agent providers:** a session's prompt carries the item's context (comments, review threads, CI logs) to whichever provider your agent profile uses.

It's one host per system: github.com, the GitLab your `glab` uses, Bitbucket Cloud, Tangled.org and the Jira Cloud site your `twg` is on. I've only checked gitlab.com; a self-managed one may work, and I'd like to hear either way. If your setup breaks it, I'd honestly like to hear about it.
