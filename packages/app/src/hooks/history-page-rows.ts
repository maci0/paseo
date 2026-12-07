export interface IndexedRows<Row> {
  length: number;
  getRow: (index: number) => Row;
}

/** Concatenate sorted page ranges by index. Overlapping host pages still need a stable sort. */
export function indexSortedHistoryPages<Row>(
  pages: readonly ArrayLike<Row>[],
  compare: (a: Row, b: Row) => number,
): IndexedRows<Row> {
  const segments: { page: ArrayLike<Row>; end: number }[] = [];
  let length = 0;
  for (const page of pages) {
    if (!page.length) continue;
    const previous = segments.at(-1)?.page;
    if (previous && compare(previous[previous.length - 1], page[0]) > 0) {
      const rows: Row[] = [];
      for (const input of pages) {
        for (let index = 0; index < input.length; index++) rows.push(input[index]);
      }
      rows.sort(compare);
      return { length: rows.length, getRow: (index) => rows[index] };
    }
    length += page.length;
    segments.push({ page, end: length });
  }

  return {
    length,
    getRow(index) {
      let low = 0;
      let high = segments.length - 1;
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2);
        if (segments[mid].end <= index) low = mid + 1;
        else high = mid;
      }
      const { page, end } = segments[low];
      return page[index - (end - page.length)];
    },
  };
}
