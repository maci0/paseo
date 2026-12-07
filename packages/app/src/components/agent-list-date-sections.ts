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
