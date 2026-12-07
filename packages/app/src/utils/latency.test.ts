import { describe, expect, it } from "vitest";
import { formatLatency } from "./latency";

describe("formatLatency", () => {
  it("uses microseconds for sub-millisecond latency", () => {
    expect(formatLatency(0.4)).toBe("400\u00b5s");
  });

  it("uses integer milliseconds below one second", () => {
    expect(formatLatency(7.200000047683716)).toBe("7ms");
    expect(formatLatency(999.4)).toBe("999ms");
  });

  it("uses seconds at one second and above", () => {
    expect(formatLatency(1000)).toBe("1s");
    expect(formatLatency(1234)).toBe("1.2s");
    expect(formatLatency(10_040)).toBe("10s");
  });

  it("rolls 999.5ms up to 1s instead of showing 1000ms", () => {
    expect(formatLatency(999.5)).toBe("1s");
    expect(formatLatency(999.9)).toBe("1s");
  });

  it("treats non-finite and negative latency as missing", () => {
    expect(formatLatency(Number.NaN)).toBe("\u2014");
    expect(formatLatency(Number.POSITIVE_INFINITY)).toBe("\u2014");
    expect(formatLatency(-1)).toBe("\u2014");
  });
});
