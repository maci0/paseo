export function formatContextPercentage(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(value / 100);
}

export function formatTokenCount(value: number): string {
  // Token counts arrive as plain numbers over the wire; a non-finite or negative
  // value is missing data, not a count, and must not render as "NaN"/"Infinitym".
  if (!Number.isFinite(value) || value < 0) {
    return "0";
  }
  const count = Math.round(value);
  if (count >= 999_500) {
    // 999,500 rounds to 1000k; roll over to the next unit instead.
    return `${Math.round(count / 1_000_000)}m`;
  }
  if (count >= 1_000) {
    return `${Math.round(count / 1_000)}k`;
  }
  return count.toString();
}
