import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { hostRows, type HostTap, withTaps } from "../shared/hosts";
import type { HostStatus, HostSwitched, SetupStatus } from "../shared/setup";
import { viewMeta } from "../shared/test-builders";
import { SETUP_QUERY_KEY, SWITCH_HOST_KEY, switchHostMutation } from "./host-switch";
import { VIEW_QUERY_KEY } from "./view-query";

const cli = { name: "gh", title: "", site: "", signIn: "", install: "" };
const github = (on: boolean): HostStatus => ({ host: "github.com", provider: "github", off: !on, cli, status: on ? { found: true, login: "me", error: null } : null, covers: true });
const setup = (on: boolean) => ({ hosts: [github(on)], config: {} }) as SetupStatus;
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Settings and the list on a server a test answers for, tap by tap.
function settings(on: boolean) {
  const client = new QueryClient();
  client.setQueryData(SETUP_QUERY_KEY, setup(on));
  let revision = 0;
  const waiting: { tap: HostTap; resolve: (switched: HostSwitched) => void; reject: (error: Error) => void }[] = [];
  const options = switchHostMutation(client, (tap) => new Promise((resolve, reject) => void waiting.push({ tap, resolve, reject })));
  return {
    client,
    waiting,
    tap: (to: boolean) =>
      client
        .getMutationCache()
        .build(client, options)
        .execute({ host: "github.com", on: to })
        .catch((error: Error) => error.message),
    answer: async () => {
      const { tap, resolve } = waiting.shift()!;
      resolve({ view: { ...viewMeta(), revision: ++revision } as unknown as AttentionView, host: github(tap.on) });
      await settle();
    },
    // What the switch shows.
    shows: () => {
      const taps = client
        .getMutationCache()
        .findAll({ mutationKey: SWITCH_HOST_KEY, status: "pending" })
        .map(({ state }) => state.variables as HostTap);
      return hostRows(withTaps(client.getQueryData<SetupStatus>(SETUP_QUERY_KEY)!.hosts, taps), { orgs: [], repos: [] }, new Set())[0].on;
    },
    revision: () => client.getQueryData<AttentionView>(VIEW_QUERY_KEY)?.revision,
  };
}

describe("switching a host", () => {
  it.each([true, false])("SRC-07: a switch moves at once, and goes back when saving fails (from on: %s)", async (on) => {
    const { tap, waiting, shows } = settings(on);
    const done = tap(!on);
    await settle();
    expect(shows()).toBe(!on);
    waiting.shift()!.reject(new Error("read-only"));
    expect(await done).toBe("read-only");
    expect(shows()).toBe(on);
  });

  it("SRC-07, FRESH-04: the list and the settings are the server's once a tap is done, and nothing asked before undoes it", async () => {
    const { client, tap, answer, shows, revision } = settings(true);
    let late!: (status: SetupStatus) => void;
    void client.fetchQuery({ queryKey: SETUP_QUERY_KEY, queryFn: () => new Promise<SetupStatus>((resolve) => (late = resolve)) }).catch(() => {});
    const done = tap(false);
    await settle();
    await answer();
    await done;
    late(setup(true));
    await settle();
    expect(shows()).toBe(false);
    expect(revision()).toBe(1);
  });

  it("SRC-07, FRESH-04: quick taps go one after the other, and the last one is what's left", async () => {
    const { tap, waiting, answer, shows, revision } = settings(true);
    for (const on of [false, true, false]) void tap(on);
    await settle();
    for (let tapped = 0; tapped < 3; tapped++) {
      expect(waiting).toHaveLength(1);
      expect(shows()).toBe(false);
      await answer();
    }
    expect(shows()).toBe(false);
    expect(revision()).toBe(3);
  });
});
