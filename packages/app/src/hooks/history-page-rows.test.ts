import { describe, expect, it } from "vitest";
import { createCachedHistoryPageIndex, indexSortedHistoryPages } from "./history-page-rows";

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

  it("combines transitive overlaps without reading ordered prefix or suffix rows", () => {
    const prefix = { length: 3, 0: 20, 2: 18 } as ArrayLike<number>;
    const suffix = { length: 3, 0: -1, 2: -3 } as ArrayLike<number>;
    const indexed = indexSortedHistoryPages(
      [prefix, [15, 12], [10, 9], [], [13, 8], suffix],
      compare,
    );
    expect(indexed.length).toBe(12);
    expect(Array.from({ length: 6 }, (_, i) => indexed.getRow(i + 3))).toEqual([
      15, 13, 12, 10, 9, 8,
    ]);
    expect(indexed.getRow(2)).toBe(18);
    expect(indexed.getRow(9)).toBe(-1);
  });
});

it("reuses ordered snapshots without retaining copied overlap rows", () => {
  const getIndex = createCachedHistoryPageIndex(
    (page: number[]) => page,
    (a, b) => b - a,
  );
  const ordered = [
    [4, 3],
    [2, 1],
  ];
  const indexed = getIndex(ordered);
  expect(getIndex(ordered)).toBe(indexed);
  expect(getIndex([...ordered])).not.toBe(indexed);

  const overlapping = [
    [4, 2],
    [3, 1],
  ];
  const sorted = getIndex(overlapping);
  expect(sorted.getRow(1)).toBe(3);
  expect(getIndex(overlapping)).not.toBe(sorted);
});
