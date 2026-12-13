import { describe, expect, it } from "vitest";
import { prepareResizeHandleSizes } from "@/components/resize-handle-sizes";

describe("prepareResizeHandleSizes", () => {
  it("clamps right-edge drags to the adjacent pane minimum", () => {
    const sizes = prepareResizeHandleSizes([0.25, 0.5, 0.25], 1)(0.5);

    expect(sizes[0]).toBe(0.25);
    expect(sizes[1]).toBe(0.65);
    expect(sizes[2]).toBeCloseTo(0.1, 10);
  });

  it("clamps left-edge drags to the adjacent pane minimum", () => {
    const sizes = prepareResizeHandleSizes([0.25, 0.5, 0.25], 1)(-0.5);

    expect(sizes[0]).toBe(0.25);
    expect(sizes[1]).toBe(0.1);
    expect(sizes[2]).toBeCloseTo(0.65, 10);
  });

  it("moves adjacent pane sizes without clamping", () => {
    const sizes = prepareResizeHandleSizes([0.25, 0.5, 0.25], 1)(0.05);

    expect(sizes[0]).toBe(0.25);
    expect(sizes[1]).toBe(0.55);
    expect(sizes[2]).toBeCloseTo(0.2, 10);
  });

  it("splits tiny adjacent pairs evenly when the configured minimum cannot fit", () => {
    expect(prepareResizeHandleSizes([0.45, 0.05, 0.05, 0.45], 1)(0.05)).toEqual([
      0.45, 0.05, 0.05, 0.45,
    ]);
  });

  it("leaves sizes unchanged when the adjacent pair is invalid", () => {
    expect(prepareResizeHandleSizes([0.25, 0.5, 0.25], 3)(0.25)).toEqual([0.25, 0.5, 0.25]);
    expect(prepareResizeHandleSizes([0.25, 0, 0, 0.75], 1)(0.25)).toEqual([0.25, 0, 0, 0.75]);
  });
});
