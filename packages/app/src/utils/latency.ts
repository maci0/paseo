export function formatLatency(latencyMs: number): string {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) {
    return "\u2014";
  }
  if (latencyMs < 1) {
    return `${Math.round(latencyMs * 1000)}\u00b5s`;
  }

  if (latencyMs < 1000) {
    const roundedMs = Math.round(latencyMs);
    // 999.5ms rounds to 1000ms; show it in the next unit instead.
    if (roundedMs >= 1000) {
      return "1s";
    }
    return `${roundedMs}ms`;
  }

  const seconds = latencyMs / 1000;
  const roundedSeconds = Math.round(seconds * 10) / 10;
  return Number.isInteger(roundedSeconds) ? `${roundedSeconds}s` : `${roundedSeconds.toFixed(1)}s`;
}
