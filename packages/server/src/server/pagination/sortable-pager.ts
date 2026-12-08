import { setImmediate } from "node:timers/promises";
import {
  CursorError,
  type CursorSortValue,
  type DecodedCursor,
  decodeCursor,
  encodeCursor,
} from "./cursor.js";

export interface SortSpec<K extends string> {
  key: K;
  direction: "asc" | "desc";
}

export interface SortablePagerConfig<TItem, K extends string> {
  validKeys: readonly K[];
  defaultSort: readonly SortSpec<K>[];
  label: string;
  getId: (item: TItem) => string;
  getSortValue: (item: TItem, key: K) => CursorSortValue;
}

interface RankedPrefix<T> {
  complete: boolean;
  items: T[];
}

const RANK_BATCH_SIZE = 8192;

export class SortablePager<TItem, K extends string> {
  constructor(private readonly config: SortablePagerConfig<TItem, K>) {}

  normalizeSort(sort: readonly SortSpec<K>[] | undefined): SortSpec<K>[] {
    if (!sort || sort.length === 0) {
      return [...this.config.defaultSort];
    }
    const deduped: SortSpec<K>[] = [];
    const seen = new Set<string>();
    for (const entry of sort) {
      if (seen.has(entry.key)) {
        continue;
      }
      seen.add(entry.key);
      deduped.push(entry);
    }
    return deduped.length > 0 ? deduped : [...this.config.defaultSort];
  }

  sorted(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    cursor?: DecodedCursor<K>,
  ): TItem[] {
    return this.rank(this.afterCursor(items, sort, cursor), sort, false);
  }

  private afterCursor(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    cursor?: DecodedCursor<K>,
  ): readonly TItem[] {
    return cursor ? items.filter((item) => this.compareWithCursor(item, cursor, sort) > 0) : items;
  }

  /** Yield candidates in cursor order when the caller only needs an initial page. */
  *ordered(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    prefixSize = 0,
    cursor?: DecodedCursor<K>,
  ): IterableIterator<TItem> {
    const prefix = this.canRankPrefix(items, sort, prefixSize)
      ? this.takeSingleKey(items, sort[0]!, prefixSize, cursor)
      : null;
    yield* this.withRankedPrefix(items, sort, cursor, prefix);
  }

  /** Keep large bounded page scans from delaying other daemon requests. */
  async prepareOrdered(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    prefixSize: number,
    cursor?: DecodedCursor<K>,
    signal?: AbortSignal,
  ): Promise<Iterable<TItem>> {
    const prefix = await this.preparePrefix(items, sort, prefixSize, cursor, signal);
    return this.withRankedPrefix(items, sort, cursor, prefix);
  }

  async preparePrefix(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    prefixSize: number,
    cursor?: DecodedCursor<K>,
    signal?: AbortSignal,
  ): Promise<RankedPrefix<TItem> | null> {
    signal?.throwIfAborted();
    if (!this.canRankPrefix(items, sort, prefixSize)) return null;
    const scan = this.scanSingleKey(items, sort[0]!, prefixSize, cursor, RANK_BATCH_SIZE);
    let step = scan.next();
    while (!step.done) {
      await setImmediate();
      signal?.throwIfAborted();
      step = scan.next();
    }
    return step.value;
  }

  private canRankPrefix(items: readonly TItem[], sort: readonly SortSpec<K>[], prefixSize: number) {
    return prefixSize > 0 && sort.length === 1 && items.length > 2 * prefixSize;
  }

  private *withRankedPrefix(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    cursor: DecodedCursor<K> | undefined,
    prefix: RankedPrefix<TItem> | null,
  ): IterableIterator<TItem> {
    const rankEligible = () => this.rank(this.afterCursor(items, sort, cursor), sort, true);
    if (!prefix) {
      yield* rankEligible();
      return;
    }
    yield* prefix.items;
    if (prefix.complete) return;
    // A caller may reject candidates. Build the remaining order only if it
    // actually exhausts the prefix, and skip the candidates it already saw.
    let skipped = 0;
    for (const item of rankEligible()) {
      if (skipped < prefix.items.length) skipped++;
      else yield item;
    }
  }

  take(items: readonly TItem[], sort: readonly SortSpec<K>[], limit: number): TItem[] {
    if (limit <= 0) return [];
    if (sort.length === 1 && items.length > limit * 2) {
      const page = this.takeSingleKey(items, sort[0]!, limit);
      if (page) return page.items;
    }
    const page: TItem[] = [];
    for (const item of this.ordered(items, sort)) {
      page.push(item);
      if (page.length === limit) break;
    }
    return page;
  }

  private takeSingleKey(
    items: readonly TItem[],
    { key, direction }: SortSpec<K>,
    limit: number,
    cursor?: DecodedCursor<K>,
  ) {
    const scan = this.scanSingleKey(items, { key, direction }, limit, cursor, Infinity).next();
    return scan.done ? scan.value : null;
  }

  private *scanSingleKey(
    items: readonly TItem[],
    { key, direction }: SortSpec<K>,
    limit: number,
    cursor: DecodedCursor<K> | undefined,
    batchSize: number,
  ): Generator<void, RankedPrefix<TItem> | null> {
    const sign = direction === "asc" ? 1 : -1;
    interface Row {
      value: CursorSortValue;
      id: string;
      item: TItem;
    }
    const rows: Row[] = [];
    const compare = (left: Row, right: Row) =>
      sign * compareValues(left.value, right.value) || left.id.localeCompare(right.id);
    let boundary: Row | undefined;
    const cursorValue = cursor?.values[key] ?? null;
    for (let start = 0; start < items.length; start += batchSize) {
      if (start > 0) yield;
      const end = Math.min(start + batchSize, items.length);
      for (let index = start; index < end; index++) {
        const item = items[index]!;
        const value = this.config.getSortValue(item, key);
        // Invalid numeric keys preserve the existing full-sort behavior.
        if (Number.isNaN(value)) return null;
        const cursorOrder = cursor ? sign * compareValues(value, cursorValue) : 1;
        if (cursorOrder < 0) continue;
        const boundaryOrder = boundary ? sign * compareValues(value, boundary.value) : -1;
        if (boundaryOrder > 0) continue;
        const id = this.config.getId(item);
        if (cursor && cursorOrder === 0 && id.localeCompare(cursor.id) <= 0) continue;
        if (boundary && boundaryOrder === 0 && id.localeCompare(boundary.id) >= 0) continue;
        rows.push({ value, id, item });
        if (rows.length === 2 * limit) {
          rows.sort(compare);
          rows.length = limit;
          boundary = rows[limit - 1];
        }
      }
    }
    return {
      complete: boundary === undefined && rows.length <= limit,
      items: rows
        .sort(compare)
        .slice(0, limit)
        .map(({ item }) => item),
    };
  }

  private rank(items: readonly TItem[], sort: readonly SortSpec<K>[], incremental: false): TItem[];
  private rank(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    incremental: true,
  ): Iterable<TItem>;
  private rank(
    items: readonly TItem[],
    sort: readonly SortSpec<K>[],
    incremental: boolean,
  ): Iterable<TItem> {
    // Date parsing and status projection are paid once per candidate.
    let hasInvalidNumber = false;
    const readValue = (item: TItem, key: K) => {
      const value = this.config.getSortValue(item, key);
      if (typeof value === "number" && Number.isNaN(value)) hasInvalidNumber = true;
      return value;
    };
    const tieBreak = (left: TItem, right: TItem) =>
      this.config.getId(left).localeCompare(this.config.getId(right));
    if (sort.length === 1) {
      const { key, direction } = sort[0]!;
      const sign = direction === "asc" ? 1 : -1;
      const rows = items.map((item, index) => ({ item, index, value: readValue(item, key) }));
      return rankRows(
        rows,
        (left, right) =>
          sign * compareValues(left.value, right.value) || tieBreak(left.item, right.item),
        incremental && !hasInvalidNumber,
      );
    }
    const rows = items.map((item, index) => ({
      item,
      index,
      values: sort.map(({ key }) => readValue(item, key)),
    }));
    return rankRows(
      rows,
      (left, right) => {
        for (let i = 0; i < sort.length; i++) {
          const order = compareValues(left.values[i]!, right.values[i]!);
          if (order !== 0) return sort[i]!.direction === "asc" ? order : -order;
        }
        return tieBreak(left.item, right.item);
      },
      incremental && !hasInvalidNumber,
    );
  }

  compareWithCursor(item: TItem, cursor: DecodedCursor<K>, sort: readonly SortSpec<K>[]): number {
    for (const spec of sort) {
      const leftValue = this.config.getSortValue(item, spec.key);
      const rightValue = cursor.values[spec.key] ?? null;
      const base = compareValues(leftValue, rightValue);
      if (base === 0) {
        continue;
      }
      return spec.direction === "asc" ? base : -base;
    }
    return this.config.getId(item).localeCompare(cursor.id);
  }

  encode(item: TItem, sort: readonly SortSpec<K>[]): string {
    return encodeCursor(item, sort, this.config.getId, this.config.getSortValue);
  }

  decode(token: string, sort: readonly SortSpec<K>[]): DecodedCursor<K> {
    return decodeCursor(token, sort, this.config.validKeys, this.config.label);
  }
}

function rankRows<T, Row extends { item: T; index: number }>(
  rows: Row[],
  compare: (left: Row, right: Row) => number,
  incremental: boolean,
): Iterable<T> {
  if (!incremental) return rows.sort(compare).map(({ item }) => item);
  return heapOrder(rows, (left, right) => compare(left, right) || left.index - right.index);
}

function* heapOrder<T, Row extends { item: T }>(
  rows: Row[],
  compare: (left: Row, right: Row) => number,
): IterableIterator<T> {
  function siftDown(index: number, row: Row): void {
    for (let child = 2 * index + 1; child < rows.length; child = 2 * index + 1) {
      if (child + 1 < rows.length && compare(rows[child + 1]!, rows[child]!) < 0) child++;
      if (compare(row, rows[child]!) <= 0) break;
      rows[index] = rows[child]!;
      index = child;
    }
    rows[index] = row;
  }
  for (let index = Math.floor(rows.length / 2) - 1; index >= 0; index--) {
    siftDown(index, rows[index]!);
  }
  // If a caller rejects many candidates, finish with the engine's full-array sort.
  const remaining = rows.length - Math.ceil(rows.length / 8);
  while (rows.length > remaining) {
    const first = rows[0]!;
    const last = rows.pop()!;
    if (rows.length > 0) siftDown(0, last);
    yield first.item;
  }
  for (const row of rows.sort(compare)) yield row.item;
}

export { CursorError };

export function compareValues(left: CursorSortValue, right: CursorSortValue): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return -1;
  }
  if (right === null) {
    return 1;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  return String(left).localeCompare(String(right));
}
