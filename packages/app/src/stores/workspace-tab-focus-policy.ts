/**
 * Per-pane tab focus recency, ordered most-recently-focused first.
 * Kept in memory rather than persisted so strict layout storage stays unchanged.
 */
export type PaneTabFocusHistory = Record<string, readonly string[]>;

/**
 * Why a pane is losing its currently focused tab:
 * - "close": closing a tab in a pane that keeps other tabs stays inside that pane: it returns
 *   to the tab's same-pane parent, otherwise steps to the adjacent neighbor (right, then left).
 *   Another pane's selection and the focused pane never change, so a user working in one split
 *   is not pulled into a sibling split by closing a tab beside it.
 * - "close-last-tab": the pane has nothing left to select, so browser-style close returns to
 *   the tab's parent wherever it is still open.
 * - "relocate": split or move keeps the user's working context visible in the source pane
 *   by returning to the most recently focused remaining tab in that pane, then a same-pane
 *   parent tab (for example immediately after reload), then the adjacent neighbor.
 */
export type TabDepartureReason = "close" | "close-last-tab" | "relocate";

export interface PaneFocusSnapshot {
  id: string;
  tabIds: readonly string[];
  focusedTabId: string | null;
}

export interface TabDepartureContext {
  pane: PaneFocusSnapshot;
  departingTabId: string;
  openTabIds?: Pick<ReadonlySet<string>, "has">;
  parentTabIdByTabId?: Record<string, string>;
  paneFocusHistory?: PaneTabFocusHistory;
}

type TabSuccessorRule = (context: TabDepartureContext) => string | null;

function isRemainingInSourcePane(context: TabDepartureContext, tabId: string | null): boolean {
  return Boolean(
    tabId && tabId !== context.departingTabId && hasPaneTab(context.pane.tabIds, tabId),
  );
}

const mostRecentlyFocusedInSourcePane: TabSuccessorRule = (context) => {
  const recent = context.paneFocusHistory?.[context.pane.id];
  return recent?.find((tabId) => isRemainingInSourcePane(context, tabId)) ?? null;
};

const openParentTabAnywhere: TabSuccessorRule = (context) => {
  const parentTabId = context.parentTabIdByTabId?.[context.departingTabId] ?? null;
  return parentTabId &&
    parentTabId !== context.departingTabId &&
    context.openTabIds?.has(parentTabId)
    ? parentTabId
    : null;
};

const parentTabInSourcePane: TabSuccessorRule = (context) => {
  const parentTabId = context.parentTabIdByTabId?.[context.departingTabId] ?? null;
  return isRemainingInSourcePane(context, parentTabId) ? parentTabId : null;
};

const adjacentNeighborInSourcePane: TabSuccessorRule = (context) => {
  const tabIndex = findPaneTabIndex(context.pane.tabIds, context.departingTabId);
  if (tabIndex < 0) {
    return null;
  }
  return (
    context.pane.tabIds[tabIndex + 1] ??
    (tabIndex > 0 ? context.pane.tabIds[tabIndex - 1] : null) ??
    null
  );
};

export const TAB_DEPARTURE_POLICIES: Record<TabDepartureReason, readonly TabSuccessorRule[]> = {
  close: [parentTabInSourcePane, adjacentNeighborInSourcePane],
  "close-last-tab": [openParentTabAnywhere],
  relocate: [mostRecentlyFocusedInSourcePane, parentTabInSourcePane, adjacentNeighborInSourcePane],
};

export function resolveTabDepartureSuccessor(
  reason: TabDepartureReason,
  context: TabDepartureContext,
): string | null {
  if (context.pane.focusedTabId !== context.departingTabId) {
    return null;
  }
  for (const rule of TAB_DEPARTURE_POLICIES[reason]) {
    const candidate = rule(context);
    if (candidate) {
      return candidate;
    }
  }
  return null;
}

function mapRenamedTabId(
  tabId: string | null | undefined,
  renamedTab: { from: string; to: string } | null | undefined,
): string | null {
  if (!tabId) {
    return null;
  }
  return renamedTab && tabId === renamedTab.from ? renamedTab.to : tabId;
}

// Focus preserves the immutable tab ID array, so membership can be shared across clicks.
const tabMembership = new WeakMap<readonly string[], ReadonlySet<string>>();
const checkedTabMembership = new WeakMap<readonly string[], Map<string, boolean>>();
const lastMissingPaneTab = new WeakMap<readonly string[], string>();
const checkedTabPositions = new WeakMap<readonly string[], Map<string, number>>();
const MAX_CHECKED_POSITIONS = 32;

function rememberTabPosition(tabIds: readonly string[], tabId: string, index: number) {
  if (index < 0 || tabIds.length <= 256) return;
  let positions = checkedTabPositions.get(tabIds);
  if (!positions) {
    positions = new Map();
    checkedTabPositions.set(tabIds, positions);
  }
  if (positions.size >= MAX_CHECKED_POSITIONS) {
    const oldest = positions.keys().next().value;
    if (oldest !== undefined) positions.delete(oldest);
  }
  positions.set(tabId, index);
}

export function findPaneTabIndex(tabIds: readonly string[], tabId: string): number {
  const previous = checkedTabPositions.get(tabIds)?.get(tabId);
  if (previous !== undefined) return previous;
  const index = tabIds.indexOf(tabId);
  rememberTabPosition(tabIds, tabId, index);
  return index;
}

export function hasPaneTab(tabIds: readonly string[], tabId: string): boolean {
  const complete = tabMembership.get(tabIds);
  if (complete) return complete.has(tabId);
  const checked = checkedTabMembership.get(tabIds);
  const prior = checked?.get(tabId);
  if (prior !== undefined) return prior;
  if (lastMissingPaneTab.get(tabIds) === tabId) return false;
  const open = findPaneTabIndex(tabIds, tabId) >= 0;
  if (!open && tabIds.length > 256) lastMissingPaneTab.set(tabIds, tabId);
  if (open && checked) checked.set(tabId, true);
  else if (open && tabIds.length > 256) checkedTabMembership.set(tabIds, new Map([[tabId, true]]));
  return open;
}

function findOpenHistoryTabs(tabIds: readonly string[], candidates: readonly string[]) {
  const complete = tabMembership.get(tabIds);
  if (complete) return (tabId: string) => complete.has(tabId);

  const checked = checkedTabMembership.get(tabIds) ?? new Map<string, boolean>();
  const missing = new Set(candidates.filter((tabId) => !checked.has(tabId)));
  if (missing.size > 8) {
    const membership = new Set(tabIds);
    tabMembership.set(tabIds, membership);
    checkedTabMembership.delete(tabIds);
    return (tabId: string) => membership.has(tabId);
  }

  // Sparse first focus avoids allocating a membership index for the whole pane.
  for (const tabId of missing) checked.set(tabId, findPaneTabIndex(tabIds, tabId) >= 0);
  checkedTabMembership.set(tabIds, checked);
  return (tabId: string) => checked.get(tabId) === true;
}

export function syncPaneTabFocusHistory(input: {
  previousHistory: PaneTabFocusHistory | undefined;
  previousPanes: readonly PaneFocusSnapshot[];
  nextPanes: readonly PaneFocusSnapshot[];
  renamedTab?: { from: string; to: string } | null;
}): PaneTabFocusHistory {
  const previous = input.previousHistory ?? {};
  const previousFocusedByPaneId = new Map(
    input.previousPanes.map((pane) => [pane.id, pane.focusedTabId]),
  );
  const next: Record<string, readonly string[]> = {};
  let changed = Object.keys(previous).length !== input.nextPanes.length;

  for (const pane of input.nextPanes) {
    const priorEntries = previous[pane.id] ?? [];
    // Seed from the pane's prior focused tab so the first switch after hydration remembers it.
    const candidates = [
      pane.focusedTabId,
      mapRenamedTabId(previousFocusedByPaneId.get(pane.id), input.renamedTab),
    ];
    for (const entry of priorEntries) candidates.push(mapRenamedTabId(entry, input.renamedTab));
    const uniqueTabIds = [
      ...new Set(candidates.filter((tabId): tabId is string => Boolean(tabId))),
    ];
    const isOpen = findOpenHistoryTabs(pane.tabIds, uniqueTabIds);
    const updated = uniqueTabIds.filter(isOpen);

    if (
      !changed &&
      (priorEntries.length !== updated.length ||
        priorEntries.some((entry, index) => entry !== updated[index]))
    ) {
      changed = true;
    }

    next[pane.id] = updated;
  }

  return changed ? next : previous;
}
