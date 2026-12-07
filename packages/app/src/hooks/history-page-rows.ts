export interface IndexedRows<Row> {
  length: number;
  getRow: (index: number) => Row;
}

interface HistoryPageRange<Row> {
  firstPage: number;
  lastPage: number;
  newest: Row;
  oldest: Row;
  end: number;
}

/** Index ordered pages directly and sort only contiguous runs with overlapping activity ranges. */
export function indexSortedHistoryPages<Row>(
  pages: readonly ArrayLike<Row>[],
  compare: (a: Row, b: Row) => number,
): IndexedRows<Row> {
  const ranges: HistoryPageRange<Row>[] = [];
  let length = 0;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex];
    if (page.length === 0) continue;
    length += page.length;
    let firstPage = pageIndex;
    let newest = page[0];
    let oldest = page[page.length - 1];
    let previous = ranges.at(-1);
    while (previous && compare(previous.oldest, newest) > 0) {
      firstPage = previous.firstPage;
      if (compare(previous.newest, newest) < 0) newest = previous.newest;
      if (compare(previous.oldest, oldest) > 0) oldest = previous.oldest;
      ranges.pop();
      previous = ranges.at(-1);
    }
    ranges.push({ firstPage, lastPage: pageIndex, newest, oldest, end: length });
  }

  const segments = ranges.map(({ firstPage, lastPage, end }) => {
    if (firstPage === lastPage) return { page: pages[firstPage], end };
    const rows: Row[] = [];
    for (let pageIndex = firstPage; pageIndex <= lastPage; pageIndex++) {
      const page = pages[pageIndex];
      for (let index = 0; index < page.length; index++) rows.push(page[index]);
    }
    return { page: rows.sort(compare), end };
  });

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
