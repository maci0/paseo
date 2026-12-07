import { describe, expect, it } from "vitest";
import { indexSortedHistoryPages } from "./history-page-rows";

describe("indexSortedHistoryPages", () => {
  const compare = (a: number, b: number) => b - a;

  it("reads only the boundaries until a row is requested", () => {
    const reads: number[] = [];
    const page = {
      length: 1_000_000,
      get 0() {
        reads.push(0);
        return 1_000_002;
      },
      get 999999() {
        reads.push(999_999);
        return 3;
      },
    } as ArrayLike<number>;
    const indexed = indexSortedHistoryPages([page, [], [3, 2, 1]], compare);
    expect(reads).toEqual([999_999]);
    expect(indexed.length).toBe(1_000_003);
    expect(indexed.getRow(0)).toBe(1_000_002);
    expect(indexed.getRow(999_999)).toBe(3);
    expect(indexed.getRow(1_000_000)).toBe(3);
    expect(indexed.getRow(1_000_002)).toBe(1);
  });

  it("preserves page order for ties when host ranges overlap", () => {
    const first = { date: 2, id: "first" };
    const second = { date: 2, id: "second" };
    const newer = { date: 3, id: "newer" };
    const older = { date: 1, id: "older" };
    const index = indexSortedHistoryPages(
      [
        [first, older],
        [newer, second],
      ],
      (a, b) => compare(a.date, b.date),
    );
    expect(Array.from({ length: index.length }, (_, row) => index.getRow(row))).toEqual([
      newer,
      first,
      second,
      older,
    ]);
    expect(indexSortedHistoryPages([[], []], compare).length).toBe(0);
  });
});
