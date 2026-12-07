import { describe, expect, it } from "vitest";
import { formatContextPercentage, formatTokenCount } from "./context-window-meter.utils";

describe("context window meter formatting", () => {
  it("localizes percentages without hiding context overflow", () => {
    expect(formatContextPercentage(125, "en")).toBe("125%");
    expect(formatContextPercentage(42, "fr")).toBe("42\u00a0%");
  });

  it("rolls a count that rounds up to 1000k over to 1m", () => {
    expect(formatTokenCount(999_499)).toBe("999k");
    expect(formatTokenCount(999_500)).toBe("1m");
    expect(formatTokenCount(999_999)).toBe("1m");
    expect(formatTokenCount(1_000_000)).toBe("1m");
    expect(formatTokenCount(999.6)).toBe("1k");
  });

  it("renders non-finite and negative counts as zero, not NaN/Infinity", () => {
    expect(formatTokenCount(Number.NaN)).toBe("0");
    expect(formatTokenCount(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatTokenCount(Number.NEGATIVE_INFINITY)).toBe("0");
    expect(formatTokenCount(-500)).toBe("0");
    expect(formatTokenCount(0)).toBe("0");
  });
});
