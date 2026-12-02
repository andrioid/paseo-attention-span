---
name: verify-plugin
description: Verify this Paseo plugin end to end in an isolated Docker preview. Typecheck and test, run the plugin in a throwaway Paseo daemon on fixture data, and read screenshots. While iterating, run only the shot you're changing, by its name (about 15 seconds), and read only it; run everything, every layout at desktop and phone width in dark and light themes, once, when the work is done (about 4 minutes). Use after changing UI, the classifier, fixture data or anything the screen shows, and before asking the user to look. Never use the user's own Paseo daemon for this.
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
   - `preview/run.sh` builds the image (cached after the first time), clears `preview/out/`, and runs one container per layout, two at a time: everything takes about 4 minutes, one shot about 15 seconds. Each container has its own daemon, so nothing one layout changes reaches another. A layout's full output is `preview/out/<layout>.log`.
   - Each layout prints `ok <layout> in …s`, or `failed <layout> <scenario>: <reason>` for each scenario that failed. After a failure the layout starts over and runs its remaining scenarios, so one failure doesn't hide another. Each scenario's time is in the layout's log. The slowest is `clear` (the `*-clear`, `doing-dismissed` and `next-up-setup` shots): about a minute on phones, as it dismisses every row through Paseo's sliding sheet.
   - On failure it saves `<layout>-<scenario>-failure.png` and prints the container daemon's log tail.

3. **Read the screenshots** in `preview/out/` with the Read tool. Each layout is `{desktop,phone}-{dark,light}`, and each gives you:

   | File | Shows |
   |---|---|
   | `<layout>-doing.png` | Doing tab, every section |
   | `<layout>-doing-sheet.png` | The sheet of "Show delivery dates on the order page" (a bottom sheet on phones): what the card knows, with "⌛ alice", asked to review and not yet (the requested review bot isn't shown) [PRS-15], then Fix CI as its running session with a "working" badge, Rerun failed jobs with the made-up failing checks on one line ("N failed · names · not rerun" or an amber "↻ rerun once"), a muted "Start another session…", Dismiss apart in a block of its own with a grey icon, then the fetched size |
   | `<layout>-doing-issue-sheet.png` | The sheet of the issue "Supplier prices are a week out of date": "#90 · acme/shop" on top with no PR facts repeated, its stack of PRs, each with a GitHub icon and opening that PR, #103 tinted with "actions apply here" and its "1 behind main" and "approved" said only there, then "Continue session" (no kind, needs you) first, Rebase stack as its working session, the GitHub line split into "Open issue #90" and "Open PR #103 · 1 of 2", each with a copy icon (one above the other on phones), Dismiss apart, then "PR #103 · +… · … files" |
   | `<layout>-doing-stack-issue-sheet.png` | The sheet of the issue "The calendar can't be used with a keyboard": the a11y stack (#105–#107) that GitHub links to no issue, grouped under it because its top PR says "Closes #132" (its bottom PR's "for #132" alone wouldn't) |
   | `<layout>-doing-review.png` | Review requested: the "Price rules" stack as one item with "stack of 2" and "agent idle", and "Add a status page" with an "agent working" chip and Open session, from a session started outside Attention Span [SES-08]. "Show shipping estimates at checkout" (alice) and "Group order emails by customer" (bob), asked again after I reviewed them, each with a "review again" chip: the first has an idle Review session, so its card offers Open session; the second has none, so Review again [REV-02]. Each shows its author as "✏️ bob", without a time [ATT-19] |
   | `<layout>-doing-review-sheet.png` | The sheet of "Add a status page": "Continue session" (no kind, working) first, then Review… still offered, Open PR on GitHub, a muted "Start another session…" |
   | `<layout>-doing-review-stack-sheet.png` | The sheet of "Price rules: data model", bob's stack of two (#196, #197) asking for my review, one item [ATT-04]: #197 beneath it, "Continue session" (idle) for the session started on #197, then Review stack… for #196 and #197 |
   | `<layout>-doing-acknowledge.png` | The 👍 picker from "Publish security.txt": two waiting comments in full, rendered as Markdown, both ticked |
   | `<layout>-doing-needs-reviewer.png` | The Needs a reviewer section: "Export invoices as CSV" with Request review and Merge in its sheet, "Log slow database queries" with a CI running chip |
   | `<layout>-doing-ready.png` | The Ready to merge section: "Cache exchange rates daily", approved by alice, with "⌛ bob · 9d" because bob was asked and hasn't reviewed yet; it's under bob in Waiting too [PRS-15]; "Lazy-load product images" with an "optional checks failing" chip and "Compress API responses" with "required checks passed", both offering Merge [PRS-14]. "Sign the release artifacts" isn't here: it waits in Waiting for review with "blocked by repo rules" and no person [PRS-13] |
   | `<layout>-doing-in-progress.png` | In progress, last in Doing: "Plan single sign-on for partners" first, a plain card for someone else's issue (acme/platform#205) whose session needs me, then "Orders export times out for big shops" (#150), started from Next up, with Next up's pills, "agent idle" and Open session, then my drafts [PRS-05, SES-11]. #150 is gone from Next up |
   | `<layout>-doing-in-progress-sheet.png` | The sheet of the plain card "Plan single sign-on for partners": "acme/platform#205" on top, "Continue session" with a "needs you" badge, Open issue on GitHub, then the fetched details |
   | `<layout>-doing-reviewers.png` | The reviewer picker from "Export invoices as CSV" (Needs a reviewer): Suggested by GitHub (carol, ticked), Recent on your PRs here, Teams, the login field, Request 1 reviewer |
   | `<layout>-doing-options.png` | The Options modal from "Address comments…" in the sheet of "Harden the upload endpoint": workspace, profile, prompt |
   | `<layout>-doing-merge-confirm.png` | The Merge confirmation on the first Ready card, the a11y stack's |
   | `<layout>-doing-dismissed.png` | After dismissing the first row: the "Dismissed … · Undo" row |
   | `<layout>-history.png` | History: unread **Changed by others** at the top with Got it and Mark all as read, then Filter, then the weeks [HIS-07]. The History tab has a green dot while a note is unread, and its count is still finished items only |
   | `<layout>-history-filter.png` | The History Filter sheet: Show in each week, Finished always ticked and disabled, Reviewed and Changed by others off [HIS-07] |
   | `<layout>-history-filtered.png` | History with Reviewed and Changed by others on: Filter · 2 in green, and the week's Reviewed list under its finished cards |
   | `<layout>-history-groups.png` | Both of a week's other lists: Reviewed, then Changed by others, the latter holding cleared changes that aren't finished work [HIS-02, HIS-06, HIS-07] |
   | `<layout>-history-clipboard.txt` | The week's copy as `## Finished` and `## Reviewed` Markdown lists, then one card's link, split by `---` [HIS-03] |
   | `<layout>-doing-wrap.png` | Wrap up first in Doing: finished work with idle sessions, newest finish first, Archive session, Archive all clean · n, and unsaved changes in amber [ATT-22]. "Customer statements as PDF" (#152) asks "Close #152? #194 and #195 merged 3h ago · your session's still open" with Close #152 and a Details chevron [ATT-24]. Keep open and the shared Start another session action live in its sheet; its working session remains available as Continue session. Below them, three kept rows whose worktree stayed, one per reason, each with its own button (Open session, Archive worktree, Try again) and a Details chevron; Dismiss lives in the sheet |
   | `<layout>-doing-wrap-dirty.png` | Archive session on the dirty row: the confirm sheet, shaped like Paseo's: 'Archive "Workspace for split-invoice-pdf"?', "Uncommitted changes: 2 files (+12 −3)", "1 unpushed commit", a muted "Closes terminals: dev, shell", with Open session and Archive |
   | `<layout>-doing-wrap-multi.png` | Archive sessions on the row with two: the shared action sheet with Continue session entries and their state, "+1 sub-agent" on the first, GitHub, then Archive both |
   | `<layout>-doing-wrap-kept-open.png` | After Keep open in the sheet for "Customer statements as PDF" (#152): "Kept #152 open" with Undo above Wrap up and the question gone; its working session stays in Paseo and is not yet eligible for archive cleanup [ATT-24] |
   | `<layout>-waiting.png` | Waiting by who it waits on, whoever blocks the most first: bob (six, with "Checkout hangs on slow networks" as "tagged · 12h": a statement that tags him [WAI-01]), alice (four), acme/frontend, then "Not on a person" last (the bottom groups are below the clip). My PRs in Doing that wait on whom I asked are here too, with their Doing actions: "Cache exchange rates daily" under bob ("review · 3 behind main ⌛ 9d" in amber, approved, Update branch), "Faster product search" under bob (Reply), "Show delivery dates on the order page" under alice (CI failing, so its 1d stays grey either way) [PRS-15]. In each group "Upgrade the payment SDK" (agent working) leads. Each heading has an icon-only Markdown copy button at its right edge, like History's week and Reviewed copies. Cards say why and how long ("re-review · 1d"); an age past 3 days turns amber with ⌛ where a nudge is fair: also "Store uploads locally in development" (6d, acme/frontend) and "Rotate the analytics token" (40d, Not on a person) [ATT-11]. Work on several people is under each with "also waiting on …". Waiting's own cards show ›: their sheet has Open on GitHub and Dismiss [ATT-08]. "Upgrade the payment SDK" has Open session too, as its agent is working |
   | `<layout>-doing-hint.png` | Desktop only: pointing at "⌛ bob · 7h" on "Faster product search" in Doing floats "Waiting on bob since your last push or reply, 7h ago" beside it; nothing below moves [ATT-19] |
   | `<layout>-waiting-too-long.png` | Desktop only: pointing at the amber "⌛ 9d" on "Cache exchange rates daily" in Waiting floats "Waited too long: 9d since your last push or reply, more than 3 days" over the line, wrapped to the room left beside the actions [ATT-11] |
   | `<layout>-waiting-copied.png` | After the Markdown copy on alice: the "Copied 3 links for alice" toast. `<layout>-waiting-clipboard.txt` holds what was copied |
   | `<layout>-waiting-sheet.png` | The sheet of "Invoice totals round wrong": alice and bob by name, Open issue on GitHub, the muted start line, then Dismiss apart below [ATT-08] |
   | `<layout>-waiting-dismissed.png` | After dismissing "Retire the v1 orders endpoint" from its sheet: the "Dismissed … · Undo" row, and the card gone from bob. [ATT-08] |
   | `<layout>-waiting-show-dismissed.png` | After switching tabs, which clears the Undo row: "1 dismissed · show them again" at the bottom of Waiting, counting only Waiting's. The shooter presses it, bringing the card back [ATT-08] |
   | `<layout>-next-up.png` | Assigned, then all of Unclaimed. Cards: the kind's tinted tile, "#160 · acme/shop · 40d old · feature" with the number and repo name brighter (my own `me/tool` shows as "#165 · tool"), then pills: the project with its status (TODO \| Todo in blue, Backlog plain because it's gray), priority in the org's color (P0 Urgent red, P1 High orange, P3 Low plain), effort and scope plain; "Dark mode for the planner" is on Ideas with no status, "Devcontainers" on no project. "PR by alice" on #161, "PRs merged" on #152 [ATT-24]. Kinds [NXT-15]: #163 has no type, only a `bug` label, and still shows the bug tile and "bug"; #164 is an epic, #162 debt, and #166's unknown Spike type reads "spike" under the plain issue icon |
   | `<layout>-next-up-sheet.png` | The sheet of "Price list import skips quoted rows", assigned to me with no session: Start… and Open issue on GitHub, then Unclaim and Close issue apart in a block below, icons grey |
   | `<layout>-next-up-close.png` | Close issue on "Merge the two import commands": the confirm bar with a comment field, Completed, Not planned, Cancel |
   | `<layout>-next-up-filter.png` | The Filter sheet: Source (My repos, acme) and Scope checkboxes, Backend ticked |
   | `<layout>-next-up-filtered.png` | Unclaimed filtered to the Backend scope; the button reads "Filter · 1" |
   | `<layout>-next-up-filter-projects.png` | The Filter sheet with Project between Source and Scope: Ideas ticked whole (New, Exploring, Shaped, No status under it), TODO partly ticked (–) with only Todo; statuses no unclaimed issue has are dimmed; No project last |
   | `<layout>-next-up-projects.png` | Unclaimed filtered to TODO's Todo and all of Ideas: #160, #163, #164, #166; the button reads "Filter · 2" |
   | `<layout>-next-up-source.png` | Unclaimed filtered to the My repos source: only "Devcontainers for pull requests" |
   | `<layout>-next-up-code-repo.png` | Start on "Price list import skips quoted rows" (in `acme/issues`, no checkout): the picker asking where its code lives |
   | `<layout>-next-up-code-repo-after.png` | After picking `acme/shop`: the shooter has checked config.json gained the mapping, and the start went on there: "Session started on #151", and the issue has left Next up's Assigned for Doing's In progress, with no ⟳ [FRESH-04] |
   | `<layout>-next-up-code-repo-again.png` | Start another session… from #151's In progress card: the options sheet goes straight to `acme/shop` (New worktree, profiles, prompt), no picker and no missing project |
   | `<layout>-settings-typo.png` | The settings screen from the gear: General, its caption, then Hosts with github.com alone, open without a chevron. After adding `acme/shpo` under Covers: "wasn't found on GitHub" |
   | `<layout>-settings.png` | After adding `acme/web`: the shooter has checked config.json kept `orgs` and `nextUp` |
   | `<layout>-settings-next-up.png` | Next up in github.com's row, after adding `me/tool`: My repos on, `acme`, `me/tool` |
   | `<layout>-settings-org-picker.png` | The org picker open, offering only `globex` (`acme` is already added) |
   | `<layout>-settings-fields.png` | Next up fields: Priority and Scope "Picked by its name" (the preview config names only Effort), Effort as config.json has it, then Projects "On" (fixture mode can always read projects; the missing-scope row with Copy command isn't shown) |
   | `<layout>-settings-fields-picked.png` | After setting Scope to Team: the shooter has checked config.json saved only that, leaving Priority out (still found by its name) and Effort's `order` kept |
   | `<layout>-settings-general.png` | General with Only questions wait switched on: the shooter has checked config.json saved `onlyQuestionsWait`, and its hint says only questions wait. It's switched back off after |
   | `<layout>-settings-off.png` | github.com switched off [SRC-07]: "Off. Nothing from here is shown or fetched", its groups folded away; the shooter has checked config.json saved `hostsOff` and kept `orgs` |
   | `<layout>-setup-off.png` | The checklist then: "Every host is switched off", github.com's line with a grey ○ and Switch on, nothing red. The shooter presses it, and the tabs are back |
   | `<layout>-settings-signed-out.png` | Signed out of GitHub (the `fixture-signed-out` file): why, with Copy command below it and its switch on; `acme` can be removed, each Add is off |
| `<layout>-bitbucket-settings.png`, `-bitbucket-doing.png`, `-bitbucket-review.png`, `-bitbucket-merge-confirm.png`, `-bitbucket-sheet.png`, `-bitbucket-waiting.png`, `-bitbucket-history.png` | Bitbucket beside GitHub (the `fixture-bitbucket` file) [SRC-06]: bitbucket.org's row with a repository and no Next up, signed in as Kim; "Retry settlement webhooks" in CI failing and "Split refunds by currency" in Changes requested with 2 unresolved (a thread and a task); "Cache exchange rates per day" asking for review; Merge's confirmation on the approved "Show payout fees"; that sheet with Open PR on Bitbucket and no Merge; "Log declined cards" in Waiting under Bob and Dana; "Pay out on weekends" in History
   | `<layout>-jira-settings.png`, `-jira-next-up.png`, `-jira-next-up-sheet.png`, `-jira-next-up-filter.png`, `-jira-code-repo.png`, `-jira-history.png` | Jira beside GitHub (the `fixture-jira` file) [SRC-08]: acme.atlassian.net's row with its project OPS, signed in as Kim Lee; its issues among GitHub's, "OPS-87" without a repository, with project, status and priority; a sheet with the description and Open issue on Jira, without Close; the filter's OPS source and Operations project; where PAY's code lives, any project offered; and "Settle in euros" in History |
   | `<layout>-jira-links-bitbucket.png`, `-jira-links-github.png` | Jira and Bitbucket beside GitHub (both files) [ATT-03]: Jira's "Settlement webhooks get lost on timeouts" (PAY-312) leading Bitbucket's #21, whose branch names it, with Fix CI; Jira's "Find what slows the order pages" (OPS-93) leading GitHub's #125, whose description names it, with Request review |
| `<layout>-setup.png` | The setup checklist, from a `config.json` that doesn't parse. The shooter restores it and presses Check again |
   | `<layout>-update-partly.png`, `<layout>-update-failed.png` | "Partly updated" in grey, then "Couldn't update" in red, above the lists with Details; each `-details.png` is what that opens: the problems, then the log command with Copy command |
   | `<layout>-gitlab-limited.png` | GitLab beside GitHub asking for no more requests (the `fixture-gitlab` file with `waiting`) [GH-01]: a quiet amber ⚠ right before ⟳ and no "Waiting to update" line, as that's the only problem. On desktop the shooter points at it: "GitLab asked for no more requests until …, so its cards may be behind. GitHub updates as usual." floats below it |
   | `<layout>-doing-wrap-archived.png` | Right after Archive session on the clean "Retry failed webhooks" (#183) row, never ⟳: the row is gone from Wrap up and Archive all clean counts one less [ATT-22, FRESH-04] |
   | `<layout>-doing-review-started.png` | Right after Review again on "Group order emails by customer" (#199), never ⟳: its card offers Open session in place of Review again [SES-10, FRESH-04] |
   | `<layout>-doing-claim-started.png` | Right after Claim & start on Next up's "Merge the two import commands" (#162), never ⟳: it's in Doing's In progress with Open session, and gone from Next up's Unclaimed [NXT-05, SES-11, FRESH-04]. The shooter unclaims it after |

   Viewports are tall (desktop 1280×3000, phone 390×4200) because the plugin screen scrolls inside its own view; each shot is clipped to where the content ends. Sheets and modals are clipped to a band around the dialog, so their thumbnails stay readable. Faces on cards and in sheets carry an icon tight against the picture saying what they are: ⌛ someone I wait on, ✏️ who opened it, the Changes requested icon for a review bot's comments. Quotes have none [ATT-19]. Their words, and an amber age's, show on hover through `Hint`, floating over the card without moving anything; only the `*-hint`/`*-too-long` shots show them. Look for:
   - text that's unreadable in either theme
   - chips or buttons that overflow on the phone
   - missing icons (an unknown icon renders nothing)
   - wrong sections or counts
   - anything that differs from what the change intended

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
| A local repo with the `acme/shop` remote registered as a project, with a worktree workspace on `branch-102`, so Options has a project and a workspace to offer. `acme/issues` has no project on purpose | `preview/entrypoint.sh` |

- **Mounts:** Paseo from the host install, read-only (`readlink -f $(command -v paseo)`, three levels up). The repo, read-only. `preview/out`, writable.
- **Not available inside:** `~/.paseo`, `gh`, the host loopback. Relay is off. The only outside traffic is GitHub avatar images.
- **Fixture mode:** `PASEO_ATTENTION_SPAN_FIXTURE=1` makes the server use mock hosts (`server/mock/preview.ts`) instead of any CLI. Their taps succeed; each refresh makes their content anew.

## Keeping it useful

- **New screen states:** when you add a section, chip, action or row state, add a case to the made-up GitHub in `server/mock/preview-github.ts` so the preview shows it. Session states come from `shared/fixture-sessions.ts`. The test "covers every section with the preview's made-up GitHub" in `server/classify.test.ts` counts the sections; update its number.
- **New interactions:** to screenshot one (a modal, Options, a confirm bar), add a scenario: its name and shots in `SCENARIOS` in `preview/shots.mjs`, in the order it should run, and what it does under the same name in `run` in `preview/shoot.mjs`. A scenario starts on the plugin's screen with nothing open, goes to its tab with `tab()`, and leaves things as it found them: close what it opened, clear filters it set, restore config.json in a `finally`. Related shots that build on each other share one scenario. Mark one `last` if it changes the daemon for good, and `desktop` if it needs a pointer. Find elements by visible text or accessibility label, and only press things that don't call GitHub. Take every shot through `capture()` (or `shot`, `modalShot`, `bandShot`, `top`), so a selection writes only what it asked for.
- **No fixed sleeps.** Wait for what the shot shows (`locator.waitFor`), then `settled()`: it returns once nothing in the page has changed for 150 ms, no CSS transition is running and every image has loaded. For state outside the page, such as config.json, poll with `until()`. A `waitForTimeout` costs its full length in every layout and still guesses.
- **Tabs on phones are icon-only,** so the shooter finds them by `accessibilityLabel` ("Doing, 11"). Keep that label on the `Tab` component.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `failed …: locator.click: Timeout` on the sidebar entry | The plugin didn't load. The log tail shows `[paseo]` errors: compile errors, imports across `client/`/`server/`. The image rebuilds automatically; plugin source is mounted, not copied. |
| The connect screen ("Welcome to Paseo") instead of the app | `features.webUi.enabled` didn't apply. Check `entrypoint.sh`. Don't fall back to `app.paseo.sh`. |
| "Rejected connection from origin" in the log | Something loaded the app from another origin. Use the daemon-served UI. |
| Daemon never reports `running` | Paseo's version changed and its Electron binary needs a library missing from the image. Add it to the `apt-get install` line. |
| Screens show old code | Nothing is cached between runs except the image; check that you saved the files. |
