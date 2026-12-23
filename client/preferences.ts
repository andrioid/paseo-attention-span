import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// Device choices belong to this Paseo installation [SES-16].
export const display = defineSettings({ id: "attention-display", scope: "device", version: 1, schema: z.object({ footer: z.boolean().default(true) }) });
