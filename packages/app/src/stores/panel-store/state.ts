import type { StorageValue } from "zustand/middleware";
import { z } from "zod";
import { PanelPathCatalog } from "./path-catalog";
import { cacheWriteValidation } from "../../storage/cache-write-validation";

export type MobilePanelView = "agent" | "agent-list" | "file-explorer";

export interface MobilePanelSelection {
  target: MobilePanelView;
  revision: number;
  /** True when motion must snap immediately without animating (e.g. uncoordinated back or layout drop). */
  immediate?: boolean;
  closingWorkspaceSidebar?: boolean;
}

export interface DesktopSidebarState {
  agentListOpen: boolean;
  focusModeEnabled: boolean;
}

export type SortOption = "name" | "modified" | "size";

export const PANEL_STATE_VERSION = 17;
export const DEFAULT_SIDEBAR_WIDTH = 320;
export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 600;

export const DEFAULT_TREE_RAIL_WIDTH = 260;
export const MIN_TREE_RAIL_WIDTH = 180;
export const MAX_TREE_RAIL_WIDTH = 600;

export interface PanelLayoutInput {
  isCompact: boolean;
}

export type LeftSidebarPresentation = "overlay" | "dock" | "hidden";

export interface PanelCoreState {
  mobilePanel: MobilePanelSelection;
  desktop: DesktopSidebarState;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

export function clampSidebarWidth(width: number): number {
  return clampNumber(width, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
}

export function clampTreeRailWidth(width: number): number {
  return clampNumber(width, MIN_TREE_RAIL_WIDTH, MAX_TREE_RAIL_WIDTH);
}

// Keep the old pane inactive until the drawer reaches the center anchor. Reactivating
// its header and composer during the slide can pause Fabric animation commits.
export function selectPresentedMobilePanel(
  state: Pick<PanelCoreState, "mobilePanel">,
): MobilePanelView {
  return state.mobilePanel.closingWorkspaceSidebar ? "agent-list" : state.mobilePanel.target;
}
export function selectIsAgentListOpen(state: PanelCoreState, input: PanelLayoutInput): boolean {
  return input.isCompact
    ? selectPresentedMobilePanel(state) === "agent-list"
    : state.desktop.agentListOpen;
}

/**
 * The overlay explorer exists only on compact layouts. Wider layouts render the
 * explorer as workspace tabs — see `@/workspace-tabs/explorer-surface`.
 */
export function selectIsCompactFileExplorerOpen(state: PanelCoreState): boolean {
  return state.mobilePanel.target === "file-explorer";
}

export function setMobilePanelTarget(
  selection: MobilePanelSelection,
  target: MobilePanelView,
  options?: { immediate?: boolean },
): MobilePanelSelection {
  const immediate = options?.immediate ?? false;
  if (selection.target === target && !immediate) {
    return selection;
  }
  return {
    target,
    revision: selection.revision + 1,
    ...(immediate ? { immediate: true } : {}),
  };
}

/**
 * Only an overlay sidebar holds `agent-list`. A docked or hidden sidebar drops it, so
 * a stale target cannot resurface the overlay on the next collapse. Always invalidate in-flight
 * gestures, even when an opening swipe has not committed `agent-list` yet.
 */
export function dropOverlayAgentList(selection: MobilePanelSelection): MobilePanelSelection {
  return {
    target: selection.target === "agent-list" ? "agent" : selection.target,
    revision: selection.revision + 1,
    immediate: true,
  };
}

/**
 * Reconciles transient overlay targets against the solved shell placements in one atomic update.
 * Drops any overlay target whose region no longer presents as an overlay,
 * and bumps revision with `immediate: true` when leading loses overlay
 * eligibility so in-flight opening gestures are invalidated immediately.
 */
export function reconcileOverlayTarget(
  selection: MobilePanelSelection,
  input: {
    allowLeading: boolean;
    allowTrailing: boolean;
    invalidateLeadingGesture: boolean;
  },
): MobilePanelSelection {
  const dropLeading = !input.allowLeading && selection.target === "agent-list";
  const dropTrailing = !input.allowTrailing && selection.target === "file-explorer";
  const nextTarget: MobilePanelView = dropLeading || dropTrailing ? "agent" : selection.target;
  const mustInvalidate = input.invalidateLeadingGesture && !input.allowLeading;
  if (nextTarget === selection.target && !mustInvalidate) {
    return selection;
  }
  return {
    target: nextTarget,
    revision: selection.revision + 1,
    immediate: true,
  };
}

const ExplorerTabSchema = z.enum(["changes", "files", "pr"]);
const DesktopSidebarStorageSchema = z.strictObject({
  agentListOpen: z.boolean().optional(),
  focusModeEnabled: z.boolean().optional(),
  zoomed: z.boolean().optional(),
  focused: z.boolean().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar.
  // The schema is strict and a parse failure drops the whole entry, so removing
  // this key outright would wipe every upgrading user's panel state.
  fileExplorerOpen: z.boolean().optional(),
});

export const PanelPersistedStateSchema = z.strictObject({
  mobileView: z.enum(["agent", "agent-list", "file-explorer"]).optional(),
  mobilePanel: z
    .strictObject({
      target: z.enum(["agent", "agent-list", "file-explorer"]),
      revision: z.number().int().nonnegative(),
    })
    .optional(),
  desktop: DesktopSidebarStorageSchema.optional(),
  explorerTab: ExplorerTabSchema.optional(),
  explorerTabByCheckout: z.record(z.string(), ExplorerTabSchema).optional(),
  expandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  // Accepted only so migration can discard the former per-file diff expansion state.
  diffExpandedPathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  diffCollapsedFoldersByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  collapsedFilePathsByWorkspace: z.record(z.string(), z.array(z.string())).optional(),
  sidebarWidth: z.number().optional(),
  // Accepted only so migration can discard the former docked explorer sidebar width.
  explorerWidth: z.number().optional(),
  explorerSortOption: z.enum(["name", "modified", "size"]).optional(),
  explorerShowHiddenFiles: z.boolean().optional(),
  explorerFilesSplitRatio: z.number().optional(),
  treeRailWidth: z.number().optional(),
  fileTreeVisible: z.boolean().optional(),
});

export function updatePanelPathCatalog(
  catalog: Record<string, string[]>,
  workspaceKey: string,
  paths: string[],
): Record<string, string[]> | undefined {
  const previous = catalog[workspaceKey];
  if (
    previous === paths ||
    (previous?.length === paths.length && paths.every((path, index) => path === previous[index]))
  ) {
    return undefined;
  }
  return { ...catalog, [workspaceKey]: paths };
}

export function createPanelWriteSchema(accepted?: WeakMap<object, Record<string, string[]>>) {
  const paths = cacheWriteValidation(z.array(z.string()));
  const pathsByWorkspace = cacheWriteValidation(z.record(z.string(), paths), accepted).optional();
  return PanelPersistedStateSchema.extend({
    expandedPathsByWorkspace: pathsByWorkspace,
    diffCollapsedFoldersByWorkspace: pathsByWorkspace,
    collapsedFilePathsByWorkspace: pathsByWorkspace,
  });
}

export function createPanelPersistenceSchemas() {
  const accepted = new WeakMap<object, Record<string, string[]>>();
  const readSchema = PanelPersistedStateSchema.transform((state) => {
    if (state.expandedPathsByWorkspace)
      accepted.set(state.expandedPathsByWorkspace, state.expandedPathsByWorkspace);
    if (state.diffCollapsedFoldersByWorkspace)
      accepted.set(state.diffCollapsedFoldersByWorkspace, state.diffCollapsedFoldersByWorkspace);
    if (state.collapsedFilePathsByWorkspace)
      accepted.set(state.collapsedFilePathsByWorkspace, state.collapsedFilePathsByWorkspace);
    return state;
  });
  return { readSchema, writeSchema: createPanelWriteSchema(accepted) };
}

export function createBucketedPanelPersistenceSchemas() {
  const { readSchema, writeSchema } = createPanelPersistenceSchemas();
  const catalog = z.custom<PanelPathCatalog>(
    (paths) => paths instanceof PanelPathCatalog && paths.fragments() !== null,
  );
  const paths = z.union([catalog, writeSchema.shape.expandedPathsByWorkspace]);
  const restoredCatalog = z
    .custom<PanelPathCatalog>((value) => value instanceof PanelPathCatalog)
    .optional();
  const restored = PanelPersistedStateSchema.extend({
    expandedPathsByWorkspace: restoredCatalog,
    diffCollapsedFoldersByWorkspace: restoredCatalog,
    collapsedFilePathsByWorkspace: restoredCatalog,
  });
  return {
    readSchema: z.union([readSchema, restored]),
    writeSchema: writeSchema.extend({
      expandedPathsByWorkspace: paths,
      diffCollapsedFoldersByWorkspace: paths,
      collapsedFilePathsByWorkspace: paths,
    }),
  };
}

export type WritablePanelState = z.infer<
  ReturnType<typeof createBucketedPanelPersistenceSchemas>["writeSchema"]
>;

export function createPanelSerializer() {
  const encoded = new WeakMap<Record<string, string[]>, string>();

  function encodePaths(
    key: string,
    paths: Record<string, string[]> | PanelPathCatalog | undefined,
  ) {
    if (paths === undefined) return "";
    if (paths instanceof PanelPathCatalog) return `,"${key}":${paths.encode()}`;
    let json = encoded.get(paths);
    if (json === undefined) {
      json = JSON.stringify(paths);
      encoded.set(paths, json);
    }
    return `,"${key}":${json}`;
  }

  return ({ state, version }: StorageValue<WritablePanelState>) => {
    const {
      expandedPathsByWorkspace,
      diffCollapsedFoldersByWorkspace,
      collapsedFilePathsByWorkspace,
      ...metadata
    } = state;
    const rest = JSON.stringify(metadata).slice(1, -1);
    const paths =
      encodePaths("expandedPathsByWorkspace", expandedPathsByWorkspace) +
      encodePaths("diffCollapsedFoldersByWorkspace", diffCollapsedFoldersByWorkspace) +
      encodePaths("collapsedFilePathsByWorkspace", collapsedFilePathsByWorkspace);
    const versionField = version === undefined ? "" : `,"version":${version}`;
    return `{"state":{${rest}${rest ? paths : paths.slice(1)}}${versionField}}`;
  };
}

type MigratablePanelState = z.infer<typeof PanelPersistedStateSchema>;

function migratePanelDesktopFocusMode(state: MigratablePanelState): void {
  const desktop = state.desktop;
  if (!desktop) {
    return;
  }
  if ("zoomed" in desktop) {
    desktop.focusModeEnabled = desktop.zoomed;
    delete desktop.zoomed;
  }
  if ("focused" in desktop) {
    desktop.focusModeEnabled = desktop.focused;
    delete desktop.focused;
  }
  if (typeof desktop.focusModeEnabled !== "boolean") {
    desktop.focusModeEnabled = false;
  }
}

// v16 narrowed the rail. Existing installs almost all carry the old 320 default,
// so the reset is what makes the narrower rail visible to anyone but a new user.
function migrateTreeRailWidth(state: MigratablePanelState, version: number): void {
  if (version < 16 || typeof state.treeRailWidth !== "number") {
    delete state.explorerFilesSplitRatio;
    state.treeRailWidth = DEFAULT_TREE_RAIL_WIDTH;
    return;
  }
  state.treeRailWidth = clampTreeRailWidth(state.treeRailWidth);
}

export function migratePanelState(persistedState: unknown, version: number): MigratablePanelState {
  const result = PanelPersistedStateSchema.safeParse(persistedState);
  const state: MigratablePanelState = result.success ? result.data : {};

  // The docked explorer sidebar is gone; wider layouts render the explorer as
  // workspace tabs. Left behind, `fileExplorerOpen` kept drawing a sidebar that
  // nothing could close.
  delete state.explorerWidth;
  if (state.desktop) {
    delete state.desktop.fileExplorerOpen;
  }
  delete state.explorerTab;
  delete state.explorerTabByCheckout;
  if (version < 8) {
    migratePanelDesktopFocusMode(state);
  }
  if (version < 6 || typeof state.sidebarWidth !== "number") {
    state.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  }
  if (
    version < 9 ||
    typeof state.expandedPathsByWorkspace !== "object" ||
    !state.expandedPathsByWorkspace
  ) {
    state.expandedPathsByWorkspace = {};
  }
  delete state.diffExpandedPathsByWorkspace;
  if (
    version < 12 ||
    typeof state.diffCollapsedFoldersByWorkspace !== "object" ||
    !state.diffCollapsedFoldersByWorkspace
  ) {
    state.diffCollapsedFoldersByWorkspace = {};
  }
  if (
    typeof state.collapsedFilePathsByWorkspace !== "object" ||
    !state.collapsedFilePathsByWorkspace
  ) {
    state.collapsedFilePathsByWorkspace = {};
  }
  if (typeof state.explorerShowHiddenFiles !== "boolean") {
    state.explorerShowHiddenFiles = true;
  }
  migrateTreeRailWidth(state, version);
  if (typeof state.fileTreeVisible !== "boolean") {
    state.fileTreeVisible = true;
  }
  if (version < 12) {
    // Compact panel position is transient UI state. Cold starts always begin
    // at content, regardless of what an older version persisted.
    delete state.mobileView;
    delete state.mobilePanel;
  }

  return state;
}
