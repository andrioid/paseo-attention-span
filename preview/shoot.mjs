// Screenshots of the plugin in the real Paseo web app, connected to the container's own daemon.
// Usage: shoot.mjs [selection] [layout]; writes PNGs to /out. The selection is described in shots.mjs: nothing for every
// shot, a layout part (`phone`), a shot (`doing-sheet`), or a layout's shot (`desktop-dark-doing-sheet`), comma-separated.
// Only the scenarios that take a selected shot run, and only selected shots are written.
import { readFile, rm, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { SCENARIOS, select } from "./shots.mjs";

const [selection = "", only] = process.argv.slice(2);
let wanted;
try {
  wanted = select(selection);
} catch (error) {
  console.log(`failed: ${error.message}`);
  process.exit(1);
}
const devices = {
  // Tall, because the plugin screen scrolls inside its own view, so the page itself never grows.
  desktop: { viewport: { width: 1280, height: 3000 }, isMobile: false },
  phone: { viewport: { width: 390, height: 4200 }, isMobile: true },
};
// No screenshot is taller than a desktop monitor; what's below the fold isn't worth reading.
const MAX_HEIGHT = 1080;
const tabs = ["Doing", "History", "Waiting", "Next up"];
// Each layout starts without the code-repo mapping that an earlier layout saved.
const configPath = `${process.env.HOME}/.config/paseo-attention-span/config.json`;
const originalConfig = await readFile(configPath, "utf8");
// Files beside config.json that script the preview's mock hosts while they exist (server/mock/preview.ts).
const marker = (name) => `${process.env.HOME}/.config/paseo-attention-span/fixture-${name}`;
// Each signs a mock host in beside GitHub, so every tab shows all four systems; "waiting" in GitLab's has it ask for no
// more requests. The entrypoint writes them before the daemon starts, so its first look lists them.
const gitLabPath = marker("gitlab");
const hostPaths = [gitLabPath, marker("bitbucket"), marker("jira")];
// A quiet day: no host has anything, for the empty tabs' scenes.
const quietPath = marker("quiet");
// The sessions started on issues are gone, as if archived, so Doing can clear [SES-11].
const noStartedPath = marker("no-started");
// Wrap up has its every case, not just a row from each host [ATT-22].
const fullWrapUpPath = marker("full-wrap-up");
// gh is signed out [SRC-07].
const signedOutPath = marker("signed-out");
// GitHub's last refresh went without something.
const partlyPath = marker("partly");
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)}s`;

const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
let failed = false;
// Instead of fixed sleeps: wait until the page stops changing (no DOM mutations, which JS-driven animations make, for a
// moment, and no CSS transition running) and every image has loaded. Gives up after a few seconds, so a page that never settles is slow, not stuck.
const QUIET_MS = 150;
const SETTLE_LIMIT_MS = 5000;
const settledIn = (page) =>
  page.evaluate(
    ({ quiet, limit }) =>
      new Promise((resolve) => {
        const start = performance.now();
        let last = start;
        const observer = new MutationObserver(() => (last = performance.now()));
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        const check = () => {
          const now = performance.now();
          const images = [...document.images].every((image) => image.complete);
          // CSS transitions (a sheet sliding up) move things without touching the DOM. Endless ones (spinners) don't count.
          const moving = document.getAnimations().some((animation) => animation.playState === "running" && animation.effect?.getTiming().iterations !== Infinity);
          if ((now - last >= quiet && images && !moving) || now - start >= limit) {
            observer.disconnect();
            resolve(now - start >= limit);
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
    { quiet: QUIET_MS, limit: SETTLE_LIMIT_MS },
  );

for (const prefix of wanted.layouts.filter((name) => !only || name === only)) {
  const [device, colorScheme] = prefix.split("-");
  const layout = { name: device, ...devices[device] };
  const shots = wanted.shots[prefix];
  const want = (name) => !shots || shots.includes(name);
  const scenarios = SCENARIOS.filter((scenario) => (!scenario.desktop || !layout.isMobile) && scenario.shots.some(want));
  const started = Date.now();
  // The top of the page, at most a desktop monitor tall.
  const fold = () => ({ x: 0, y: 0, width: layout.viewport.width, height: Math.min(layout.viewport.height, MAX_HEIGHT) });
  const page = await browser.newPage({ viewport: layout.viewport, isMobile: layout.isMobile, hasTouch: layout.isMobile, colorScheme });
  // The fixture answers at once, so what isn't there within 10 seconds won't come: fail then, not after Playwright's 30.
  page.setDefaultTimeout(10000);
  let unsettled = 0;
  const settled = async () => {
    if (await settledIn(page)) unsettled++;
  };
  // Every screenshot goes through here, so a selection writes only what it asked for. `clip` is computed only then.
  const capture = async (name, clip) => {
    if (want(name)) await page.screenshot({ path: `/out/${prefix}-${name}.png`, clip: typeof clip === "function" ? await clip() : clip });
  };
  // The plugin's own scrolling view: the nearest scrolling ancestor of its tabs.
  const scroller = () => {
    let node = document.querySelector('[role="tab"]');
    while (node && !/(auto|scroll)/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
    return node;
  };
  // Clip to where the plugin's scrolled content ends, so tall viewports don't leave empty space.
  const shot = (name) =>
    capture(name, async () => {
      const bottom = await page.evaluate(`(${scroller.toString()})()?.firstElementChild?.getBoundingClientRect().bottom ?? 0`);
      const { width, height } = page.viewportSize();
      return { x: 0, y: 0, width, height: Math.min(height, MAX_HEIGHT, bottom > 0 ? Math.ceil(bottom) + 16 : MAX_HEIGHT) };
    });
  // A sheet, modal or menu sits over the whole page: clip to a band around it, so the thumbnail stays readable.
  // On phones it's a bottom sheet: a draggable container, taller than what it shows, so end at its last text.
  const modalShot = (name) =>
    capture(name, async () => {
      const box = layout.isMobile
        ? await page.evaluate(() => {
            const texts = (node) => [...node.querySelectorAll("*")].filter((n) => !n.children.length && n.textContent.trim());
            const sheet = [...document.querySelectorAll('[role="slider"]')].filter((n) => texts(n).length).pop();
            if (!sheet) return null;
            const y = sheet.getBoundingClientRect().y;
            return { y, height: Math.max(...texts(sheet).map((n) => n.getBoundingClientRect().bottom)) - y };
          })
        : await page
            .getByRole("dialog")
            .or(page.getByRole("menu"))
            .last()
            .boundingBox()
            .catch(() => null);
      const { width, height } = page.viewportSize();
      const y = box ? Math.max(0, Math.floor(box.y) - 80) : 0;
      return { x: 0, y, width, height: Math.min(height - y, MAX_HEIGHT, box ? Math.ceil(box.height) + 160 : MAX_HEIGHT) };
    });
  // Screens without tabs: the top of the page is enough.
  const top = (name) => capture(name, { ...fold(), height: layout.isMobile ? 1080 : 900 });
  // On phones the sidebar sits behind a menu button. Wait for the entry first, so a slow load doesn't look like a phone.
  const openAttention = async (until = page.getByRole("button", { name: "Refresh now" })) => {
    const entry = page.getByText("Attention", { exact: true }).first();
    await entry.waitFor({ state: "attached", timeout: 15000 });
    if (!(await entry.isVisible()))
      await page
        .getByRole("button", { name: /menu|sidebar/i })
        .first()
        .click()
        .catch(() => {});
    await entry.click();
    await until.waitFor({ timeout: 15000 });
  };
  // The app from the start, with the full fixture and config: before the first scenario, after one that leaves the
  // plugin's screen, and after a failure.
  let noticed = false;
  const start = async () => {
    await writeFile(configPath, originalConfig);
    for (const path of [quietPath, noStartedPath, fullWrapUpPath, signedOutPath, partlyPath]) await rm(path, { force: true });
    for (const path of hostPaths) await writeFile(path, "");
    // The container's daemon serves the web app and is the only host it knows.
    await page.goto("http://127.0.0.1:6767/", { waitUntil: "domcontentloaded" });
    // Paseo 0.20 asks once per app before it runs a plugin's client code.
    const allow = page.getByRole("button", { name: "Allow", exact: true });
    if (
      await allow.waitFor({ timeout: 5000 }).then(
        () => true,
        () => false,
      )
    )
      await allow.click();
    await openAttention();
    await page.getByRole("button", { name: "Refresh now" }).click(); // reloads config.json
    await settled();
    // Each host beside GitHub is announced once, one after another; the first is shot before its Got it.
    const notice = page.getByText(/^Attention Span now shows your work on /);
    while (await notice.isVisible()) {
      if (!noticed) {
        await capture("host-notice", { ...fold(), height: 420 });
        noticed = true;
      }
      const text = await notice.textContent();
      await page.getByRole("button", { name: "Got it", exact: true }).first().click();
      await page.getByText(text, { exact: true }).waitFor({ state: "detached", timeout: 10000 });
      await settled();
    }
    // An earlier layout's or failed scenario's dismissals live on in the daemon; bring back each tab's.
    for (const name of ["Waiting", "Doing"]) {
      await page
        .getByRole("tab", { name: new RegExp(name) })
        .first()
        .click();
      await settled();
      const restore = page.getByText(/dismissed · show them again/);
      if (await restore.isVisible()) {
        await restore.click();
        await restore.waitFor({ state: "detached", timeout: 10000 });
        await settled();
      }
    }
  };
  // A tab, scrolled to its top, so a scenario looks the same whether or not others ran before it.
  const tab = async (name) => {
    await page
      .getByRole("tab", { name: new RegExp(name) })
      .first()
      .click();
    await page.evaluate(`(${scroller.toString()})()?.scrollTo(0, 0)`);
    await settled();
  };
  // From one section's header to the next's.
  // Ends above `to`, or `below` px past its top to take it in.
  const band = async (from, to, below = 0) => {
    const header = (title) => page.locator(`text=/^${title}/ >> visible=true`).first();
    await header(from).scrollIntoViewIfNeeded();
    await settled();
    const y = Math.max(0, Math.floor((await header(from).boundingBox()).y) - 24);
    const end = Math.ceil((await header(to).boundingBox()).y) - 16 + below;
    // Just the list's column, with even margins: the sidebar on desktops is 320 px wide.
    const sidebar = layout.isMobile ? 0 : 320;
    const x = Math.max(sidebar, Math.floor((await header(from).boundingBox()).x) - 48);
    return { x, y, width: layout.viewport.width - x - (x - sidebar), height: Math.min(end - y, MAX_HEIGHT) };
  };
  const bandShot = (name, from, to, below) => capture(name, () => band(from, to, below));
  // A phone's bottom sheet has no Escape; its × closes it. Matched exactly, as a sheet's "Close #152" or a card's "Close #152
  // as completed" would otherwise match, and previews' GitHub writes now succeed [FRESH-04].
  const closeModal = async () => {
    const close = page.getByRole("button", { name: /^close$/i }).last();
    if (await close.isVisible().catch(() => false)) await close.click();
    else await page.keyboard.press("Escape");
    await settled();
  };
  const sheetOpen = () => page.getByText(/^Open (issue|PR|MR)( on (GitHub|GitLab|Jira|Bitbucket))?$/).last();
  const openSheet = async (title) => {
    await page
      .getByRole("button", { name: `${title}, more` })
      .first()
      .click();
    await sheetOpen().waitFor({ timeout: 10000 });
    await settled();
  };
  const closeSheet = async () => {
    await page.keyboard.press("Escape");
    await settled();
    if (await sheetOpen().isVisible())
      await page
        .getByRole("button", { name: /^(?!Close issue).*close/i })
        .last()
        .click(); // the sheet's ×, not its Close issue entry
    await settled();
  };
  const sheet = (tabName, title, name) => async () => {
    await tab(tabName);
    await openSheet(title);
    await modalShot(name);
    await closeSheet();
  };
  // What a face means, in words on hover, floating over the card so nothing moves [ATT-19].
  // A band around what's pointed at; touch has no hover.
  const around = async (target) => {
    const box = await target.boundingBox();
    const sidebar = layout.isMobile ? 0 : 320;
    return { x: sidebar, y: Math.max(0, Math.floor(box.y) - 90), width: layout.viewport.width - sidebar, height: 150 };
  };
  // Source and scope filters sit behind one button [NXT-03, NXT-09]. Ticks apply right away.
  const filter = async (ticks) => {
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByText("Source", { exact: true }).waitFor({ timeout: 10000 });
    for (const name of ticks) await page.getByRole("checkbox", { name }).click();
    await settled();
  };
  const done = async () => {
    await page.getByRole("button", { name: "Done" }).click();
    await settled();
  };

  // Each scenario starts on the plugin's screen with nothing open, and leaves it so.
  const run = {
    // Shot by start(), the first time it's there.
    "host-notice": async () => {
      if (!noticed) throw new Error("no host was announced at the start");
    },
    tabs: async () => {
      for (const name of tabs) {
        await tab(name);
        await shot(name.toLowerCase().replace(" ", "-"));
      }
    },
    // My drafts and the issues I started, one of them on someone else's issue Next up doesn't know [PRS-05, SES-11].
    "in-progress": async () => {
      await tab("Doing");
      // Down to the line below Doing, with Copy doing on it [ATT-25].
      await bandShot("doing-in-progress", "In progress", "Enjoying Attention Span", 56);
    },
    // Every case Wrap up has: taken over, a review's, several sessions, and worktrees that stayed [ATT-22].
    "wrap-all": async () => {
      try {
        await writeFile(fullWrapUpPath, "");
        await tab("Doing");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.getByRole("button", { name: "Details for #186", exact: true }).waitFor({ timeout: 15000 });
        await settled();
        await bandShot("doing-wrap-all", "Wrap up", "Waiting for your reply");
      } finally {
        await rm(fullWrapUpPath, { force: true });
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.getByRole("button", { name: "Details for #186", exact: true }).waitFor({ state: "detached", timeout: 15000 });
        await settled();
      }
    },
    // Wrap up's sheets: a row with a dirty session, and the issue it asks to close [ATT-22, ATT-24].
    "wrap-details": async () => {
      await tab("Doing");
      for (const [number, name] of [
        [19, "doing-wrap-sheet"],
        [152, "doing-wrap-ask-sheet"],
      ]) {
        await page.getByRole("button", { name: `Details for #${number}`, exact: true }).click();
        await sheetOpen().waitFor({ timeout: 10000 });
        await settled();
        await modalShot(name);
        await closeModal();
      }
    },
    // A dirty session asks first, shaped like Paseo's own confirmation.
    "wrap-confirm": async () => {
      await tab("Doing");
      await page.getByRole("button", { name: "Archive the session on #19" }).click();
      await page.getByText("Closes terminals: dev, shell").waitFor({ timeout: 10000 });
      await settled();
      await modalShot("doing-wrap-dirty");
      await closeModal();
    },
    // A face's words on hover, floating over the card so nothing moves [ATT-19].
    hint: async () => {
      await tab("Doing");
      const face = page.getByLabel(/^Waiting on dinesh since/).first();
      await face.scrollIntoViewIfNeeded();
      await face.hover();
      // Hints show after a rest longer than settled() waits, so wait for the words.
      await page
        .getByText(/^Waiting on dinesh since/)
        .first()
        .waitFor({ timeout: 5000 });
      await settled();
      await capture("doing-hint", () => around(face));
      await page.mouse.move(0, 0);
      await settled();
    },
    // Who a question waits on, each by name in its sheet [WAI-02].
    "waiting-sheet": sheet("Waiting", "Compression ratios round wrong", "waiting-sheet"),
    "doing-sheet": sheet("Doing", "Show the Weissman score on the upload page", "doing-sheet"),
    // An issue led card: its stack of PRs, each opening on GitHub [ATT-03, ATT-12].
    "doing-issue-sheet": sheet("Doing", "The compression index is a week out of date", "doing-issue-sheet"),
    "doing-review-sheet": sheet("Doing", "Add a status page", "doing-review-sheet"),
    // Who should review a PR nobody was asked on: suggestions, recent reviewers, teams, a typed name [PRS-12].
    reviewers: async () => {
      await tab("Doing");
      await page.getByRole("button", { name: "Request review", exact: true }).first().click();
      await page.getByText("Suggested by GitHub").waitFor({ timeout: 10000 });
      await page.getByRole("checkbox", { name: "jared" }).click();
      await settled();
      await modalShot("doing-reviewers");
      await page.getByRole("button", { name: "Cancel" }).last().click();
      await settled();
    },
    // Without a session, a session action's line in the sheet asks first [SES-02].
    options: async () => {
      await tab("Doing");
      await openSheet("Harden the upload endpoint");
      await page.getByRole("button", { name: "Address comments…" }).last().click();
      await page.getByText("Agent profile").last().waitFor({ timeout: 15000 });
      await settled();
      await modalShot("doing-options");
      await page.getByRole("button", { name: "Cancel" }).last().click();
      await settled();
    },
    // The first Ready card's: the a11y stack's.
    "merge-confirm": async () => {
      await tab("Doing");
      await page.getByRole("button", { name: "Merge", exact: true }).first().click();
      const cancel = page.getByRole("button", { name: "Cancel" });
      await cancel.scrollIntoViewIfNeeded();
      await settled();
      // A band around the card and its confirmation, wherever Ready falls among every system's cards.
      await capture("doing-merge-confirm", async () => {
        const box = await cancel.boundingBox();
        const sidebar = layout.isMobile ? 0 : 320;
        const y = Math.max(0, Math.floor(box.y) - 260);
        return { x: sidebar, y, width: layout.viewport.width - sidebar, height: 360 };
      });
      await page.getByRole("button", { name: "Cancel" }).click();
      await settled();
    },
    // Close from an issue's card: my reason, and the tick box closing the issue too, naming what stays open [PRS-16].
    "close-confirm": async () => {
      await tab("Doing");
      await openSheet("The compression index is a week out of date");
      await page
        .getByRole("button", { name: /^Close [#!]\d+/ })
        .last()
        .click();
      const cancel = page.getByRole("button", { name: "Cancel" });
      await cancel.scrollIntoViewIfNeeded();
      await page.getByRole("checkbox", { name: /^Also close/ }).click();
      await page.getByPlaceholder("Closing comment (optional)").fill("We're replacing the index instead");
      await settled();
      await capture("doing-close-confirm", async () => {
        const box = await cancel.boundingBox();
        const sidebar = layout.isMobile ? 0 : 320;
        const y = Math.max(0, Math.floor(box.y) - 300);
        return { x: sidebar, y, width: layout.viewport.width - sidebar, height: 400 };
      });
      await cancel.click();
      await settled();
    },
    // Feedback from the bottom of the tab: the three lines [FB-01].
    feedback: async () => {
      await tab("Doing");
      await page.getByRole("button", { name: "Enjoying Attention Span?" }).click();
      await page.getByText("I'll star it on GitHub").waitFor({ timeout: 10000 });
      await settled();
      await modalShot("doing-feedback");
      await closeModal();
    },
    // History's filter: Finished always, Reviewed and cleared Changed by others when asked [HIS-07].
    "history-filter": async () => {
      await tab("History");
      await page
        .getByRole("button", { name: /^Filter/ })
        .first()
        .click();
      await page.getByText("Show in each week").waitFor({ timeout: 10000 });
      await settled();
      await modalShot("history-filter");
      await done();
    },
    "next-up-sheet": sheet("Next up", "Folder import skips hidden files", "next-up-sheet"),
    // Options on a Jira issue whose code lives in two repositories: the Repository row, with Other… [SES-02, SES-07].
    "options-repo": async () => {
      await tab("Next up");
      await openSheet("Nodes drop off after an update");
      await page.getByRole("button", { name: "Investigate…" }).last().click();
      await page.getByText("Repository", { exact: true }).last().waitFor({ timeout: 15000 });
      await page.getByText("New worktree", { exact: true }).last().waitFor({ timeout: 15000 });
      await settled();
      await modalShot("next-up-options-repo");
      await page.getByRole("button", { name: "Cancel" }).last().click();
      await settled();
    },
    // Close asks first, on the card: reason and an optional comment [NXT-11]. Cancelled.
    "next-up-close": async () => {
      await tab("Next up");
      await openSheet("Merge the two import commands");
      await page.getByRole("button", { name: "Close issue" }).click();
      await page.locator('[role="button"][aria-label="Not planned"] >> visible=true').first().waitFor({ timeout: 10000 });
      await settled();
      await shot("next-up-close");
      await page.locator('[role="button"][aria-label="Cancel"] >> visible=true').first().click();
      await settled();
    },
    // New issue: a line or two, then where it goes, opened [ISS-01]. Never started, since that would open a session.
    "next-up-new-issue": async () => {
      await tab("Next up");
      await page.getByRole("button", { name: "New issue" }).click();
      await page.getByText("What should the issue be about?").waitFor({ timeout: 10000 });
      await page.getByPlaceholder(/Export fails/).fill("Export fails when a month has no entries");
      await page.getByRole("button", { name: "piedpiper/middle-out", exact: true }).click();
      await page.getByRole("button", { name: /^piedpiper\/middle-out · Paseo default/ }).click();
      await page.getByText("Agent profile").waitFor({ timeout: 10000 });
      await settled();
      await modalShot("next-up-new-issue");
      await closeModal();
    },
    // Unclaimed grouped by repository [NXT-14], then back to one list, as it's saved.
    "next-up-by-repo": async () => {
      await tab("Next up");
      const toggle = page.getByRole("button", { name: "Group by repo" });
      await toggle.click();
      await page
        .getByRole("heading", { name: /^piedpiper\/middle-out/ })
        .first()
        .waitFor({ timeout: 10000 });
      const unclaimed = page.locator("text=/^Unclaimed/ >> visible=true").first();
      await unclaimed.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await settled();
      await capture("next-up-by-repo", async () => {
        const y = Math.max(0, Math.floor((await unclaimed.boundingBox()).y) - 16);
        const { width, height } = page.viewportSize();
        return { x: 0, y, width, height: Math.min(height - y, MAX_HEIGHT) };
      });
      await toggle.click();
      await page
        .getByRole("heading", { name: /^piedpiper\/middle-out/ })
        .first()
        .waitFor({ state: "hidden", timeout: 10000 });
      await settled();
    },
    // Source, project and scope filters behind one button [NXT-03, NXT-09, NXT-12]. Picks are saved, so it's cleared after.
    "next-up-filter": async () => {
      await tab("Next up");
      await filter(["🔙 Backend"]);
      await modalShot("next-up-filter");
      await page.getByRole("button", { name: "Clear" }).click();
      await done();
    },
    sidebar: async () => {
      await page.evaluate(() => localStorage.setItem("sidebar.view", "attention-span/sessions"));
      await page.reload();
      await page.getByRole("button", { name: "Filter workspaces", exact: true }).waitFor();
      await settled();
      await page.getByText("Video codec", { exact: true }).first().click();
      await page.getByRole("tab", { name: "Recent", exact: true }).click();
      await page.getByText("Open now", { exact: true }).waitFor();
      await page.getByRole("tab", { name: "Projects", exact: true }).click();
      await settled();
      await capture("sidebar", { ...fold(), width: 320, height: 1050 });
      await page.getByRole("button", { name: /^Waiting on 2 reviewers ·/ }).click();
      await settled();
      await modalShot("sidebar-reviewers");
      await page
        .getByRole("dialog")
        .getByRole("button", { name: /dinesh/i })
        .click();
      await page.getByText(/^Copy list/).waitFor();
      await settled();
      await modalShot("sidebar-links");
    },
    // Settings from the gear: Sources by host [SET-02], a Jira project's page with its code repos [SES-07, SES-13], a host's
    // defaults and ranking [NXT-04, NXT-16], a repo added [SRC-02], General [WAI-01] and Accounts [SRC-07].
    settings: async () => {
      try {
        await tab("Doing");
        await page.getByRole("button", { name: "Attention Span settings" }).click();
        const sources = page.getByRole("button", { name: "NET · PiperNet", exact: true });
        await sources.waitFor({ timeout: 15000 });
        await settled();
        await top("settings");
        await sources.click();
        await page.getByText("Session code · Saved", { exact: true }).waitFor({ timeout: 10000 });
        await settled();
        await top("settings-source");
        await page.getByRole("button", { name: "Back to Sources" }).click();
        await page.getByRole("button", { name: "Defaults & ranking" }).first().click();
        await page
          .getByText(/Picked by its name/)
          .first()
          .waitFor({ timeout: 10000 });
        await settled();
        await top("settings-defaults");
        await page.getByRole("button", { name: "Back to Sources" }).click();
        await page.getByRole("button", { name: "Add an organization or a repository" }).first().click();
        const addRepo = page.getByLabel("Find an organization or a repository").first();
        await addRepo.waitFor({ timeout: 10000 });
        await page.getByText("You're a member").first().waitFor({ timeout: 10000 });
        await settled();
        await top("settings-add");
        await addRepo.fill("piedpiper/web");
        await page.getByText("Checked on github.com first").waitFor({ timeout: 10000 });
        await addRepo.press("Enter");
        await page.getByText("Show in Attention Span", { exact: true }).waitFor({ timeout: 10000 });
        await settled();
        await top("settings-added");
        await page.getByRole("button", { name: "General", exact: true }).last().click();
        const onlyQuestions = page.getByRole("switch", { name: "Only questions count as waiting" });
        await onlyQuestions.click();
        await page.getByText(/A tag alone waits on nobody/).waitFor({ timeout: 10000 });
        await settled();
        await top("settings-general");
        await page.getByRole("button", { name: "Accounts", exact: true }).last().click();
        await page.getByText(/Switching off an account/).waitFor({ timeout: 10000 });
        await settled();
        await top("settings-accounts");
      } finally {
        // Out of Paseo's settings: phones have only a back arrow, so start over from the app.
        await start();
      }
    },
    // Signed out of GitHub [SRC-07]: why, and the command to sign in.
    "signed-out": async () => {
      try {
        await writeFile(signedOutPath, "");
        await tab("Doing");
        await page.getByRole("button", { name: "Attention Span settings" }).click();
        await page.getByText("Needs you", { exact: true }).first().waitFor({ timeout: 15000 });
        await settled();
        await top("settings-signed-out");
      } finally {
        await start();
      }
    },
    // The setup checklist, from a config.json that doesn't parse; fixed, Check again brings the tabs back [SET-01].
    setup: async () => {
      try {
        await writeFile(configPath, "{ broken");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.locator(`text="Set up Attention Span" >> visible=true`).waitFor({ timeout: 15000 });
        await settled();
        await top("setup");
      } finally {
        await writeFile(configPath, originalConfig);
      }
      await page.getByRole("button", { name: "Check again" }).click();
      await page.getByRole("tab", { name: /Doing/ }).first().waitFor({ timeout: 15000 });
      await settled();
    },
    // The line above the lists, and what's behind Details.
    "update-line": async () => {
      try {
        await writeFile(partlyPath, "");
        await tab("Doing");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.locator(`text="Partly updated" >> visible=true`).first().waitFor({ timeout: 10000 });
        await settled();
        await capture("update-partly", { ...fold(), height: 400 });
        await page.getByRole("button", { name: "Details", exact: true }).click();
        await page.getByText("Copy command", { exact: true }).waitFor({ timeout: 10000 });
        await settled();
        await modalShot("update-partly-details");
        await closeModal();
      } finally {
        await start();
      }
    },
    // Waiting alone is the header's ⚠ beside ⟳, no line; its words show on hover [GH-01].
    "host-waiting": async () => {
      try {
        await tab("Doing");
        await writeFile(gitLabPath, "waiting");
        await page.getByRole("button", { name: "Refresh now" }).click();
        const limit = page.getByRole("img", { name: /^GitLab asked for no more requests/ });
        await limit.waitFor({ timeout: 10000 });
        if (!layout.isMobile) {
          await limit.hover();
          await page
            .getByText(/^GitLab asked for no more requests/)
            .first()
            .waitFor({ timeout: 5000 });
        }
        await settled();
        await capture("host-waiting", { ...fold(), height: 400 });
        await page.mouse.move(0, 0);
      } finally {
        await start();
      }
    },
    // Doing cleared shows its horizon, as on a real screen's height [ATT-18]; Next up with nowhere to look [NXT-13].
    clear: async () => {
      const tall = page.viewportSize();
      try {
        // A quiet day, with the sessions started on issues archived [SES-11]: both feeds refreshed to it.
        await writeFile(quietPath, "");
        await writeFile(noStartedPath, "");
        await tab("History");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await settled();
        await tab("Doing");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.getByText("Plan single sign-on for partners").waitFor({ state: "detached", timeout: 15000 });
        await settled();
        await page.setViewportSize({ width: tall.width, height: layout.isMobile ? 844 : 900 });
        await tab("Waiting"); // clears the Undo rows
        await tab("Doing");
        await page.getByText("Nothing's on you.").waitFor({ timeout: 10000 });
        await settled();
        await capture("doing-clear", { x: 0, y: 0, ...page.viewportSize() });
        // Nowhere to look: no sources in config.json at all.
        await writeFile(configPath, "{}");
        await tab("Next up");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.getByText("Nowhere to look yet.").waitFor({ timeout: 15000 });
        await settled();
        await capture("next-up-setup", { x: 0, y: 0, ...page.viewportSize() });
      } finally {
        await page.setViewportSize(tall);
        await rm(quietPath, { force: true });
        await rm(noStartedPath, { force: true });
        await writeFile(configPath, originalConfig);
        // Both feeds back to the full content: History's too, as Wrap up is made from its finished work.
        await tab("History");
        await page.getByRole("button", { name: "Refresh now" }).click();
        await page.getByText("File list takes 8 seconds").first().waitFor({ timeout: 15000 });
        await start();
      }
    },
    // An issue kept apart from its code: Investigate asks where the code lives [SES-07]. Cancelled.
    "code-repo": async () => {
      await tab("Next up");
      await page.getByRole("button", { name: "Investigate Folder import skips hidden files" }).click();
      await page
        .getByText(/^Where.s the code for/)
        .first()
        .waitFor({ timeout: 15000 });
      await page.getByText(/^No Paseo project has piedpiper\/issues/).waitFor({ timeout: 15000 });
      await settled();
      await modalShot("next-up-code-repo");
      await page.getByRole("button", { name: "Cancel" }).last().click();
      await settled();
    },
  };

  let ok = true;
  try {
    const since = Date.now();
    await start();
    console.log(`  ${prefix} start ${seconds(since)}`);
  } catch (error) {
    ok = false;
    console.log(`failed ${prefix} start: ${error.message.split("\n")[0]}`);
    await page.screenshot({ path: `/out/${prefix}-start-failure.png` }).catch(() => {});
  }
  for (const scenario of ok ? scenarios : []) {
    const since = Date.now();
    try {
      await run[scenario.name]();
      console.log(`  ${prefix} ${scenario.name} ${seconds(since)}`);
    } catch (error) {
      ok = false;
      console.log(`failed ${prefix} ${scenario.name}: ${error.message.split("\n")[0]}`);
      await page.screenshot({ path: `/out/${prefix}-${scenario.name}-failure.png`, clip: fold() }).catch(() => {});
      // The rest still run, from the start, so one failure doesn't hide another.
      try {
        await start();
      } catch {
        console.log(`failed ${prefix}: couldn't start over after ${scenario.name}`);
        break;
      }
    }
  }
  if (ok) console.log(`ok ${prefix} in ${seconds(started)}${unsettled ? `, ${unsettled} waits gave up settling` : ""}`);
  else failed = true;
  await page.close();
}
await browser.close();
process.exit(failed ? 1 : 0);
