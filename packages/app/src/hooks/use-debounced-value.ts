import { useEffect, useState } from "react";

/**
 * Trails `value` by `delayMs`, so a value that drives a request settles before
 * it is sent. The current value stays the caller's — this only decides when the
 * expensive consumer gets to see it. A zero delay applies the value synchronously.
 */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    if (delayMs === 0) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);

  return delayMs === 0 ? value : debounced;
}

/**
 * Trails a trimmed search query by `delayMs` when non-empty, and clears immediately when
 * `trimmed` becomes empty so backspacing to "" never leaves a stale query pending.
 */
export function useDebouncedSearchQuery(trimmed: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) {
      setDebounced("");
      return;
    }
    const timer = setTimeout(() => setDebounced(trimmed), delayMs);
    return () => clearTimeout(timer);
  }, [trimmed, delayMs]);

  return trimmed ? debounced : "";
}
