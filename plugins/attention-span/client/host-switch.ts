import type { QueryClient } from "@tanstack/react-query";
import { type HostTap, withSwitched } from "../shared/hosts";
import type { HostSwitched, SetupStatus } from "../shared/setup";
import { writeView } from "./view-query";

// What the checklist and settings' hosts read, asked when one of them opens.
export const SETUP_QUERY_KEY = ["attention-span", "setup"] as const;
export const SWITCH_HOST_KEY = ["attention-span", "switch-host"] as const;

// Switching a host [SRC-07]: taps are sent one after the other, so the last one's answer is what's left. The list and the
// host are written before a tap is done, and what was asked before it is dropped, so neither shows what was [FRESH-04].
export function switchHostMutation(queryClient: QueryClient, send: (tap: HostTap) => Promise<HostSwitched>) {
  return {
    mutationKey: SWITCH_HOST_KEY,
    scope: { id: "switch-host" },
    networkMode: "always" as const, // the daemon may be reached while the device is offline
    mutationFn: send,
    onSuccess: async (switched: HostSwitched) => {
      await queryClient.cancelQueries({ queryKey: SETUP_QUERY_KEY });
      queryClient.setQueryData<SetupStatus>(SETUP_QUERY_KEY, (held) => withSwitched(held, switched));
      writeView(queryClient, switched.view);
    },
  };
}
