import { describe, expect, it, test } from "vitest";
import { CursorError } from "./cursor.js";
import { SortablePager, type SortSpec } from "./sortable-pager.js";

const KEYS = ["created_at", "title", "updated_at"] as const;
type Key = (typeof KEYS)[number];

interface Row {
  id: string;
  created_at: number;
  title: string | null;
  updated_at: number;
}

const pager = new SortablePager<Row, Key>({
  validKeys: KEYS,
  defaultSort: [{ key: "updated_at", direction: "desc" }],
  label: "rows",
  getId: (row) => row.id,
  getSortValue: (row, key) => row[key],
});

const rowA: Row = { id: "a", created_at: 1, title: "alpha", updated_at: 30 };
const rowB: Row = { id: "b", created_at: 2, title: "bravo", updated_at: 20 };
const rowC: Row = { id: "c", created_at: 3, title: null, updated_at: 30 };

test("large ordered pages yield during ranking and preserve cursor order", async () => {
  const rows = Array.from({ length: 20_000 }, (_, index) => ({
    ...rowA,
    id: String(index),
    updated_at: index % 43,
  }));
  const sort = pager.normalizeSort(undefined);
  const cursor = pager.decode(pager.encode(rows[123]!, sort), sort);
  let ranOtherWork = false;
  setImmediate(() => {
    ranOtherWork = true;
  });
  const ordered = await pager.prepareOrdered(rows, sort, 25, cursor);
  expect(ranOtherWork).toBe(true);
  expect([...ordered]).toEqual(pager.sorted(rows, sort, cursor));
});

describe("SortablePager.normalizeSort", () => {
  it("falls back to default when sort is undefined", () => {
    expect(pager.normalizeSort(undefined)).toEqual([{ key: "updated_at", direction: "desc" }]);
  });

  it("falls back to default when sort is empty", () => {
    expect(pager.normalizeSort([])).toEqual([{ key: "updated_at", direction: "desc" }]);
  });

  it("dedupes by key, keeping the first occurrence", () => {
    const sort: SortSpec<Key>[] = [
      { key: "title", direction: "asc" },
      { key: "title", direction: "desc" },
      { key: "updated_at", direction: "desc" },
    ];
    expect(pager.normalizeSort(sort)).toEqual([
      { key: "title", direction: "asc" },
      { key: "updated_at", direction: "desc" },
    ]);
  });
});

describe("SortablePager.sorted", () => {
  it("extracts each requested sort value once per row", () => {
    const reads: string[] = [];
    const countingPager = new SortablePager<Row, Key>({
      validKeys: KEYS,
      defaultSort: [],
      label: "rows",
      getId: (row) => row.id,
      getSortValue: (row, key) => {
        reads.push(row.id);
        return row[key];
      },
    });
    expect(
      countingPager.sorted([rowC, rowB, rowA], [{ key: "updated_at", direction: "desc" }]),
    ).toEqual([rowA, rowC, rowB]);
    expect(reads.toSorted()).toEqual(["a", "b", "c"]);
  });

  it("orders by primary sort direction", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    expect(pager.sorted([rowA, rowB], sort)).toEqual([rowA, rowB]);
    expect(pager.sorted([rowB, rowA], sort)).toEqual([rowA, rowB]);
  });

  it("falls through to secondary sort when primary ties", () => {
    const sort: SortSpec<Key>[] = [
      { key: "updated_at", direction: "desc" },
      { key: "title", direction: "asc" },
    ];
    expect(pager.sorted([rowA, rowC], sort)).toEqual([rowC, rowA]);
  });

  it("breaks final ties with id", () => {
    const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];
    const twin: Row = { id: "z", created_at: 99, title: "alpha", updated_at: 30 };
    expect(pager.sorted([rowA, twin], sort)).toEqual([rowA, twin]);
  });

  it("treats null as less than any value", () => {
    const sort: SortSpec<Key>[] = [{ key: "title", direction: "asc" }];
    expect(pager.sorted([rowC, rowA], sort)).toEqual([rowC, rowA]);
  });
});

describe("SortablePager.ordered", () => {
  it("matches the full sort across mixed directions, ties, and rejected candidates", () => {
    const rows = Array.from(
      { length: 1_000 },
      (_, index): Row => ({
        id: String(index),
        created_at: index,
        title: index % 5 ? String(index % 7) : null,
        updated_at: (index * 17) % 13,
      }),
    );
    const sort: SortSpec<Key>[] = [
      { key: "updated_at", direction: "desc" },
      { key: "title", direction: "asc" },
    ];
    const sorted = pager.sorted(rows, sort);
    expect([...pager.ordered(rows, sort)]).toEqual(sorted);
    const cursor = pager.decode(pager.encode(sorted[40]!, sort), sort);
    const eligible = rows.filter((row) => pager.compareWithCursor(row, cursor, sort) > 0);
    expect(pager.ordered(eligible, sort).next().value).toBe(sorted[41]);
  });

  it("ranks a page after a cursor with one sort-key read per candidate", () => {
    const rows = Array.from(
      { length: 1000 },
      (_, index): Row => ({
        ...rowA,
        id: String(index),
        updated_at: index % 43,
      }),
    );
    let reads = 0;
    const countingPager = new SortablePager<Row, Key>({
      validKeys: ["updated_at"],
      defaultSort: [{ key: "updated_at", direction: "desc" }],
      label: "test",
      getId: (row) => row.id,
      getSortValue: (row) => {
        reads++;
        return row.updated_at;
      },
    });
    for (const direction of ["asc", "desc"] as const) {
      const sort = [{ key: "updated_at", direction }] as const;
      const sorted = pager.sorted(rows, sort);
      const cursor = pager.decode(pager.encode(sorted[450]!, sort), sort);
      reads = 0;
      const iterator = countingPager.ordered(rows, sort, 25, cursor);
      const page = Array.from({ length: 25 }, () => iterator.next().value);
      expect(page).toEqual(sorted.slice(451, 476));
      expect(reads).toBe(rows.length);
      expect([...iterator]).toEqual(sorted.slice(476));

      const tailCursor = pager.decode(pager.encode(sorted[990]!, sort), sort);
      reads = 0;
      expect([...countingPager.ordered(rows, sort, 25, tailCursor)]).toEqual(sorted.slice(991));
      expect(reads).toBe(rows.length);
    }
  });

  it("keeps stable ties and falls back to the full sort for invalid timestamps", () => {
    const sort = pager.normalizeSort(undefined);
    const duplicates = [rowC, rowA, { ...rowA }, rowB];
    const ordered = [...pager.ordered(duplicates, sort)];
    expect(ordered[0]).toBe(duplicates[1]);
    expect(ordered[1]).toBe(duplicates[2]);
    const invalid = [...duplicates, { ...rowA, updated_at: NaN }];
    expect([...pager.ordered(invalid, sort)]).toEqual(pager.sorted(invalid, sort));
  });
});

test("takes a bounded single-key page with stable ties and legacy invalid-key ordering", () => {
  const sort = pager.normalizeSort(undefined);
  const duplicates = Array.from({ length: 16 }, () => ({ ...rowA }));
  const rows = [rowB, ...duplicates, rowC];
  const page = pager.take(rows, sort, 2);
  expect(page[0]).toBe(duplicates[0]);
  expect(page[1]).toBe(duplicates[1]);

  const invalid = [...rows, { ...rowC, updated_at: NaN }];
  expect(pager.take(invalid, sort, 3)).toEqual(pager.sorted(invalid, sort).slice(0, 3));
});

describe("SortablePager cursor roundtrip", () => {
  const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];

  it("encodes and decodes through the underlying codec", () => {
    const token = pager.encode(rowA, sort);
    const decoded = pager.decode(token, sort);
    expect(decoded.id).toBe("a");
    expect(decoded.values).toEqual({ updated_at: 30 });
  });

  it("translates codec errors with the configured label", () => {
    expect(() => pager.decode("@@@", sort)).toThrow(new CursorError("Invalid rows cursor"));
  });
});

describe("SortablePager.compareWithCursor", () => {
  const sort: SortSpec<Key>[] = [{ key: "updated_at", direction: "desc" }];

  it("places rows ahead of the cursor as positive", () => {
    const token = pager.encode(rowB, sort);
    const cursor = pager.decode(token, sort);
    expect(pager.compareWithCursor(rowA, cursor, sort)).toBeLessThan(0);
    expect(pager.compareWithCursor(rowC, cursor, sort)).toBeLessThan(0);
  });

  it("returns 0 only for the cursor's own row", () => {
    const token = pager.encode(rowA, sort);
    const cursor = pager.decode(token, sort);
    expect(pager.compareWithCursor(rowA, cursor, sort)).toBe(0);
  });
});
