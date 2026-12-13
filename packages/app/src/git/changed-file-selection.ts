/** Only the previously selected row and the newly selected row observe a change. */
export function createChangedFileSelection() {
  let selected: string | null = null;
  const listeners = new Map<string, Set<() => void>>();
  return {
    isSelected: (path: string) => selected === path,
    select(path: string) {
      if (selected === path) return;
      const previous = selected;
      selected = path;
      if (previous !== null) {
        for (const listener of listeners.get(previous) ?? []) listener();
      }
      for (const listener of listeners.get(path) ?? []) listener();
    },
    subscribe(path: string, listener: () => void) {
      const bucket = listeners.get(path) ?? new Set();
      bucket.add(listener);
      listeners.set(path, bucket);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) listeners.delete(path);
      };
    },
  };
}
