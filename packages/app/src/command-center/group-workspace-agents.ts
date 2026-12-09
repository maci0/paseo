import { resolveAgentLabel } from "@/panels/tab-labels";
import type { CommandCenterWorkspaceAgent } from "./results";

export interface GroupableWorkspaceAgent {
  readonly id: string;
  readonly serverId: string;
  readonly workspaceId?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly provider: string;
  readonly lastActivityAt: Date;
}

const SMALL_GROUP_INSERTION_SORT_LIMIT = 24;

function isDescendingByActivity(agents: readonly GroupableWorkspaceAgent[]): boolean {
  let prevTime = agents[0]!.lastActivityAt.getTime();
  if (Number.isNaN(prevTime)) {
    return false;
  }
  for (let i = 1; i < agents.length; i++) {
    const time = agents[i]!.lastActivityAt.getTime();
    if (!(time <= prevTime)) {
      return false;
    }
    prevTime = time;
  }
  return true;
}

function groupSortedWorkspaceAgents(
  agents: readonly GroupableWorkspaceAgent[],
): Map<string, CommandCenterWorkspaceAgent[]> {
  const byWorkspace = new Map<string, CommandCenterWorkspaceAgent[]>();
  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i]!;
    if (!agent.workspaceId || !agent.title) continue;
    const title = resolveAgentLabel(agent.title);
    if (!title) continue;

    const key = `${agent.serverId}:${agent.workspaceId}`;
    const item: CommandCenterWorkspaceAgent = {
      id: agent.id,
      title,
      provider: agent.provider,
    };
    const list = byWorkspace.get(key);
    if (list === undefined) {
      byWorkspace.set(key, [item]);
    } else {
      list.push(item);
    }
  }
  return byWorkspace;
}

function sortSmallInterleavedDescending(list: unknown[], count: number): void {
  for (let i = 1; i < count; i++) {
    const time = list[(i << 1) + 1] as number;
    if (time <= (list[((i - 1) << 1) + 1] as number)) continue;
    const item = list[i << 1];
    let j = i - 1;
    while (j >= 0 && (list[(j << 1) + 1] as number) < time) {
      list[(j + 1) << 1] = list[j << 1];
      list[((j + 1) << 1) + 1] = list[(j << 1) + 1];
      j--;
    }
    list[(j + 1) << 1] = item;
    list[((j + 1) << 1) + 1] = time;
  }
}

function sortLargeInterleavedDescending(list: unknown[], count: number): void {
  const order: number[] = [];
  for (let i = 0; i < count; i++) {
    order.push(i);
  }
  order.sort(
    (left, right) => (list[(right << 1) + 1] as number) - (list[(left << 1) + 1] as number),
  );
  const sorted: CommandCenterWorkspaceAgent[] = [];
  for (let i = 0; i < count; i++) {
    sorted.push(list[order[i]! << 1] as CommandCenterWorkspaceAgent);
  }
  for (let i = 0; i < count; i++) {
    list[i] = sorted[i];
  }
  list.length = count;
}

function finalizeInterleavedGroup(list: unknown[], hasNaN: boolean): void {
  const rawLen = list.length;
  if (rawLen === 2) {
    list.length = 1;
    return;
  }
  if (rawLen === 4) {
    if ((list[3] as number) > (list[1] as number)) {
      list[1] = list[0];
      list[0] = list[2];
    } else {
      list[1] = list[2];
    }
    list.length = 2;
    return;
  }
  const count = rawLen >>> 1;
  if (!hasNaN && count <= SMALL_GROUP_INSERTION_SORT_LIMIT) {
    sortSmallInterleavedDescending(list, count);
    for (let i = 1; i < count; i++) {
      list[i] = list[i << 1];
    }
    list.length = count;
  } else {
    sortLargeInterleavedDescending(list, count);
  }
}

/** Each workspace's titled agents, most recent first, keyed `serverId:workspaceId`. */
export function groupWorkspaceAgents(
  agents: readonly GroupableWorkspaceAgent[],
): Map<string, CommandCenterWorkspaceAgent[]> {
  const len = agents.length;
  if (len === 0) {
    return new Map<string, CommandCenterWorkspaceAgent[]>();
  }

  // O(1)-exit check for already-descending input (e.g. from useAggregatedAgents):
  // breaks immediately on unsorted input, and avoids storing timestamps or doing a
  // second compaction pass when the input is already in newest-first order.
  if (isDescendingByActivity(agents)) {
    return groupSortedWorkspaceAgents(agents);
  }

  const byWorkspace = new Map<string, unknown[]>();
  let hasNaN = false;

  // Single-pass filter + group into one Map, storing interleaved [item, timeMs] pairs
  // so 1-agent workspaces never sort and multi-agent workspaces sort in-place without
  // allocating a second Map or wrapper objects.
  for (let i = 0; i < len; i++) {
    const agent = agents[i]!;
    if (!agent.workspaceId || !agent.title) continue;
    const title = resolveAgentLabel(agent.title);
    if (!title) continue;

    const key = `${agent.serverId}:${agent.workspaceId}`;
    const item: CommandCenterWorkspaceAgent = {
      id: agent.id,
      title,
      provider: agent.provider,
    };
    const time = agent.lastActivityAt.getTime();
    if (Number.isNaN(time)) {
      hasNaN = true;
    }

    const list = byWorkspace.get(key);
    if (list === undefined) {
      byWorkspace.set(key, [item, time]);
    } else {
      list.push(item, time);
    }
  }

  for (const list of byWorkspace.values()) {
    finalizeInterleavedGroup(list, hasNaN);
  }

  return byWorkspace as Map<string, CommandCenterWorkspaceAgent[]>;
}
