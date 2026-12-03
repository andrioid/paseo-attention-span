import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { AttentionView } from "../shared/attention";
import { hostRows, type HostTap } from "../shared/hosts";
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
  let asked: HostTap | undefined;
  const options = switchHostMutation(client, (tap) => new Promise((resolve, reject) => void ((asked = tap), waiting.push({ tap, resolve, reject }))));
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
    // What the switch shows: where it is, and whether it's waiting.
    shows: () => {
      const taps = client
        .getMutationCache()
        .findAll({ mutationKey: SWITCH_HOST_KEY, status: "pending" })
        .map(({ state }) => state.variables as HostTap);
      const { on, busy } = hostRows(client.getQueryData<SetupStatus>(SETUP_QUERY_KEY)!.hosts, { orgs: [], repos: [] }, new Set(), taps)[0];
      return { on, busy };
    },
    revision: () => client.getQueryData<AttentionView>(VIEW_QUERY_KEY)?.revision,
    // Where the last save sent to the server asks the switch to be.
    asked: () => asked?.on,
  };
}

describe("switching a host", () => {
  it.each([true, false])("SRC-07: a switch waits where it is while saving, and moves once the server says so (from on: %s)", async (on) => {
    const { tap, answer, shows } = settings(on);
    const done = tap(!on);
    await settle();
    expect(shows()).toEqual({ on, busy: true });
    await answer();
    await done;
    expect(shows()).toEqual({ on: !on, busy: false });
  });

  it.each([true, false])("SRC-07: a switch whose saving fails never moves, and the failure is said (from on: %s)", async (on) => {
    const { tap, waiting, shows } = settings(on);
    const done = tap(!on);
    await settle();
    expect(shows()).toEqual({ on, busy: true });
    waiting.shift()!.reject(new Error("read-only"));
    expect(await done).toBe("read-only");
    expect(shows()).toEqual({ on, busy: false });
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
    expect(shows()).toEqual({ on: false, busy: false });
    expect(revision()).toBe(1);
  });

  it("SRC-07, FRESH-04: quick taps go one after the other, and the last one is what's left", async () => {
    const { tap, answer, asked, shows, revision } = settings(true);
    for (const on of [false, true, false]) void tap(on);
    await settle();
    // Each save held, the next tap's isn't sent; once it's answered, the next one asks for that tap's state.
    for (const answered of [false, true, false]) {
      expect(asked()).toBe(answered);
      expect(shows().busy).toBe(true);
      await answer();
      expect(shows().on).toBe(answered);
    }
    expect(shows()).toEqual({ on: false, busy: false });
    expect(revision()).toBe(3);
  });
});
