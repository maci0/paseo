import type { AgentFileExplorerState, ExplorerDirectory } from "@/stores/session-store";
import type { WorkspaceExplorerCache } from "./workspace-cache";

export const DIRECTORY_LISTING_INVALIDATED = Symbol("directory-listing-invalidated");
export type DirectoryListingResult =
  | ExplorerDirectory
  | null
  | typeof DIRECTORY_LISTING_INVALIDATED;

const REFRESH_CONCURRENCY = 8;
const REFRESH_PUBLISH_INTERVAL_MS = 16;

type UpdateExplorerState = (
  update: (state: AgentFileExplorerState) => AgentFileExplorerState,
) => AgentFileExplorerState | null;

function createExplorerState(): AgentFileExplorerState {
  return {
    listingGeneration: 0,
    directories: new Map(),
    isLoading: false,
    lastError: null,
    pendingRequest: null,
    currentPath: ".",
    history: ["."],
    lastVisitedPath: ".",
    selectedEntryPath: null,
  };
}

export function updateExplorerWorkspaceEntry(
  workspaces: WorkspaceExplorerCache,
  key: string,
  update: (state: AgentFileExplorerState) => AgentFileExplorerState,
): WorkspaceExplorerCache {
  const current = workspaces.get(key);
  const next = update(current ?? createExplorerState());
  return next === current ? workspaces : workspaces.with(key, next);
}

function reuseUnchangedListing(
  previous: ExplorerDirectory | undefined,
  listing: ExplorerDirectory,
): ExplorerDirectory {
  if (previous === listing) return listing;
  if (
    !previous ||
    previous.path !== listing.path ||
    previous.hasHiddenEntries !== listing.hasHiddenEntries ||
    previous.sort?.by !== listing.sort?.by ||
    previous.sort?.locale !== listing.sort?.locale ||
    previous.entries.length !== listing.entries.length
  )
    return listing;
  for (let index = 0; index < listing.entries.length; index++) {
    const before = previous.entries[index]!;
    const after = listing.entries[index]!;
    if (
      before !== after &&
      (before.name !== after.name ||
        before.path !== after.path ||
        before.kind !== after.kind ||
        before.size !== after.size ||
        before.modifiedAt !== after.modifiedAt)
    )
      return listing;
  }
  return previous;
}

export async function reloadExplorerDirectoryBatch({
  paths,
  getState,
  updateState,
  listDirectory,
  fallbackError,
}: {
  paths: readonly string[];
  getState: () => AgentFileExplorerState | undefined;
  updateState: UpdateExplorerState;
  listDirectory: (path: string) => Promise<ExplorerDirectory>;
  fallbackError: string;
}): Promise<void> {
  const initial = getState();
  if (!initial || paths.length === 0) return;
  const generation = initial.listingGeneration;
  const initialDirectories = initial.directories;
  const loaded = new Map<string, ExplorerDirectory>();
  const published = new Map<string, ExplorerDirectory>();
  let lastError: string | null = null;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, paths.length) }, load));
  publish();

  function publish() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!dirty || getState()?.listingGeneration !== generation) return;
    dirty = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) return state;
      let directories = state.directories;
      for (const [path, listing] of loaded) {
        const previous = published.get(path) ?? initialDirectories.get(path);
        if (listing !== previous && state.directories.get(path) === previous) {
          if (directories === state.directories) directories = new Map(directories);
          directories.set(path, listing);
          published.set(path, listing);
        }
      }
      if (directories === state.directories && lastError === state.lastError) return state;
      return { ...state, directories, lastError };
    });
    loaded.clear();
  }

  async function load() {
    while (next < paths.length && getState()?.listingGeneration === generation) {
      const path = paths[next++]!;
      try {
        const listing = await listDirectory(path);
        if (getState()?.listingGeneration !== generation) return;
        const previous = published.get(listing.path) ?? initialDirectories.get(listing.path);
        loaded.set(listing.path, reuseUnchangedListing(previous, listing));
        lastError = null;
      } catch (error) {
        lastError = error instanceof Error ? error.message : fallbackError;
      }
      if (getState()?.listingGeneration !== generation) return;
      dirty = true;
      timer ??= setTimeout(publish, REFRESH_PUBLISH_INTERVAL_MS);
    }
  }
}

function pushHistory(history: string[], path: string): string[] {
  const normalizedHistory = history.length === 0 ? ["."] : history;
  return normalizedHistory.at(-1) === path ? normalizedHistory : [...normalizedHistory, path];
}

export async function loadExplorerDirectory({
  path,
  options,
  updateState,
  listDirectory,
  fallbackError,
}: {
  path: string;
  options?: { recordHistory?: boolean; setCurrentPath?: boolean };
  updateState: UpdateExplorerState;
  listDirectory: () => Promise<ExplorerDirectory>;
  fallbackError: string;
}): Promise<DirectoryListingResult> {
  const shouldSetCurrentPath = options?.setCurrentPath ?? true;
  const shouldRecordHistory = options?.recordHistory ?? shouldSetCurrentPath;
  const initial = updateState((state) => ({
    ...state,
    isLoading: true,
    lastError: null,
    pendingRequest: { path, mode: "list" },
    ...(shouldSetCurrentPath
      ? {
          currentPath: path,
          history: shouldRecordHistory ? pushHistory(state.history, path) : state.history,
          lastVisitedPath: path,
        }
      : {}),
  }));
  if (!initial) return null;
  const generation = initial.listingGeneration;
  try {
    let directory = await listDirectory();
    let accepted = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) return state;
      accepted = true;
      const previous = state.directories.get(directory.path);
      const reused = reuseUnchangedListing(previous, directory);
      // Keep the reply identity so an older batch cannot overwrite this individual result.
      if (reused !== directory) directory = { ...directory, entries: reused.entries };
      const directories = new Map(state.directories);
      directories.set(directory.path, directory);
      return { ...state, directories, isLoading: false, lastError: null, pendingRequest: null };
    });
    return accepted ? directory : DIRECTORY_LISTING_INVALIDATED;
  } catch (error) {
    let invalidated = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) {
        invalidated = true;
        return state;
      }
      return {
        ...state,
        isLoading: false,
        lastError: error instanceof Error ? error.message : fallbackError,
        pendingRequest: null,
      };
    });
    return invalidated ? DIRECTORY_LISTING_INVALIDATED : null;
  }
}

/** Refresh invalidates earlier replies as well as listings of collapsed folders. */
export function invalidateExplorerDirectoryListings(
  updateState: UpdateExplorerState,
  retainedPaths: readonly string[],
): void {
  updateState((state) => {
    const directories = new Map<string, ExplorerDirectory>();
    if (retainedPaths.length <= state.directories.size) {
      for (const path of retainedPaths) {
        const listing = state.directories.get(path);
        if (listing) directories.set(path, listing);
      }
    } else {
      const retained = new Set(retainedPaths);
      for (const [path, listing] of state.directories) {
        if (retained.has(path)) directories.set(path, listing);
      }
    }
    return {
      ...state,
      listingGeneration: state.listingGeneration + 1,
      directories: directories.size === state.directories.size ? state.directories : directories,
      isLoading: false,
      pendingRequest: null,
      lastError: null,
    };
  });
}
