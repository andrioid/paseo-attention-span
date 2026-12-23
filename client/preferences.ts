import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// Device choices belong to this Paseo installation [NAV-01, NAV-05].
export const display = defineSettings({ id: "attention-display", scope: "device", version: 1, schema: z.object({ footer: z.boolean().default(true), introduced: z.boolean().default(false) }) });
export const layoutSettings = defineSettings({
  id: "attention-layout",
  scope: "device",
  version: 1,
  schema: z.object({
    recent: z.boolean().default(false),
    hidden: z.record(z.string(), z.number()).default({}),
    pins: z.array(z.string()).default([]),
    expanded: z.record(z.string(), z.boolean()).default({}),
    visits: z.record(z.string(), z.number()).default({}),
  }),
});
