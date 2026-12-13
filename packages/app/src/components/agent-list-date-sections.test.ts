import { describe, expect, it } from "vitest";
import { getHistoryDateRow, indexHistoryDateRows } from "./agent-list-date-sections";

describe("indexed History rows", () => {
  it("inserts headers only for populated sections and keeps row references and order", () => {
    const now = new Date(2026, 6, 20, 15);
    const agents = [
      { lastActivityAt: now, id: "first" },
      { lastActivityAt: now, id: "tie" },
      { lastActivityAt: new Date(2026, 6, 16), id: "week" },
      { lastActivityAt: new Date(2026, 3, 1), id: "old" },
      { lastActivityAt: new Date(NaN), id: "unknown" },
    ];
    const indexed = indexHistoryDateRows(
      { length: agents.length, getRow: (index) => agents[index] },
      now,
    );
    expect(
      Array.from({ length: indexed.length }, (_, index) => getHistoryDateRow(indexed, index)),
    ).toEqual([
      { section: "today" },
      agents[0],
      agents[1],
      { section: "thisWeek" },
      agents[2],
      { section: "older" },
      agents[3],
      agents[4],
    ]);
    expect(getHistoryDateRow(indexed, 2)).toBe(agents[1]);
    expect(
      indexHistoryDateRows(
        {
          length: 0,
          getRow: () => {
            throw new Error("Empty list");
          },
        },
        now,
      ).length,
    ).toBe(0);
  });
});

it("finds a single History section without searching for boundaries", () => {
  const now = new Date(2026, 6, 20, 15);
  for (const [lastActivityAt, section, expectedReads] of [
    [new Date(2026, 3, 1), "older", [0]],
    [now, "today", [0, 99_999_999]],
  ] as const) {
    const reads: number[] = [];
    const data = indexHistoryDateRows(
      {
        length: 100_000_000,
        getRow(index) {
          reads.push(index);
          return { lastActivityAt };
        },
      },
      now,
    );
    expect(reads).toEqual(expectedReads);
    expect(data.length).toBe(100_000_001);
    expect(getHistoryDateRow(data, 0)).toEqual({ section });
  }
});
