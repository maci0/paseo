import { describe, expect, it } from "vitest";
import { computePercentile, hasStandaloneLine } from "./terminal-perf";

// Guards the throughput verdict in terminal-performance.spec.ts: the typed
// command echoes `echo <sentinel>` before seq runs, so a substring wait passed
// the budget on input echo alone. These cases pin the standalone-line rule and
// the empty-samples percentile (undefined used to compare as a pass).
describe("hasStandaloneLine", () => {
  const sentinel = "PERF_DONE_123";

  it("does not match the echoed command line", () => {
    const text = `$ seq 1 50000; echo ${sentinel}\n`;
    expect(hasStandaloneLine(text, sentinel)).toBe(false);
  });

  it("matches the sentinel once seq finishes and echo prints it alone", () => {
    const text = `seq 1 50000; echo ${sentinel}\n1\n2\n50000\n${sentinel}\n$ `;
    expect(hasStandaloneLine(text, sentinel)).toBe(true);
  });

  it("tolerates surrounding whitespace on the sentinel line", () => {
    expect(hasStandaloneLine(`\n  ${sentinel}  \n`, sentinel)).toBe(true);
  });
});

describe("computePercentile", () => {
  it("returns NaN for no samples instead of a value a budget check passes", () => {
    const p95 = computePercentile([], 95);
    expect(Number.isNaN(p95)).toBe(true);
    expect(p95 < 150).toBe(false);
  });

  it("still picks the nearest-rank sample for non-empty input", () => {
    expect(computePercentile([30, 10, 20], 50)).toBe(20);
    expect(computePercentile([30, 10, 20], 95)).toBe(30);
  });
});
