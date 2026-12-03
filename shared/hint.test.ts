import { describe, expect, it } from "vitest";
import { hintPlacement } from "./hint";

describe("hint placement", () => {
  it("ATT-19: beside the content where there's room, up to the area's right edge", () => {
    // 180 wide up to the content's right, a gap, then the rest of the area.
    expect(hintPlacement(100, 80, 0, 600)).toEqual({ side: "beside", width: 412 });
  });

  it("ATT-19: above where there's too little room beside, from the content's left edge", () => {
    expect(hintPlacement(100, 300, 0, 500)).toEqual({ side: "above", width: 400, offset: 0 });
  });

  it("ATT-19: near the right edge it shifts left to fit, never past either edge of the area", () => {
    // Content ends 60px before the right edge: 240 wide, 180 to the left of the content.
    const near = hintPlacement(440, 20, 0, 500);
    expect(near).toEqual({ side: "above", width: 240, offset: -180 });
    // An area narrower than a hint: as wide as the area, starting at its left edge.
    expect(hintPlacement(50, 20, 40, 140)).toEqual({ side: "above", width: 100, offset: -10 });
  });

  it("GH-01: kept off the side where more sits beside it, like the header's ⚠ before ⟳", () => {
    expect(hintPlacement(100, 80, 0, 600, false)).toEqual({ side: "above", width: 500, offset: 0 });
  });
});
