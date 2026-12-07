export function normalizeProviderReplayTimestamp(value: unknown): string | null {
  if (typeof value === "string") {
    const timestamp = value.trim();
    if (!timestamp || Number.isNaN(Date.parse(timestamp))) {
      return null;
    }
    return timestamp;
  }

  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  // Seconds-since-epoch values reach 1e12 only in year 33658; treat an absolute
  // value >= 1e12 as ms so an exact 1e12 ms timestamp (2001-09-09) is not
  // multiplied into a far-future date, and a negative ms value is not either.
  const timestampMs = Math.abs(value) >= 1_000_000_000_000 ? value : value * 1000;
  // Provider history predates the epoch only through bad data; returning it
  // would sort a corrupt entry ahead of every real message.
  if (timestampMs < 0) {
    return null;
  }
  const date = new Date(timestampMs);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
