---
name: verify-plugin
description: Verify this Paseo plugin end to end in an isolated Docker preview. Typecheck and test, run the plugin in a throwaway Paseo daemon on fixture data, and read screenshots. While iterating, run only the shot you're changing, by its name (about 15 seconds), and read only it; run everything, every layout at desktop and phone width in dark and light themes, once, when the work is done (about 3 minutes). Use after changing UI, the classifier, fixture data or anything the screen shows, and before asking the user to look. Never use the user's own Paseo daemon for this.
---

# Verify the plugin

## Ground rule

Never connect a browser, SDK client or script to the Paseo daemon that runs you (`~/.paseo`, `127.0.0.1:6767` on the host). The user forbids it: "I don't want the agent accessing what controls the agent." The preview below runs its own daemon in a container. Installing or reloading the plugin on the user's daemon happens only when they ask, and only through `paseo plugin install`/`reload`.

## Steps

1. **Check:**
   ```bash
   npm run check   # requirements, format, lint, dead code, typecheck, tests; each runs alone too, see CONTRIBUTING.md
   ```
   Fix failures first. The preview compiles the same source, and type errors show up there as load failures.

2. **Preview:**
   ```bash
   npm run preview -- desktop-dark-doing-sheet   # one shot in one layout: about 15 seconds
   npm run preview -- doing-sheet                # that shot in every layout that has it
   npm run preview -- doing-sheet,history        # several, comma-separated
   npm run preview -- phone                      # every shot in the layouts containing "phone" (or "desktop-dark", "light", …)
   npm run preview                               # everything: every layout, every shot
   ```
   - **Iterate on the shot you're changing, by its name** (the file name without `.png`, from the table below). Only the scenarios that take it run, and only the shots you named are written. `node preview/shots.mjs list` lists every name; an unknown name fails at once and suggests near ones.
   - **Run everything once, when the work is done** and before asking the user to look, then `npm run screenshots` if the UI changed.
   - `preview/run.sh` builds the image (cached after the first time), clears `preview/out/`, and runs one container per layout, two at a time: everything takes about 3 minutes, one shot about 15 seconds. Each container has its own daemon, so nothing one layout changes reaches another. A layout's full output is `preview/out/<layout>.log`.
   - Each layout prints `ok <layout> in …s`, or `failed <layout> <scenario>: <reason>` for each scenario that failed. After a failure the layout starts over and runs its remaining scenarios, so one failure doesn't hide another. Each scenario's time is in the layout's log. The slowest is `clear` (`doing-clear` and `next-up-setup`), as it refreshes both feeds to a quiet day and back.
   - On failure it saves `<layout>-<scenario>-failure.png` and prints the container daemon's log tail.

3. **Read the screenshots** in `preview/out/` with the Read tool. Each layout is `{desktop,phone}-{dark,light}`, and each gives you:

   Every tab shows all four mock systems side by side: GitHub, GitLab, Bitbucket and Jira (`server/mock/preview-*.ts`). Shots are kept only where the look is the point; states and results of actions are checked by tests against the mock.

   | File | Shows |
   |---|---|
   | `<layout>-host-notice.png` | The first host announced beside GitHub (bitbucket.org), with Got it and Settings, as the layout's daemon first lists the others |
   | `<layout>-doing.png` | Doing, every section, cards from all four systems: Wrap up first, Jira's issues leading the pull requests made for them on Bitbucket and GitHub [ATT-03] |
   | `<layout>-history.png` | History: unread **Changed by others** with Got it and Mark all as read, Filter, then the weeks with every system's finished work [HIS-07] |
   | `<layout>-waiting.png` | Waiting by who it waits on, whoever blocks the most first; amber ⌛ ages where a nudge is fair, icon-only Markdown copy on each heading [ATT-11, WAI-03] |
   | `<layout>-next-up.png` | Assigned, then Unclaimed, from GitHub, GitLab and Jira: kind tiles, project and status, priority in its color, effort and scope pills [NXT-15] |
   | `<layout>-doing-in-progress.png` | In progress, last in Doing: someone else's issue as a plain card, an issue started from Next up with "agent idle", then my drafts [PRS-05, SES-11] |
   | `<layout>-doing-wrap-all.png` | Wrap up with every case (`fixture-full-wrap-up`): taken over, a review's session, several sessions, and worktrees that stayed [ATT-22]. The tabs' Wrap up has one row from each host with code |
| `<layout>-doing-wrap-sheet.png` | The sheet of Bitbucket's "Pay out on weekends" in Wrap up: Continue session, Open PR on Bitbucket, Archive session apart, and the size [ATT-22] |
   | `<layout>-doing-wrap-ask-sheet.png` | The sheet of "Usage statements as PDF": "Close #152?", Keep open, its merged PRs, its working session [ATT-24] |
   | `<layout>-doing-wrap-dirty.png` | Archive session on the dirty row: the confirmation shaped like Paseo's, with uncommitted changes, unpushed commit and terminals |
   | `<layout>-doing-hint.png` | Desktop only: pointing at "⌛ dinesh · 7h" floats "Waiting on dinesh since …" beside it; nothing below moves [ATT-19] |
   | `<layout>-waiting-sheet.png` | The sheet of "Compression ratios round wrong": gilfoyle and dinesh by name, Open issue on GitHub, the start line, Dismiss apart [ATT-08] |
   | `<layout>-doing-sheet.png` | The sheet of "Show the Weissman score on the upload page": what the card knows, Fix CI with its working session, Rerun failed jobs, Dismiss apart, the size [PRS-15] |
   | `<layout>-doing-issue-sheet.png` | The sheet of the issue "The compression index is a week out of date": its stack of PRs, Continue session, Rebase stack, Open issue / Open PR [ATT-03, ATT-12] |
   | `<layout>-doing-review-sheet.png` | The sheet of "Add a status page": Continue session (working), Review…, Open PR on GitHub |
   | `<layout>-doing-reviewers.png` | The reviewer picker: Suggested by GitHub (jared ticked), Recent, Teams, the login field, Request 1 reviewer [PRS-12] |
   | `<layout>-doing-options.png` | The Options modal from "Address comments…": workspace, profile, prompt [SES-02] |
   | `<layout>-doing-merge-confirm.png` | The Merge confirmation on the first Ready card (Bitbucket's "Show payout fees"), clipped to a band around it |
   | `<layout>-doing-close-confirm.png` | Close from the issue "The compression index is a week out of date": the stack's top PR, my reason, "Also close #90" ticked, naming #103 that stays open [PRS-16] |
   | `<layout>-doing-feedback.png` | Feedback from the bottom of the tab: its three lines [FB-01] |
   | `<layout>-history-filter.png` | History's Filter sheet: Finished always ticked and disabled, Reviewed and Changed by others [HIS-07] |
   | `<layout>-next-up-sheet.png` | The sheet of "Folder import skips hidden files": Investigate…, Open issue, Unclaim and Close issue apart |
   | `<layout>-next-up-options-repo.png` | Investigate… on Jira's NET-311, whose code lives in two repositories: the Repository row with Other…, then workspace, profile and prompt [SES-02, SES-07] |
   | `<layout>-next-up-close.png` | Close issue: the confirm bar with a comment field, Completed, Not planned, Cancel [NXT-11] |
   | `<layout>-next-up-new-issue.png` | New issue: what it's about, where it goes, profile [ISS-01] |
   | `<layout>-next-up-by-repo.png` | Unclaimed grouped by repository [NXT-14] |
   | `<layout>-next-up-filter.png` | The Filter sheet: Source, Project and Scope, Backend ticked [NXT-03, NXT-09, NXT-12] |
   | `<layout>-settings.png` | Settings from the gear: the Sources tab, each place by host with what shows, Next up and its code, Defaults & ranking beside a host [SET-02] |
   | `<layout>-settings-source.png` | Jira's NET: assigned issues, Next up's switch, its two saved code repos and a suggestion from a merged PR [SES-07, SES-13] |
   | `<layout>-settings-defaults.png` | github.com's Defaults & ranking: where Next up suggests from, My repos, the issue fields and Projects [NXT-04, NXT-16] |
   | `<layout>-settings-add.png` | Add a source on github.com: `hooli` from my memberships and Paseo projects there to pick, a search over them [SRC-02, NXT-04] |
   | `<layout>-settings-added.png` | `piedpiper/web` added to github.com: its page, shown via `piedpiper`, its code automatic [SRC-02] |
   | `<layout>-settings-general.png` | General: Only questions count as waiting on, and the agent and review profiles [WAI-01, SES-01] |
   | `<layout>-settings-accounts.png` | Accounts: each host's account, its CLI and its switch [SRC-07] |
   | `<layout>-settings-signed-out.png` | Signed out of GitHub (`fixture-signed-out`): Needs you above the tabs, with Copy command and Check again [SET-03, SRC-07] |
   | `<layout>-setup.png` | The setup checklist, from a `config.json` that doesn't parse [SET-01] |
   | `<layout>-update-partly.png`, `-update-partly-details.png` | "Partly updated" above the lists with Details, and what Details opens: the problems, then the log command |
   | `<layout>-host-waiting.png` | GitLab asking for no more requests: a quiet amber ⚠ before ⟳, no line; on desktops its words on hover [GH-01] |
   | `<layout>-doing-clear.png` | Doing with nothing in it: its horizon, at a real screen's height [ATT-18] |
   | `<layout>-next-up-setup.png` | Next up with nowhere to look: no sources in config.json [NXT-13] |
   | `<layout>-next-up-code-repo.png` | Start on an issue in `piedpiper/issues`, which has no checkout: the search asking where its code lives, the likely ones first [SES-07, SES-13] |

   Viewports are tall (desktop 1280×3000, phone 390×4200) because the plugin screen scrolls inside its own view; each shot is clipped to where the content ends. Sheets and modals are clipped to a band around the dialog, so their thumbnails stay readable. Faces on cards and in sheets carry an icon tight against the picture saying what they are: ⌛ someone I wait on, ✏️ who opened it, the Changes requested icon for a review bot's comments. Quotes have none [ATT-19]. Their words, and an amber age's, show on hover through `Hint`, floating over the card without moving anything; only the `*-hint`/`*-too-long` shots show them. Look for:
   - text that's unreadable in either theme
   - chips or buttons that overflow on the phone
   - missing icons (an unknown icon renders nothing)
   - wrong sections or counts
   - anything that differs from what the change intended

## What to run for which change

| Change | Run |
|---|---|
| One system (`server/<system>/`) | `npm test -- server/<system>` and its contract run (`npm test -- server/contract -t GitLab`, by its name there); no screenshots |
| Core logic (`server/`, `shared/`) | Tests: `npm test -- <path>`. A state or the result of an action is a test asserting the view, on the mock (`onMock()`, `harness()` in `server/test-harness.ts`), not a shot |
| A screen (`client/`) | That screen's shot or two, by name: `npm run preview -- doing-sheet,desktop-dark-doing` |
| The interface between systems and the core (`server/source.ts`, `server/mock/`) | The contract suite: `npm test -- server/contract` |
| Before a PR | `npm run check`, then the full run (`npm run preview`) and `npm run screenshots` if the UI changed |

4. **Refresh the docs screenshots** after visible UI changes: `npm run screenshots` copies a curated set from `preview/out/` into `docs/screenshots/`, without running the preview again. It copies only a finished full run of the current source: a full run writes `preview/out/manifest.json` with a hash of what it was shot from (`preview/fingerprint.mjs`), and any change since, or a run with a selection, makes it refuse. Commit the copies with the change.
5. **Report** what you looked at and what you saw. Say plainly that native iOS/Android wasn't covered.

## How it works

| Piece | Where |
|---|---|
| Image: Node 24, Chromium, `playwright-core`, nothing else. Every worktree shares it, so the entrypoint, shooter and config aren't in it: each run takes its own from the mounted plugin | `preview/Dockerfile` |
| Starts a daemon with `--home /tmp/paseo-home`, sets `pluginsEnabled`, `features.webUi.enabled` (the daemon serves the web app itself), dictation and voice off, then installs `/plugin` and runs the shooter | `preview/entrypoint.sh` |
| Opens `http://127.0.0.1:6767/` inside the container, clicks the "Attention" sidebar entry, then runs each selected scenario | `preview/shoot.mjs` |
| Layouts, scenarios and their shots, and how a selection picks them | `preview/shots.mjs` |
| Plugin config inside the container (Next up sources, and Effort with its own order) | `preview/plugin-config.json` |
| The preview's port: mock hosts, what the `fixture-<name>` files in the plugin's config folder script, made-up notes and kept worktrees | `server/mock/preview.ts` |
| Each mock host's made-up content and answers (sheet details, reviewer choices, settings checks); sessions are `shared/fixture-sessions.ts` | `server/mock/preview-{github,gitlab,bitbucket,jira}.ts` |
| A local repo with the `piedpiper/middle-out` remote registered as a project, with a worktree workspace on `branch-102`, so Options has a project and a workspace to offer. `piedpiper/issues` has no project on purpose | `preview/entrypoint.sh` |

- **Mounts:** Paseo from the host install, read-only (`readlink -f $(command -v paseo)`, three levels up). The repo, read-only. `preview/out`, writable.
- **Not available inside:** `~/.paseo`, `gh`, the host loopback. Relay is off. The only outside traffic is GitHub avatar images.
- **Fixture mode:** `PASEO_ATTENTION_SPAN_FIXTURE=1` makes the server use mock hosts (`server/mock/preview.ts`) instead of any CLI. The entrypoint signs GitLab, Bitbucket and Jira in beside GitHub with `fixture-<name>` files before the daemon starts; `preview/plugin-config.json` covers each. Their taps succeed; each refresh makes their content anew.

## Keeping it useful

- **New screen states:** when you add a section, chip, action or row state, add a case to the made-up GitHub in `server/mock/preview-github.ts` so the preview shows it. Session states come from `shared/fixture-sessions.ts`. The test "covers every section with the preview's made-up GitHub" in `server/classify.test.ts` fails until a new section shows there.
- **New interactions:** to screenshot one (a modal, Options, a confirm bar), add a scenario: its name and shots in `SCENARIOS` in `preview/shots.mjs`, in the order it should run, and what it does under the same name in `run` in `preview/shoot.mjs`. A scenario starts on the plugin's screen with nothing open, goes to its tab with `tab()`, and leaves things as it found them: close what it opened, clear filters it set, restore config.json in a `finally`. Related shots that build on each other share one scenario. Mark one `last` if it changes the daemon for good, and `desktop` if it needs a pointer. Add a shot only where the look is the point (a screen, sheet, modal, picker, confirm bar, layout); a state or the result of an action is a test, and one mixed screen shows every system, so no per-system copies. Find elements by visible text or accessibility label, and only press things that don't call GitHub. Take every shot through `capture()` (or `shot`, `modalShot`, `bandShot`, `top`), so a selection writes only what it asked for.
- **No fixed sleeps.** Wait for what the shot shows (`locator.waitFor`), then `settled()`: it returns once nothing in the page has changed for 150 ms, no CSS transition is running and every image has loaded. A `waitForTimeout` costs its full length in every layout and still guesses.
- **Tabs on phones are icon-only,** so the shooter finds them by `accessibilityLabel` ("Doing, 11"). Keep that label on the `Tab` component.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `failed …: locator.click: Timeout` on the sidebar entry | The plugin didn't load. The log tail shows `[paseo]` errors: compile errors, imports across `client/`/`server/`. The image rebuilds automatically; plugin source is mounted, not copied. |
| The connect screen ("Welcome to Paseo") instead of the app | `features.webUi.enabled` didn't apply. Check `entrypoint.sh`. Don't fall back to `app.paseo.sh`. |
| "Rejected connection from origin" in the log | Something loaded the app from another origin. Use the daemon-served UI. |
| Daemon never reports `running` | Paseo's version changed and its Electron binary needs a library missing from the image. Add it to the `apt-get install` line. |
| Screens show old code | Nothing is cached between runs except the image; check that you saved the files. |
