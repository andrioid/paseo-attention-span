import { describe, expect, it } from "vitest";
import { sceneAt } from "./still";

// The calm scene's time of day, from the device's clock: drawn only, so nothing short of rendering reaches it [ATT-18]. When
// each tab is calm is tested through the app, in client/screen.test.ts.

describe("sceneAt", () => {
  it.each([
    [0, 0, "night"],
    [4, 59, "night"],
    [5, 0, "morning"],
    [10, 59, "morning"],
    [11, 0, "midday"],
    [15, 59, "midday"],
    [16, 0, "evening"],
    [20, 59, "evening"],
    [21, 0, "night"],
  ])("ATT-18: at %i:%i local time it's %s, changing on the hour", (hour, minute, scene) => {
    expect(sceneAt(new Date(2026, 10, 9, hour, minute))).toBe(scene);
  });
});
