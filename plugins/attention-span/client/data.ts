import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { AttentionView, FeedId } from "../shared/attention";
import { getAttention, setHost, setupStatus } from "../shared/rpc";
import { watchAttention } from "../shared/watch";
import type { HostTap } from "../shared/hosts";
import { SETUP_QUERY_KEY, SWITCH_HOST_KEY, switchHostMutation } from "./host-switch";
import { VIEW_QUERY_KEY, viewQuery, writeView } from "./view-query";

export { VIEW_QUERY_KEY, writeView };
const REFRESH_KEY = ["attention-span", "refresh"] as const;
// History's weeks are the device's, so the server is told its time zone [HIS-01].
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// The server sends the view as it changes; a full read now and then only catches up on what a stream that dropped
// missed, and one that closed is subscribed again shortly [FRESH-01, FRESH-04].
const READ_MS = 5 * 60_000;
const RESUBSCRIBE_MS = 5_000;

// The server owns the GitHub refresh schedule; the app only reads its cache [FRESH-01, GH-01].
export function useAttention() {
  const fetchAttention = useRpc(getAttention);
  const queryClient = useQueryClient();
  const query = useView();
  useFollowView();
  const setView = useCallback((view: AttentionView) => writeView(queryClient, view), [queryClient]);
  // ⟳ fetches only the feed behind the tab I'm on.
  const refresh = useMutation({ mutationKey: REFRESH_KEY, mutationFn: (feed: FeedId) => fetchAttention({ refresh: feed, timeZone }), onSuccess: setView });
  const refreshNow = refresh.mutateAsync;
  // The server answers ⟳ only once its refresh is done, so the view can't say it's running; the pending call does.
  // Kept in the query client, so it still shows after leaving the screen and coming back mid-refresh.
  const pendingFeeds = useMutationState({ filters: { mutationKey: REFRESH_KEY, status: "pending" }, select: (mutation) => mutation.state.variables as FeedId });
  const isRefreshing = useCallback((feed: FeedId) => pendingFeeds.includes(feed), [pendingFeeds]);
  return { ...query, refreshNow, isRefreshing };
}

// The view as the app holds it, read anew now and then, without following the server's changes itself.
export function useView() {
  const fetchAttention = useRpc(getAttention);
  return useQuery({ ...viewQuery(() => fetchAttention({ timeZone })), refetchInterval: READ_MS });
}

// Follows the server's changes to the view while mounted, subscribing again shortly after the stream closes.
export function useFollowView() {
  const queryClient = useQueryClient();
  const [attempt, setAttempt] = useState(0);
  const stream = useSubscription(watchAttention, { attempt }, (view) => writeView(queryClient, view));
  useEffect(() => {
    if (stream.status !== "closed" && stream.status !== "error") return;
    const timer = setTimeout(() => setAttempt((at) => at + 1), RESUBSCRIBE_MS);
    return () => clearTimeout(timer);
    // An attempt that fails at once leaves the status "error", so each attempt schedules the next too.
  }, [stream.status, attempt]);
}

// The screen tells the server it just opened, once each time: answered at once, with a live feed a few minutes old
// refreshed behind it, which the view then says runs [FRESH-01]. The sidebar's count doesn't.
export function useScreenOpened() {
  const fetchAttention = useRpc(getAttention);
  const queryClient = useQueryClient();
  useEffect(() => {
    fetchAttention({ opened: true, timeZone })
      .then((view) => writeView(queryClient, view))
      .catch(() => {}); // the view's own poll answers
  }, []);
}

// The hosts and their sign-ins, asked anew each time what needs them opens, as that runs their CLIs [SET-01, GH-01].
export function useSetup(enabled = true) {
  const fetchSetup = useRpc(setupStatus);
  return useQuery({ queryKey: SETUP_QUERY_KEY, queryFn: () => fetchSetup({}), enabled, staleTime: 0, refetchOnWindowFocus: false });
}

// Switches a host on or off, with the taps not answered yet [SRC-07].
export function useHostSwitch() {
  const send = useRpc(setHost);
  const { mutateAsync } = useMutation(switchHostMutation(useQueryClient(), send));
  const taps = useMutationState({ filters: { mutationKey: SWITCH_HOST_KEY, status: "pending" }, select: (mutation) => mutation.state.variables as HostTap });
  return { switchHost: (host: string, on: boolean) => mutateAsync({ host, on }), taps };
}
