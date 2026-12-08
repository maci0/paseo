export interface IndexedRows<Row> {
  length: number;
  getRow: (index: number) => Row;
}

interface HistoryPageRange<Row> {
  firstPage: number;
  newest: Row;
  oldest: Row;
}

interface HistoryPageSegment<Row> {
  pageIndex: number;
  page: ArrayLike<Row>;
  overlap?: HistoryPageRange<Row>;
  end: number;
}

/** Index ordered pages directly and sort only contiguous runs with overlapping activity ranges. */
export function indexSortedHistoryPages<Row>(
  pages: readonly ArrayLike<Row>[],
  compare: (a: Row, b: Row) => number,
): IndexedRows<Row> & { hasOverlap: boolean } {
  const segments: HistoryPageSegment<Row>[] = [];
  let length = 0;
  let hasOverlap = false;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex];
    if (page.length === 0) continue;
    length += page.length;
    let overlap: HistoryPageRange<Row> | undefined;
    let previous = segments.at(-1);
    while (previous) {
      const newest = overlap ? overlap.newest : page[0];
      const previousOldest = previous.overlap
        ? previous.overlap.oldest
        : previous.page[previous.page.length - 1];
      if (!(compare(previousOldest, newest) > 0)) break;
      const previousNewest = previous.overlap ? previous.overlap.newest : previous.page[0];
      const oldest = overlap ? overlap.oldest : page[page.length - 1];
      overlap = {
        firstPage: previous.overlap?.firstPage ?? previous.pageIndex,
        newest: compare(previousNewest, newest) < 0 ? previousNewest : newest,
        oldest: compare(previousOldest, oldest) > 0 ? previousOldest : oldest,
      };
      segments.pop();
      previous = segments.at(-1);
    }
    if (overlap) hasOverlap = true;
    segments.push({ pageIndex, page, overlap, end: length });
  }

  if (hasOverlap) {
    for (const segment of segments) {
      if (!segment.overlap) continue;
      const rows: Row[] = [];
      for (let pageIndex = segment.overlap.firstPage; pageIndex <= segment.pageIndex; pageIndex++) {
        const page = pages[pageIndex];
        for (let index = 0; index < page.length; index++) rows.push(page[index]);
      }
      segment.page = rows.sort(compare);
      segment.overlap = undefined;
    }
  }

  return {
    length,
    hasOverlap,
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

export function createCachedHistoryPageIndex<Page, Row>(
  getRows: (page: Page) => ArrayLike<Row>,
  compare: (a: Row, b: Row) => number,
): (pages: readonly Page[]) => IndexedRows<Row> {
  const cache = new WeakMap<readonly Page[], IndexedRows<Row>>();
  return (pages) => {
    const cached = cache.get(pages);
    if (cached) return cached;
    const indexed = indexSortedHistoryPages(pages.map(getRows), compare);
    // Keep borrowed rows reusable without retaining sorted row copies after unmount.
    if (!indexed.hasOverlap) cache.set(pages, indexed);
    return indexed;
  };
}
