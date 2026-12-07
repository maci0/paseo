import { describe, expect, it } from "vitest";
import { parseDuration } from "./duration.js";

describe("parseDuration", () => {
  it.each([
    ["90", 90_000],
    ["30s", 30_000],
    ["5m", 300_000],
    ["1h", 3_600_000],
    ["2h30m", 9_000_000],
    ["1d", 86_400_000],
  ])("parses %s as %dms", (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it.each(["5m garbage", "5x", ""])("rejects invalid duration %s", (input) => {
    expect(() => parseDuration(input)).toThrow(/Invalid duration format/);
  });

  it.each(["0", "0s", "0m", "0h", "0d"])("rejects zero duration %s", (input) => {
    expect(() => parseDuration(input)).toThrow(/Invalid duration format/);
  });

  it("rejects values that overflow a safe millisecond integer", () => {
    expect(() => parseDuration("999999999999999999h")).toThrow(/Invalid duration format/);
    expect(() => parseDuration("999999999999999999")).toThrow(/Invalid duration format/);
  });
});
