import { describe, expect, it } from "vitest";
import { parseDurationString } from "./mcp-shared.js";

describe("parseDurationString", () => {
  it.each([
    ["90", 90_000],
    ["30s", 30_000],
    ["5m", 300_000],
    ["1h", 3_600_000],
    ["2h30m", 9_000_000],
  ])("parses %s as %dms", (input, expected) => {
    expect(parseDurationString(input)).toBe(expected);
  });

  it.each(["5m garbage", "garbage5m", "5m30", "1h2", "5x", ""])(
    "rejects trailing or embedded junk in %s",
    (input) => {
      expect(() => parseDurationString(input)).toThrow(/Invalid duration format/);
    },
  );

  it.each(["0", "0s", "0m", "0h"])("rejects zero duration %s", (input) => {
    expect(() => parseDurationString(input)).toThrow(/Invalid duration format/);
  });

  it("rejects values that overflow a safe millisecond integer", () => {
    expect(() => parseDurationString("999999999999999999h")).toThrow(/Invalid duration format/);
    expect(() => parseDurationString("999999999999999999")).toThrow(/Invalid duration format/);
  });
});
