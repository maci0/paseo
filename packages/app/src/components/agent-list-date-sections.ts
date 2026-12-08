import type { IndexedRows } from "@/hooks/history-page-rows";

const DAY_MS = 24 * 60 * 60 * 1000;

export const DATE_SECTION_ORDER = ["today", "yesterday", "thisWeek", "thisMonth", "older"] as const;
export type DateSectionKey = (typeof DATE_SECTION_ORDER)[number];

/** Convert a rolling cutoff into the first local calendar day that qualifies. */
function firstDay(timestamp: number, inclusive: boolean): number {
  const cutoff = new Date(timestamp);
  const year = cutoff.getFullYear();
  const month = cutoff.getMonth();
  const day = cutoff.getDate();
  const start = new Date(year, month, day).getTime();
  if (start > timestamp || (inclusive && start === timestamp)) return start;
  return new Date(year, month, day + 1).getTime();
}

export function createDateSectionClassifier(now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = firstDay(today - DAY_MS, true);
  // floor(elapsedDays) <= 7 or 30 is equivalent to elapsed time < 8 or 31 days.
  const week = firstDay(today - 8 * DAY_MS, false);
  const month = firstDay(today - 31 * DAY_MS, false);

  return (lastActivityAt: Date): DateSectionKey => {
    const time = lastActivityAt.getTime();
    if (time >= today) return "today";
    if (time >= yesterday) return "yesterday";
    if (time >= week) return "thisWeek";
    if (time >= month) return "thisMonth";
    return "older";
  };
}

interface HistoryDateHeader {
  section: DateSectionKey;
}

interface HistoryDateSection {
  start: number;
  end: number;
  header: HistoryDateHeader;
}

interface DatedHistoryRow {
  lastActivityAt: Date;
}

interface HistoryDateRows<Row extends DatedHistoryRow> {
  rows: IndexedRows<Row>;
  sections: HistoryDateSection[];
  length: number;
}

/** History already ranks rows newest first. Find section boundaries without walking those rows. */
export function indexHistoryDateRows<Row extends DatedHistoryRow>(
  rows: IndexedRows<Row>,
  now?: Date,
): HistoryDateRows<Row> {
  const classify = createDateSectionClassifier(now);
  const sections: HistoryDateSection[] = [];
  if (rows.length === 0) return { rows, sections, length: 0 };
  const first = classify(rows.getRow(0).lastActivityAt);
  if (first === "older" || rows.length === 1) {
    sections.push({ start: 0, end: rows.length, header: { section: first } });
    return { rows, sections, length: rows.length + 1 };
  }
  const last = classify(rows.getRow(rows.length - 1).lastActivityAt);
  const lastSectionIndex = DATE_SECTION_ORDER.indexOf(last);
  let start = 0;
  for (
    let sectionIndex = DATE_SECTION_ORDER.indexOf(first);
    sectionIndex <= lastSectionIndex;
    sectionIndex++
  ) {
    const section = DATE_SECTION_ORDER[sectionIndex];
    let end = rows.length;
    if (sectionIndex < lastSectionIndex) {
      let low = start;
      while (low < end) {
        const middle = low + Math.floor((end - low) / 2);
        if (classify(rows.getRow(middle).lastActivityAt) === section) low = middle + 1;
        else end = middle;
      }
    }
    if (end > start) sections.push({ start, end, header: { section } });
    start = end;
  }
  return { rows, sections, length: rows.length + sections.length };
}

export function getHistoryDateRow<Row extends DatedHistoryRow>(
  data: HistoryDateRows<Row>,
  index: number,
): Row | HistoryDateHeader {
  let offset = index;
  for (const { start, end, header } of data.sections) {
    if (offset === 0) return header;
    const count = end - start;
    if (offset <= count) return data.rows.getRow(start + offset - 1);
    offset -= count + 1;
  }
  throw new RangeError(`History row index out of range: ${index}`);
}
