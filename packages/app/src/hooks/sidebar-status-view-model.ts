import type { TFunction } from "i18next";
import { STATUS_BUCKET_ORDER } from "@/utils/sidebar-agent-state";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";

export type StatusBucket = SidebarWorkspaceEntry["statusBucket"];

export { STATUS_BUCKET_ORDER };

const STATUS_BUCKET_LABEL_KEYS = {
  needs_input: "sidebar.statusBucket.needsInput",
  failed: "sidebar.statusBucket.failed",
  attention: "sidebar.statusBucket.readyToReview",
  running: "sidebar.statusBucket.working",
  done: "sidebar.statusBucket.done",
} as const satisfies Record<StatusBucket, string>;

export function getStatusBucketLabel(bucket: StatusBucket, t: TFunction): string {
  return t(STATUS_BUCKET_LABEL_KEYS[bucket]);
}

export interface StatusGroup {
  bucket: StatusBucket;
  label: string;
  rows: SidebarWorkspaceEntry[];
}

const compareLocaleStrings = new Intl.Collator().compare;

function buildProjectRankMap(
  projectNamesByViewKey: Map<string, string>,
  workspaces: SidebarWorkspaceEntry[],
): { rankByViewKey: Map<string, number>; emptyRank: number } {
  const uniqueNames = new Set<string>();
  uniqueNames.add("");

  if (projectNamesByViewKey.size <= workspaces.length) {
    for (const name of projectNamesByViewKey.values()) {
      uniqueNames.add(name);
    }
  } else {
    for (let i = 0; i < workspaces.length; i += 1) {
      const name = projectNamesByViewKey.get(workspaces[i]!.projectViewKey);
      if (name !== undefined) {
        uniqueNames.add(name);
      }
    }
  }

  const sortedNames = Array.from(uniqueNames);
  if (sortedNames.length > 1) {
    sortedNames.sort(compareLocaleStrings);
  }

  const rankByName = new Map<string, number>();
  let rank = 0;
  let prev = sortedNames[0]!;
  rankByName.set(prev, 0);
  for (let i = 1; i < sortedNames.length; i += 1) {
    const curr = sortedNames[i]!;
    if (compareLocaleStrings(prev, curr) !== 0) {
      rank += 1;
      prev = curr;
    }
    rankByName.set(curr, rank);
  }

  const emptyRank = rankByName.get("")!;
  const rankByViewKey = new Map<string, number>();

  if (projectNamesByViewKey.size <= workspaces.length) {
    for (const [viewKey, name] of projectNamesByViewKey) {
      rankByViewKey.set(viewKey, rankByName.get(name)!);
    }
  } else {
    for (let i = 0; i < workspaces.length; i += 1) {
      const viewKey = workspaces[i]!.projectViewKey;
      if (!rankByViewKey.has(viewKey)) {
        const name = projectNamesByViewKey.get(viewKey);
        rankByViewKey.set(viewKey, name !== undefined ? rankByName.get(name)! : emptyRank);
      }
    }
  }

  return { rankByViewKey, emptyRank };
}

function sortStatusRows(
  rows: SidebarWorkspaceEntry[],
  projectRankByViewKey: Map<string, number> | null,
  emptyProjectRank: number,
): SidebarWorkspaceEntry[] {
  const len = rows.length;
  const times = new Float64Array(len);
  const indices = new Int32Array(len);

  if (projectRankByViewKey !== null) {
    const projectRanks = new Int32Array(len);
    for (let i = 0; i < len; i += 1) {
      const row = rows[i]!;
      times[i] = row.statusEnteredAt ? row.statusEnteredAt.getTime() : -Infinity;
      projectRanks[i] = projectRankByViewKey.get(row.projectViewKey) ?? emptyProjectRank;
      indices[i] = i;
    }

    indices.sort((a, b) => {
      const aTime = times[a]!;
      const bTime = times[b]!;
      if (aTime !== bTime) {
        return bTime - aTime;
      }

      const projectCmp = projectRanks[a]! - projectRanks[b]!;
      if (projectCmp !== 0) {
        return projectCmp;
      }

      const aRow = rows[a]!;
      const bRow = rows[b]!;
      if (aRow.name !== bRow.name) {
        const nameCmp = compareLocaleStrings(aRow.name, bRow.name);
        if (nameCmp !== 0) return nameCmp;
      }

      if (aRow.workspaceKey !== bRow.workspaceKey) {
        return compareLocaleStrings(aRow.workspaceKey, bRow.workspaceKey);
      }

      return 0;
    });
  } else {
    for (let i = 0; i < len; i += 1) {
      const row = rows[i]!;
      times[i] = row.statusEnteredAt ? row.statusEnteredAt.getTime() : -Infinity;
      indices[i] = i;
    }

    indices.sort((a, b) => {
      const aTime = times[a]!;
      const bTime = times[b]!;
      if (aTime !== bTime) {
        return bTime - aTime;
      }

      const aRow = rows[a]!;
      const bRow = rows[b]!;
      if (aRow.name !== bRow.name) {
        const nameCmp = compareLocaleStrings(aRow.name, bRow.name);
        if (nameCmp !== 0) return nameCmp;
      }

      if (aRow.workspaceKey !== bRow.workspaceKey) {
        return compareLocaleStrings(aRow.workspaceKey, bRow.workspaceKey);
      }

      return 0;
    });
  }

  const sorted: SidebarWorkspaceEntry[] = [];
  for (let i = 0; i < len; i += 1) {
    sorted.push(rows[indices[i]!]!);
  }
  return sorted;
}

export function buildStatusGroups(
  workspaces: SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
  t: TFunction,
): StatusGroup[] {
  if (workspaces.length === 0) return [];

  const bucketRows: Record<StatusBucket, SidebarWorkspaceEntry[]> = {
    needs_input: [],
    failed: [],
    attention: [],
    running: [],
    done: [],
  };

  for (let i = 0; i < workspaces.length; i += 1) {
    const ws = workspaces[i]!;
    bucketRows[ws.statusBucket]?.push(ws);
  }

  let projectRankByViewKey: Map<string, number> | null = null;
  let emptyProjectRank = 0;
  let projectRanksInitialized = false;

  const groups: StatusGroup[] = [];

  for (const bucket of STATUS_BUCKET_ORDER) {
    const rows = bucketRows[bucket];
    if (rows.length === 0) continue;

    let sortedRows = rows;
    if (rows.length > 1) {
      if (!projectRanksInitialized) {
        projectRanksInitialized = true;
        if (projectNamesByViewKey.size > 0) {
          const built = buildProjectRankMap(projectNamesByViewKey, workspaces);
          projectRankByViewKey = built.rankByViewKey;
          emptyProjectRank = built.emptyRank;
        }
      }
      sortedRows = sortStatusRows(rows, projectRankByViewKey, emptyProjectRank);
    }

    groups.push({ bucket, label: getStatusBucketLabel(bucket, t), rows: sortedRows });
  }

  return groups;
}

export function buildStatusShortcutIndex(groups: StatusGroup[]): Map<string, number> {
  const index = new Map<string, number>();
  let shortcutNumber = 1;
  for (const group of groups) {
    for (const row of group.rows) {
      if (shortcutNumber > 9) return index;
      index.set(row.workspaceKey, shortcutNumber);
      shortcutNumber += 1;
    }
  }
  return index;
}
