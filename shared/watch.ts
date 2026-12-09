import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { AttentionView } from "./attention";

// The view as the server holds it, sent at once and again after every change, so the app doesn't ask for it on a timer
// [FRESH-01, FRESH-04]. A new `attempt` subscribes again after the stream closed. Apart from shared/rpc, whose every
// contract is a request.
export const watchAttention = defineSubscription({ name: "attention.watch", input: z.object({ attempt: z.number() }), event: z.custom<AttentionView>() });
