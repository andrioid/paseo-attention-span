import type { QueryClient } from "@tanstack/react-query";
import * as rpc from "../shared/rpc";
import type { UpdateNotice } from "../shared/update";
import type { Calls } from "./calls";

// The update notice's check, and its Update and Not now [UPD-01].

const UPDATE_QUERY_KEY = ["attention-span", "update"] as const;
// The server caches Paseo's answer for 12 hours, so asking it often costs nothing.
const EVERY_MS = 60 * 60 * 1000;
// While an update runs: soon enough to show a failure, and the restart's result.
const UPDATING_MS = 2000;

export const UPDATE_RPCS = { checkUpdate: rpc.checkUpdate, applyUpdate: rpc.applyUpdate, skipUpdate: rpc.skipUpdate };
type UpdateCalls = Calls<typeof UPDATE_RPCS>;

// Whether there's a newer version, asked often while `updating`. While the plugin restarts, its server isn't there to
// answer: what's on screen stays.
export function updateQuery(queryClient: QueryClient, calls: UpdateCalls, updating: boolean) {
  return {
    queryKey: UPDATE_QUERY_KEY,
    queryFn: () => calls.checkUpdate({}).catch((error: Error) => (updating ? (queryClient.getQueryData<UpdateNotice | null>(UPDATE_QUERY_KEY) ?? null) : Promise.reject(error))),
    staleTime: updating ? 0 : EVERY_MS,
    refetchInterval: (query: { state: { data?: UpdateNotice | null } }) => (updating && !query.state.data?.error ? UPDATING_MS : EVERY_MS),
  };
}

// Each throws when it fails, with nothing changed on screen.
export function updateActions(queryClient: QueryClient, calls: UpdateCalls) {
  return {
    // Runs `paseo plugin update` on the daemon, which installs it and restarts the plugin; the check says how it went.
    update: async (latest: string) => {
      await calls.applyUpdate({ latest });
      await queryClient.invalidateQueries({ queryKey: UPDATE_QUERY_KEY });
    },
    // Gone once the server remembers it, read again from the server, so a check asked before then can't bring it back
    // [FRESH-04].
    notNow: async (latest: string) => {
      await queryClient.cancelQueries({ queryKey: UPDATE_QUERY_KEY });
      await calls.skipUpdate({ latest });
      await queryClient.invalidateQueries({ queryKey: UPDATE_QUERY_KEY });
    },
  };
}
