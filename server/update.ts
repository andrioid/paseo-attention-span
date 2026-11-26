import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { type UpdateNotice, updateNotice } from "../shared/update";
import { ourInstall } from "./feedback";

const run = promisify(execFile);

// Paseo's registry checks npm twice a day, so a release reaches its listing within about 12 hours [UPD-01].
const EVERY_MS = 12 * 60 * 60 * 1000;
// A check that failed (offline, an older Paseo) is tried again sooner.
const RETRY_MS = 60 * 60 * 1000;

// How updates reach Paseo: asking what `paseo plugin update` would install, and installing it. `install` reports a failure
// through `failed`; a success restarts this process.
export interface UpdatePaseo {
  check(): Promise<UpdateNotice | null>;
  install(notice: UpdateNotice, failed: (error: string) => void): void;
}

// Previews have nothing to update; PASEO_ATTENTION_SPAN_FIXTURE_UPDATE=1 makes one up to show the notice, and Update shows
// how a failure looks.
const FIXTURE_UPDATE: UpdateNotice = {
  id: "attention-span",
  current: "0.4.3",
  latest: "0.5.0",
  source: "registry",
  args: ["--yes"],
  command: "paseo plugin update attention-span",
  notes: "https://github.com/andrioid/paseo-attention-span/releases",
};

// Asks Paseo itself, so the answer is what `paseo plugin update` would install: a registry install's
// reviewed pin, npm's latest, or a Git remote's HEAD. Directory installs are never updated, so they say nothing.
export class UpdateCheck {
  constructor(
    private readonly paseo: UpdatePaseo,
    private readonly now: () => number = Date.now,
  ) {}

  private last: { at: number; ttl: number; notice: UpdateNotice | null } | null = null;
  private inFlight: Promise<UpdateNotice | null> | null = null;
  // Why the last Update failed. A successful one restarts this process, so nothing needs remembering then.
  private failed: { latest: string; error: string } | null = null;

  async get(): Promise<UpdateNotice | null> {
    const notice = await this.cached();
    return notice && this.failed?.latest === notice.latest ? { ...notice, error: this.failed.error } : notice;
  }

  private cached(): Promise<UpdateNotice | null> {
    if (this.last && this.now() - this.last.at < this.last.ttl) return Promise.resolve(this.last.notice);
    this.inFlight ??= this.paseo.check()
      .then(
        (notice) => (this.last = { at: this.now(), ttl: EVERY_MS, notice }),
        (error) => {
          console.error("Checking for an Attention Span update failed:", (error as Error).message);
          return (this.last = { at: this.now(), ttl: RETRY_MS, notice: null });
        },
      )
      .then((last) => last.notice)
      .finally(() => (this.inFlight = null));
    return this.inFlight;
  }

  // Update, from an explicit tap on the version it names [SAFE-01]. `paseo plugin update` installs it and
  // restarts the plugin, which ends this process, so it runs detached and outlives it. Until then, a failure
  // is kept for the notice to show.
  async apply(latest: string): Promise<void> {
    const notice = await this.cached();
    if (!notice || notice.latest !== latest) throw new Error(`${latest} isn't the update on offer any more. Check again.`);
    this.failed = null;
    this.paseo.install(notice, (error) => (this.failed = { latest, error }));
  }
}

export const fixtureUpdates: UpdatePaseo = {
  check: async () => (process.env.PASEO_ATTENTION_SPAN_FIXTURE_UPDATE === "1" ? FIXTURE_UPDATE : null),
  install: (_, failed) => failed("Previews don't update."),
};

export const paseoUpdates: UpdatePaseo = {
  check,
  install(notice, failed) {
    const [cli, ...pre] = paseoCli();
    const child = spawn(cli, [...pre, "plugin", "update", notice.id, ...notice.args, "--json", ...home()], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => failed(error.message));
    child.on("close", (code) => {
      const error = failure(notice.id, output, code);
      if (error) {
        console.error("Updating Attention Span failed:", error);
        failed(error);
      }
    });
    child.unref();
  },
};

async function check(): Promise<UpdateNotice | null> {
  const ours = ourInstall();
  if (!ours) return null;
  // The daemon's own CLI and its home, so this asks the daemon the plugin runs in.
  const [cli, ...pre] = paseoCli();
  try {
    const { stdout } = await run(cli, [...pre, "plugin", "update", ours.id, "--check", "--json", ...home()], { timeout: 60_000 });
    return updateNotice(ours.id, JSON.parse(stdout));
  } catch (error) {
    // An "error" outcome exits 1 but still prints its JSON; anything else says why on stderr.
    const { stdout = "", stderr = "" } = error as { stdout?: string; stderr?: string };
    throw new Error(failure(ours.id, stdout, 1, stderr) ?? (error as Error).message);
  }
}

// How to run Paseo's CLI: PASEO_CLI when it's set, else the CLI the running daemon ships with, run by the daemon's own
// node, else whatever `paseo` is on PATH. Paseo 0.17 doesn't set PASEO_CLI for plugins, and the `paseo` on PATH can be a
// version manager's shim that fails outside a project (mise's "No version is set for shim") or another Paseo's CLI.
export function paseoCli(
  env: NodeJS.ProcessEnv = process.env,
  script: string | undefined = process.argv[1],
  node: string = process.execPath,
  read: (path: string) => string | null = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
): string[] {
  const configured = env.PASEO_CLI?.trim();
  if (configured) return [configured];
  // The plugin process is a script inside the daemon's install: …/@getpaseo/cli/node_modules/@getpaseo/server/dist/….
  for (let dir = script ? dirname(script) : ""; dir && dir !== dirname(dir); dir = dirname(dir)) {
    const name = (() => {
      try {
        return (JSON.parse(read(join(dir, "package.json")) ?? "null") as { name?: string } | null)?.name;
      } catch {
        return undefined;
      }
    })();
    if (name === "@getpaseo/cli" && read(join(dir, "bin", "paseo")) !== null) return [node, join(dir, "bin", "paseo")];
  }
  return ["paseo"];
}

const home = () => (process.env.PASEO_HOME ? ["--home", process.env.PASEO_HOME] : []);

// The CLI's reason for this plugin, from its JSON, or its output, or the first line of `stderr` when it printed nothing
// else; null when it worked.
export function failure(id: string, output: string, code: number | null, stderr = ""): string | null {
  try {
    const entry = (JSON.parse(output) as { id?: string; outcome?: string; error?: string }[]).find((candidate) => candidate.id === id);
    if (entry?.outcome === "error") return entry.error ?? "paseo plugin update failed";
    if (entry && code === 0) return null;
  } catch {
    // Not JSON: an older CLI, or it failed before it got that far.
  }
  if (code === 0) return null;
  return output.trim().split("\n").pop() || stderr.trim().split("\n")[0] || `paseo plugin update exited with ${code}`;
}
