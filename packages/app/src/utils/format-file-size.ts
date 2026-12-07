const BINARY_UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

export function formatFileSize(size: number): string {
  // Sizes come from filesystem stats: non-finite or negative values are missing data, not a size.
  if (!Number.isFinite(size) || size < 0) {
    return "—";
  }
  const bytes = Math.floor(size);
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  let value = bytes;
  let unit = 0;
  // Advance while the one-decimal display would reach 1024.0 of the current unit.
  while (unit < BINARY_UNITS.length - 1 && Math.round((value / 1024) * 10) / 10 >= 1024) {
    value /= 1024;
    unit += 1;
  }
  value /= 1024;
  unit += 1;
  return `${value.toFixed(1)} ${BINARY_UNITS[unit]}`;
}
