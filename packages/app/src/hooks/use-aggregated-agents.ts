import { useMemo, useCallback, useRef, useSyncExternalStore } from "react";
import equal from "fast-deep-equal";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import type { AgentDirectoryEntry } from "@/types/agent-directory";
import type { Agent } from "@/stores/session-store";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useAllDirectoryDemand } from "./use-directory-demand";

export interface AggregatedAgent extends AgentDirectoryEntry {
  serverId: string;
  serverLabel: string;
}

export interface AggregatedAgentsResult {
  agents: AggregatedAgent[];
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  refreshAll: () => void;
}

export interface AggregatedAgentHost {
  serverId: string;
  label: string;
}

export interface AggregateAgentsInput {
  sessionAgents: Record<string, Map<string, Agent> | undefined>;
  daemons: readonly AggregatedAgentHost[];
  includeArchived: boolean;
}

interface CachedAgentEntry {
  source: Agent;
  serverLabel: string;
  projected: AggregatedAgent;
  isOpen: number;
  lastActivityMs: number;
  hostIndex: number;
  orderIndex: number;
}

interface CachedHostState {
  serverId: string;
  serverLabel: string;
  agentsMap: Map<string, Agent>;
  entriesById: Map<string, CachedAgentEntry>;
  entries: CachedAgentEntry[];
}

export interface AggregatedAgentsCache {
  includeArchived: boolean;
  hostOrder: string[];
  hosts: Map<string, CachedHostState>;
  sortedEntries: CachedAgentEntry[];
  sortedAgents: AggregatedAgent[];
  hasNaNTimestamp: boolean;
}

const NO_AGENT_MAPS: Record<string, Map<string, Agent> | undefined> = Object.freeze({});
const NO_AGENTS: AggregatedAgent[] = [];
const MAX_INCREMENTAL_UPDATES = 16;

export function createAggregatedAgentsCache(): AggregatedAgentsCache {
  return {
    includeArchived: false,
    hostOrder: [],
    hosts: new Map(),
    sortedEntries: [],
    sortedAgents: [],
    hasNaNTimestamp: false,
  };
}

function resetAggregatedAgentsCache(cache: AggregatedAgentsCache): void {
  cache.includeArchived = false;
  cache.hostOrder = [];
  cache.hosts = new Map();
  cache.sortedEntries = [];
  cache.sortedAgents = NO_AGENTS;
  cache.hasNaNTimestamp = false;
}

function projectAgent(agent: Agent, serverId: string, serverLabel: string): AggregatedAgent {
  return {
    id: agent.id,
    serverId,
    serverLabel,
    title: agent.title ?? null,
    status: agent.status,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    turn: agent.turn,
    lastActivityAt: agent.lastActivityAt,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    provider: agent.provider,
    pendingPermissionCount: agent.pendingPermissions.length,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    attentionTimestamp: agent.attentionTimestamp,
    archivedAt: agent.archivedAt,
    createdAt: agent.createdAt,
    labels: agent.labels,
    projectPlacement: agent.projectPlacement,
  };
}

function areDatesEqual(a: Date | null | undefined, b: Date | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.getTime() === b.getTime();
}

function areAggregatedAgentDatesEqual(prev: AggregatedAgent, next: AggregatedAgent): boolean {
  return (
    areDatesEqual(prev.lastActivityAt, next.lastActivityAt) &&
    areDatesEqual(prev.createdAt, next.createdAt) &&
    areDatesEqual(prev.attentionTimestamp, next.attentionTimestamp) &&
    areDatesEqual(prev.archivedAt, next.archivedAt)
  );
}

function areAggregatedAgentsEqual(prev: AggregatedAgent, next: AggregatedAgent): boolean {
  if (
    prev.title !== next.title ||
    prev.status !== next.status ||
    prev.cwd !== next.cwd ||
    prev.workspaceId !== next.workspaceId ||
    prev.provider !== next.provider ||
    prev.pendingPermissionCount !== next.pendingPermissionCount ||
    prev.requiresAttention !== next.requiresAttention ||
    prev.attentionReason !== next.attentionReason ||
    !areAggregatedAgentDatesEqual(prev, next)
  ) {
    return false;
  }
  return (
    (prev.turn === next.turn || equal(prev.turn, next.turn)) &&
    prev.waitingOn === next.waitingOn &&
    (prev.backgroundWork === next.backgroundWork ||
      equal(prev.backgroundWork, next.backgroundWork)) &&
    (prev.labels === next.labels || equal(prev.labels, next.labels)) &&
    (prev.projectPlacement === next.projectPlacement ||
      equal(prev.projectPlacement, next.projectPlacement))
  );
}

function compareEntries(left: CachedAgentEntry, right: CachedAgentEntry): number {
  if (left.isOpen !== right.isOpen) {
    return right.isOpen - left.isOpen;
  }
  if (left.lastActivityMs !== right.lastActivityMs) {
    const diff = right.lastActivityMs - left.lastActivityMs;
    if (diff !== 0 && !Number.isNaN(diff)) {
      return diff;
    }
  }
  if (left.hostIndex !== right.hostIndex) {
    return left.hostIndex - right.hostIndex;
  }
  return left.orderIndex - right.orderIndex;
}

function findEntryIndex(sortedEntries: CachedAgentEntry[], target: CachedAgentEntry): number {
  let lo = 0;
  let hi = sortedEntries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareEntries(sortedEntries[mid], target);
    if (cmp === 0) {
      return mid;
    }
    if (cmp < 0) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

function applyEntryReplacement(
  sortedEntries: CachedAgentEntry[],
  sortedAgents: AggregatedAgent[],
  prevEntry: CachedAgentEntry,
  nextEntry: CachedAgentEntry,
): boolean {
  const oldIdx = findEntryIndex(sortedEntries, prevEntry);
  if (oldIdx < 0) {
    return false;
  }
  const dir = compareEntries(nextEntry, prevEntry);
  if (dir === 0) {
    sortedEntries[oldIdx] = nextEntry;
    sortedAgents[oldIdx] = nextEntry.projected;
    return true;
  }
  if (dir < 0) {
    let lo = 0;
    let hi = oldIdx;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareEntries(sortedEntries[mid], nextEntry) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo < oldIdx) {
      sortedEntries.copyWithin(lo + 1, lo, oldIdx);
      sortedAgents.copyWithin(lo + 1, lo, oldIdx);
    }
    sortedEntries[lo] = nextEntry;
    sortedAgents[lo] = nextEntry.projected;
    return true;
  }
  let lo = oldIdx + 1;
  let hi = sortedEntries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareEntries(sortedEntries[mid], nextEntry) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const newIdx = lo - 1;
  if (newIdx > oldIdx) {
    sortedEntries.copyWithin(oldIdx, oldIdx + 1, newIdx + 1);
    sortedAgents.copyWithin(oldIdx, oldIdx + 1, newIdx + 1);
  }
  sortedEntries[newIdx] = nextEntry;
  sortedAgents[newIdx] = nextEntry.projected;
  return true;
}

interface ActiveHostInput {
  serverId: string;
  serverLabel: string;
  agents: Map<string, Agent>;
}

interface PendingEntryUpdate {
  hostState: CachedHostState;
  prevEntry: CachedAgentEntry;
  nextEntry: CachedAgentEntry;
}

function buildServerLabelMap(daemons: readonly AggregatedAgentHost[]): Map<string, string> | null {
  if (daemons.length === 0) {
    return null;
  }
  const serverLabelById = new Map<string, string>();
  for (let i = 0; i < daemons.length; i++) {
    const daemon = daemons[i];
    serverLabelById.set(daemon.serverId, daemon.label);
  }
  return serverLabelById;
}

function collectActiveHosts(
  sessionAgents: Record<string, Map<string, Agent> | undefined>,
  serverLabelById: Map<string, string> | null,
): ActiveHostInput[] {
  const activeHosts: ActiveHostInput[] = [];
  for (const serverId in sessionAgents) {
    const agents = sessionAgents[serverId];
    if (!agents || agents.size === 0) {
      continue;
    }
    const serverLabel = serverLabelById?.get(serverId) ?? serverId;
    activeHosts.push({ serverId, serverLabel, agents });
  }
  return activeHosts;
}

function analyzeHostChanges(
  activeHosts: readonly ActiveHostInput[],
  cache: AggregatedAgentsCache,
  includeArchived: boolean,
): { sameIncludeArchived: boolean; sameHostOrder: boolean; allHostsUnchanged: boolean } {
  const sameIncludeArchived = cache.includeArchived === includeArchived;
  if (!sameIncludeArchived || activeHosts.length !== cache.hostOrder.length) {
    return { sameIncludeArchived, sameHostOrder: false, allHostsUnchanged: false };
  }
  let allHostsUnchanged = true;
  for (let i = 0; i < activeHosts.length; i++) {
    const host = activeHosts[i];
    if (host.serverId !== cache.hostOrder[i]) {
      return { sameIncludeArchived, sameHostOrder: false, allHostsUnchanged: false };
    }
    if (allHostsUnchanged) {
      const prevHost = cache.hosts.get(host.serverId);
      if (
        !prevHost ||
        prevHost.agentsMap !== host.agents ||
        prevHost.serverLabel !== host.serverLabel
      ) {
        allHostsUnchanged = false;
      }
    }
  }
  return { sameIncludeArchived, sameHostOrder: true, allHostsUnchanged };
}

function scanHostForPatch(params: {
  host: ActiveHostInput;
  hostIndex: number;
  prevHost: CachedHostState;
  includeArchived: boolean;
  pendingUpdates: PendingEntryUpdate[];
  sourceOnlyUpdates: Array<{ entry: CachedAgentEntry; source: Agent }>;
}): boolean {
  const { host, hostIndex, prevHost, includeArchived, pendingUpdates, sourceOnlyUpdates } = params;
  const { serverId, serverLabel, agents } = host;
  const prevEntries = prevHost.entries;
  const prevLen = prevEntries.length;
  let orderIndex = 0;

  for (const agent of agents.values()) {
    if (agent.background || (!includeArchived && agent.archivedAt)) {
      continue;
    }
    if (orderIndex >= prevLen) {
      return false;
    }
    const prevEntry = prevEntries[orderIndex];
    if (prevEntry.source === agent) {
      orderIndex++;
      continue;
    }
    if (prevEntry.projected.id !== agent.id) {
      return false;
    }
    const nextProjected = projectAgent(agent, serverId, serverLabel);
    if (areAggregatedAgentsEqual(prevEntry.projected, nextProjected)) {
      sourceOnlyUpdates.push({ entry: prevEntry, source: agent });
      orderIndex++;
      continue;
    }
    const lastActivityMs = nextProjected.lastActivityAt.getTime();
    if (Number.isNaN(lastActivityMs) || pendingUpdates.length >= MAX_INCREMENTAL_UPDATES) {
      return false;
    }
    pendingUpdates.push({
      hostState: prevHost,
      prevEntry,
      nextEntry: {
        source: agent,
        serverLabel,
        projected: nextProjected,
        isOpen: nextProjected.turn.phase !== "idle" ? 1 : 0,
        lastActivityMs,
        hostIndex,
        orderIndex,
      },
    });
    orderIndex++;
  }

  return orderIndex === prevLen;
}

function commitTouchedHosts(
  touchedHosts: ReadonlyArray<{ hostState: CachedHostState; agents: Map<string, Agent> }>,
  sourceOnlyUpdates: ReadonlyArray<{ entry: CachedAgentEntry; source: Agent }>,
): void {
  for (let i = 0; i < touchedHosts.length; i++) {
    touchedHosts[i].hostState.agentsMap = touchedHosts[i].agents;
  }
  for (let i = 0; i < sourceOnlyUpdates.length; i++) {
    sourceOnlyUpdates[i].entry.source = sourceOnlyUpdates[i].source;
  }
}

function tryIncrementalPatch(
  activeHosts: readonly ActiveHostInput[],
  cache: AggregatedAgentsCache,
  includeArchived: boolean,
): AggregatedAgent[] | null {
  const pendingUpdates: PendingEntryUpdate[] = [];
  const sourceOnlyUpdates: Array<{ entry: CachedAgentEntry; source: Agent }> = [];
  const touchedHosts: Array<{ hostState: CachedHostState; agents: Map<string, Agent> }> = [];

  for (let hostIndex = 0; hostIndex < activeHosts.length; hostIndex++) {
    const host = activeHosts[hostIndex];
    const prevHost = cache.hosts.get(host.serverId);
    if (!prevHost || prevHost.serverLabel !== host.serverLabel) {
      return null;
    }
    if (prevHost.agentsMap === host.agents) {
      continue;
    }
    touchedHosts.push({ hostState: prevHost, agents: host.agents });
    const ok = scanHostForPatch({
      host,
      hostIndex,
      prevHost,
      includeArchived,
      pendingUpdates,
      sourceOnlyUpdates,
    });
    if (!ok) {
      return null;
    }
  }

  if (pendingUpdates.length === 0) {
    commitTouchedHosts(touchedHosts, sourceOnlyUpdates);
    return cache.sortedAgents;
  }

  const nextSortedEntries = cache.sortedEntries.slice();
  const nextSortedAgents = cache.sortedAgents.slice();
  for (let i = 0; i < pendingUpdates.length; i++) {
    const update = pendingUpdates[i];
    if (
      !applyEntryReplacement(
        nextSortedEntries,
        nextSortedAgents,
        update.prevEntry,
        update.nextEntry,
      )
    ) {
      return null;
    }
  }

  commitTouchedHosts(touchedHosts, sourceOnlyUpdates);
  for (let i = 0; i < pendingUpdates.length; i++) {
    const { hostState, nextEntry } = pendingUpdates[i];
    hostState.entriesById.set(nextEntry.projected.id, nextEntry);
    hostState.entries[nextEntry.orderIndex] = nextEntry;
  }
  cache.sortedEntries = nextSortedEntries;
  cache.sortedAgents = nextSortedAgents;
  return nextSortedAgents;
}

function buildEntryForAgent(params: {
  agent: Agent;
  serverId: string;
  serverLabel: string;
  prevEntry: CachedAgentEntry | undefined;
  hostIndex: number;
  orderIndex: number;
}): CachedAgentEntry {
  const { agent, serverId, serverLabel, prevEntry, hostIndex, orderIndex } = params;
  if (
    prevEntry !== undefined &&
    prevEntry.source === agent &&
    prevEntry.serverLabel === serverLabel
  ) {
    // Source Agent reference and serverLabel are unchanged — reuse projected object
    // and pre-extracted sort keys directly without allocating or calling equal().
    return {
      source: agent,
      serverLabel,
      projected: prevEntry.projected,
      isOpen: prevEntry.isOpen,
      lastActivityMs: prevEntry.lastActivityMs,
      hostIndex,
      orderIndex,
    };
  }
  const nextProjected = projectAgent(agent, serverId, serverLabel);
  const projected =
    prevEntry !== undefined &&
    prevEntry.serverLabel === serverLabel &&
    areAggregatedAgentsEqual(prevEntry.projected, nextProjected)
      ? prevEntry.projected
      : nextProjected;
  return {
    source: agent,
    serverLabel,
    projected,
    isOpen: projected.turn.phase !== "idle" ? 1 : 0,
    lastActivityMs: projected.lastActivityAt.getTime(),
    hostIndex,
    orderIndex,
  };
}

function rebuildHostState(params: {
  host: ActiveHostInput;
  hostIndex: number;
  prevHost: CachedHostState | undefined;
  includeArchived: boolean;
  allEntries: CachedAgentEntry[];
}): { hostState: CachedHostState; hasNaNTimestamp: boolean } {
  const { host, hostIndex, prevHost, includeArchived, allEntries } = params;
  const { serverId, serverLabel, agents } = host;
  const prevEntriesById = prevHost?.entriesById;
  const nextEntriesById = new Map<string, CachedAgentEntry>();
  const hostEntries: CachedAgentEntry[] = [];
  let orderIndex = 0;
  let hasNaNTimestamp = false;

  for (const agent of agents.values()) {
    if (agent.background || (!includeArchived && agent.archivedAt)) {
      continue;
    }
    const entry = buildEntryForAgent({
      agent,
      serverId,
      serverLabel,
      prevEntry: prevEntriesById?.get(agent.id),
      hostIndex,
      orderIndex,
    });
    if (Number.isNaN(entry.lastActivityMs)) {
      hasNaNTimestamp = true;
    }
    nextEntriesById.set(agent.id, entry);
    hostEntries.push(entry);
    allEntries.push(entry);
    orderIndex++;
  }

  return {
    hostState: {
      serverId,
      serverLabel,
      agentsMap: agents,
      entriesById: nextEntriesById,
      entries: hostEntries,
    },
    hasNaNTimestamp,
  };
}

function areArraysIdentical(left: readonly AggregatedAgent[], right: readonly AggregatedAgent[]) {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

export function aggregateAgents(
  input: AggregateAgentsInput,
  cache: AggregatedAgentsCache,
): AggregatedAgent[] {
  const { sessionAgents, daemons, includeArchived } = input;
  const serverLabelById = buildServerLabelMap(daemons);
  const activeHosts = collectActiveHosts(sessionAgents, serverLabelById);
  const { sameIncludeArchived, sameHostOrder, allHostsUnchanged } = analyzeHostChanges(
    activeHosts,
    cache,
    includeArchived,
  );

  // Nothing changed across any host — skip all scanning, projection, and sorting.
  if (allHostsUnchanged) {
    return cache.sortedAgents;
  }

  // Fast incremental path: same host set & order, no NaN timestamps, and only a small
  // number of in-place agent updates without additions/removals or serverLabel renames.
  if (sameHostOrder && !cache.hasNaNTimestamp) {
    const patched = tryIncrementalPatch(activeHosts, cache, includeArchived);
    if (patched !== null) {
      return patched;
    }
  }

  // Full rebuild path (cold load, bulk changes, host/label changes, or additions/removals).
  const nextHosts = new Map<string, CachedHostState>();
  const nextHostOrder: string[] = [];
  const allEntries: CachedAgentEntry[] = [];
  let hasNaNTimestamp = false;

  for (let hostIndex = 0; hostIndex < activeHosts.length; hostIndex++) {
    const host = activeHosts[hostIndex];
    nextHostOrder.push(host.serverId);
    const prevHost = cache.hosts.get(host.serverId);

    if (
      prevHost !== undefined &&
      sameIncludeArchived &&
      prevHost.agentsMap === host.agents &&
      prevHost.serverLabel === host.serverLabel
    ) {
      const prevEntries = prevHost.entries;
      for (let i = 0; i < prevEntries.length; i++) {
        const entry = prevEntries[i];
        entry.hostIndex = hostIndex;
        if (Number.isNaN(entry.lastActivityMs)) {
          hasNaNTimestamp = true;
        }
        allEntries.push(entry);
      }
      nextHosts.set(host.serverId, prevHost);
      continue;
    }

    const rebuilt = rebuildHostState({
      host,
      hostIndex,
      prevHost,
      includeArchived,
      allEntries,
    });
    if (rebuilt.hasNaNTimestamp) {
      hasNaNTimestamp = true;
    }
    nextHosts.set(host.serverId, rebuilt.hostState);
  }

  // Sort by: running agents first, then by most recent activity (using pre-extracted keys).
  allEntries.sort(compareEntries);

  const nextAgents: AggregatedAgent[] = [];
  for (let i = 0; i < allEntries.length; i++) {
    nextAgents.push(allEntries[i].projected);
  }

  const stableAgents = areArraysIdentical(nextAgents, cache.sortedAgents)
    ? cache.sortedAgents
    : nextAgents;

  cache.includeArchived = includeArchived;
  cache.hostOrder = nextHostOrder;
  cache.hosts = nextHosts;
  cache.sortedEntries = allEntries;
  cache.sortedAgents = stableAgents;
  cache.hasNaNTimestamp = hasNaNTimestamp;

  return stableAgents;
}

export function useAggregatedAgents(options?: {
  includeArchived?: boolean;
  demand?: boolean;
}): AggregatedAgentsResult {
  const daemons = useHosts();
  const runtime = getHostRuntimeStore();
  const includeArchived = options?.includeArchived ?? false;
  const demand = options?.demand ?? true;
  const serverIds = useMemo(() => daemons.map((daemon) => daemon.serverId), [daemons]);
  useAllDirectoryDemand({ serverIds, enabled: demand });
  const runtimeVersion = useSyncExternalStore(
    (onStoreChange) => runtime.subscribeAll(onStoreChange),
    () => runtime.getVersion(),
    () => runtime.getVersion(),
  );

  // The caller has said it does not need the directory, so stay off the agent maps entirely:
  // every map change otherwise re-renders this hook and rebuilds the whole list for a surface
  // that is not on screen (the command center while it is closed).
  const sessionAgents = useSessionStore(
    useShallow((state) => {
      if (!demand) {
        return NO_AGENT_MAPS;
      }
      const result: Record<string, Map<string, Agent> | undefined> = {};
      for (const [serverId, session] of Object.entries(state.sessions)) {
        result[serverId] = session.agents;
      }
      return result;
    }),
  );

  const refreshAll = useCallback(() => {
    if (!demand) return;
    for (const serverId of serverIds) void runtime.refreshDirectories(serverId);
  }, [demand, runtime, serverIds]);

  const cacheRef = useRef<AggregatedAgentsCache | null>(null);
  if (cacheRef.current === null) {
    cacheRef.current = createAggregatedAgentsCache();
  }

  const result = useMemo(() => {
    // runtimeVersion is referenced so the memo recomputes when runtime state changes.
    void runtimeVersion;
    const cache = cacheRef.current!;
    if (!demand) {
      resetAggregatedAgentsCache(cache);
      return {
        agents: NO_AGENTS,
        isLoading: false,
        isInitialLoad: false,
        isRevalidating: false,
      };
    }

    const stableAgents = aggregateAgents(
      {
        sessionAgents,
        daemons,
        includeArchived,
      },
      cache,
    );

    // Check if we have any cached data
    const hasAnyData = stableAgents.length > 0;

    // Align list loading with the runtime directory-sync machine.
    const isLoading = daemons.some((daemon) => {
      const status =
        runtime.getSnapshot(daemon.serverId)?.agentDirectoryStatus ?? "initial_loading";
      return status === "initial_loading" || status === "revalidating";
    });
    const isInitialLoad = isLoading && !hasAnyData;
    const isRevalidating = isLoading && hasAnyData;

    return {
      agents: stableAgents,
      isLoading,
      isInitialLoad,
      isRevalidating,
    };
  }, [daemons, demand, includeArchived, runtime, runtimeVersion, sessionAgents]);

  return {
    ...result,
    refreshAll,
  };
}
