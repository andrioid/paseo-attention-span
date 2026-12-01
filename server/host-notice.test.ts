import { describe, expect, it } from "vitest";
import { hostsNotice } from "../shared/hosts";
import type { Source } from "./source";
import { fixtureSource, harness, MINUTE, now, SETTLES } from "./test-harness";

// GitHub, with other hosts signed in to as a test says.
async function screen(first: string[], { state = {}, config = {} as Record<string, unknown> } = {}) {
  let hosts = first;
  const sources = new Map<string, Source>();
  const source = (host: string) => sources.get(host) ?? sources.set(host, fixtureSource(host, SETTLES)).get(host)!;
  const h = harness(Object.assign(config, { refreshMinutes: 60 }), undefined, { adapters: [async () => hosts.map(source)], state });
  await h.start();
  const notice = async () => hostsNotice((await now(h.service)).newHosts ?? []);
  return {
    ...h,
    notice,
    // Signed in to these from the next look on.
    async signIn(...next: string[]) {
      hosts = next;
      await h.advance(61 * MINUTE);
      return notice();
    },
    async restart() {
      return screen(hosts, { state: JSON.parse(JSON.stringify(h.saved.at(-1))), config });
    },
    gotIt: async () => void (await h.service.gotItHosts(((await now(h.service)).newHosts ?? []).map(({ host }) => host))),
  };
}

describe("the notice of another host", () => {
  it("SRC-07: GitHub alone has none; each newly listed host is named, several in one line", async () => {
    const h = await screen([]);
    expect(await h.notice()).toBeNull();
    expect(await h.signIn("gitlab.com")).toBe("Attention Span now shows your work on gitlab.com too, with the sign-in forge has.");
    expect(await h.signIn("gitlab.com", "git.example.com")).toContain("on gitlab.com and git.example.com too");
  });

  it("SRC-07: Got it is for good, also after a restart and signing out and in again; only a host that's new since is said", async () => {
    const h = await screen(["gitlab.com"]);
    await h.gotIt();
    expect(await h.notice()).toBeNull();
    const again = await h.restart();
    expect(await again.notice()).toBeNull();
    await again.signIn();
    expect(await again.signIn("gitlab.com")).toBeNull();
    expect(await again.signIn("gitlab.com", "git.example.com")).toMatch(/on git\.example\.com too/);
    // Not yet read, it's still there after a restart.
    expect(await (await again.restart()).notice()).toMatch(/on git\.example\.com too/);
  });

  it("SRC-07: a host that's switched off is never said, nor once it's on again", async () => {
    const config: Record<string, unknown> = { hostsOff: ["gitlab.com"] };
    const h = await screen(["gitlab.com"], { config });
    expect(await h.notice()).toBeNull();
    config.hostsOff = [];
    h.jump(2 * 60 * MINUTE);
    const view = await h.service.get("live");
    expect(Object.keys(view.hosts ?? {})).toContain("gitlab.com");
    expect(await h.notice()).toBeNull();
    expect(await (await h.restart()).notice()).toBeNull();
  });
});
