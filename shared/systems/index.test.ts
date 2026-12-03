import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SYSTEMS } from ".";

// What Paseo and npm list the plugin as.
const described = (file: string): string => JSON.parse(readFileSync(join(import.meta.dirname, "../..", file), "utf8")).description;

describe("the plugin's description", () => {
  it.each(["package.json", "paseo-plugin.json"])("names every system it reads, in %s", (file) => {
    for (const { provider } of Object.values(SYSTEMS)) expect(described(file)).toContain(provider);
  });
});
