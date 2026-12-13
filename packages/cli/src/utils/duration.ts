/**
 * Parse duration string to milliseconds.
 * Supports formats like: 5m, 30s, 1h, 2h30m, 1d, 90, etc.
 * If no unit is specified, assumes seconds.
 */
export function parseDuration(input: string): number {
  const trimmed = input.trim();

  // If it's just a number, treat as seconds
  if (/^\d+$/.test(trimmed)) {
    const totalMs = Number(trimmed) * 1000;
    if (!Number.isSafeInteger(totalMs) || totalMs <= 0) {
      throw new Error(
        `Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m, 1d`,
      );
    }
    return totalMs;
  }

  if (!/^(?:\d+[smhd])+$/.test(trimmed)) {
    throw new Error(`Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m, 1d`);
  }

  // Parse duration with units
  const multipliers: Record<string, number> = {
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  let totalMs = 0;
  const regex = /(\d+)([smhd])/g;
  let match;

  while ((match = regex.exec(trimmed)) !== null) {
    totalMs += Number(match[1]) * multipliers[match[2]!]!;
    if (!Number.isSafeInteger(totalMs)) {
      throw new Error(
        `Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m, 1d`,
      );
    }
  }

  if (totalMs <= 0) {
    throw new Error(`Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m, 1d`);
  }

  return totalMs;
}
