import type {
  DaemonClient,
  FetchAgentHistoryOptions,
  FetchAgentHistoryPageInfo,
} from "@getpaseo/client/internal/daemon-client";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useCallback, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/shallow";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { agentHistoryQueryKey, allAgentHistoryQueryKey } from "./agent-history-query-key";
import { createCachedHistoryPageIndex } from "./history-page-rows";

const AGENT_HISTORY_PAGE_LIMIT = 200;
const AGENT_HISTORY_SORT: NonNullable<FetchAgentHistoryOptions["sort"]> = [
  { key: "updated_at", direction: "desc" },
];
const AGENT_HISTORY_ALL_HOSTS_FAILED_MESSAGE = "No connected hosts could load agent history";

export interface AgentHistoryResult {
  agents: AggregatedAgent[];
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  isError: boolean;
  hasMore: boolean;
  isLoadingMore: boolean;
  /** False when any target host predates search; the screen hides the field. */
  isSearchSupported: boolean;
  /** More sessions matched than the ranked page holds. Narrow the query. */
  isSearchTruncated: boolean;
  /** The agents answer the previous query; the current one is loading (`keepPreviousResults`). */
  isPreviousResults: boolean;
  /** Hosts that failed while others succeeded. The list still renders. */
  hostErrors: AgentHistoryHostError[];
  refreshAll: () => Promise<void>;
  loadMore: () => void;
}

export interface AgentHistoryPage {
  agents: AggregatedAgent[];
  pageInfo: FetchAgentHistoryPageInfo;
  /** More matched this host's query than its page could hold. */
  isSearchTruncated: boolean;
}

export type AgentHistoryClient = Pick<DaemonClient, "fetchAgentHistory">;

/**
 * A host that could not be reached while at least one other could. Its sessions
 * are missing from the list, which under a query means "no matches" would be a
 * claim the app cannot make.
 */
export interface AgentHistoryHostError {
  serverId: string;
  serverName: string;
}

export interface AgentHistoryHost {
  serverId: string;
  serverLabel: string;
  client: AgentHistoryClient;
}

interface AgentHistoryBatchPage {
  agents: AggregatedAgent[];
  pageInfoByServerId: Record<string, FetchAgentHistoryPageInfo>;
  hostErrors: AgentHistoryHostError[];
  /** Set only under a query: more sessions matched than this page can hold. */
  isSearchTruncated?: boolean;
}

type AgentHistoryCursorByServerId = Record<string, string | null>;

export async function fetchAgentHistoryPage(input: {
  client: AgentHistoryClient;
  serverId: string;
  cursor: string | null;
  serverLabel?: string;
  search?: string;
  searchGroup?: string;
  signal?: AbortSignal;
}): Promise<AgentHistoryPage> {
  const payload = await input.client.fetchAgentHistory({
    ...(input.search ? { search: input.search } : {}),
    ...(input.searchGroup ? { searchGroup: input.searchGroup } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    sort: AGENT_HISTORY_SORT,
    page: input.cursor
      ? { limit: AGENT_HISTORY_PAGE_LIMIT, cursor: input.cursor }
      : { limit: AGENT_HISTORY_PAGE_LIMIT },
  });

  const agents = new Map<string, AggregatedAgent>();
  for (const entry of payload.entries) {
    const agent = normalizeAgentSnapshot(entry.agent, input.serverId);
    agents.set(agent.id, {
      id: agent.id,
      serverId: input.serverId,
      serverLabel: input.serverLabel ?? input.serverId,
      title: agent.title,
      status: agent.status,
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
      projectPlacement: resolveProjectPlacement({
        projectPlacement: entry.project,
        cwd: agent.cwd,
      }),
    });
  }
  return {
    isSearchTruncated: payload.searchTruncated === true,
    agents: [...agents.values()],
    pageInfo: payload.pageInfo,
  };
}

function getActivityTime(agent: AggregatedAgent): number {
  const time = agent.lastActivityAt.getTime();
  return Number.isNaN(time) ? -Infinity : time;
}

function compareLatestActivity(a: AggregatedAgent, b: AggregatedAgent): number {
  return getActivityTime(b) - getActivityTime(a);
}

/**
 * Which hosts are missing from the list the user is looking at.
 *
 * Failures are collected across every loaded page, not just the newest: a host
 * that rejects page one contributes no cursor and is never asked again, so a
 * later page carries no error of its own while that host's history is still
 * absent. A refetch replaces every page, which is what clears an error that has
 * healed.
 */
export function collectAgentHistoryHostErrors(input: {
  pages: readonly Pick<AgentHistoryBatchPage, "hostErrors">[];
  unreachableHosts: readonly AgentHistoryHostError[];
}): AgentHistoryHostError[] {
  const byServerId = new Map<string, AgentHistoryHostError>();
  for (const error of input.unreachableHosts) {
    byServerId.set(error.serverId, error);
  }
  for (const page of input.pages) {
    for (const error of page.hostErrors) {
      byServerId.set(error.serverId, error);
    }
  }
  return [...byServerId.values()];
}

function getNextAgentHistoryPageParam(
  page: AgentHistoryBatchPage,
): AgentHistoryCursorByServerId | null {
  const cursorByServerId: AgentHistoryCursorByServerId = {};
  for (const [serverId, pageInfo] of Object.entries(page.pageInfoByServerId)) {
    if (pageInfo.hasMore && pageInfo.nextCursor) {
      cursorByServerId[serverId] = pageInfo.nextCursor;
    }
  }

  return Object.keys(cursorByServerId).length > 0 ? cursorByServerId : null;
}

export async function fetchAgentHistoryBatch(input: {
  hosts: readonly AgentHistoryHost[];
  cursorByServerId: AgentHistoryCursorByServerId | null;
  search?: string;
  searchGroup?: string;
  signal?: AbortSignal;
}): Promise<AgentHistoryBatchPage> {
  const cursorByServerId = input.cursorByServerId ?? {};
  const hasCursorFilter = Object.keys(cursorByServerId).length > 0;
  const hostsToFetch = hasCursorFilter
    ? input.hosts.filter((host) => Object.hasOwn(cursorByServerId, host.serverId))
    : input.hosts;

  const settledPages = await Promise.allSettled(
    hostsToFetch.map(async (host) => {
      const page = await fetchAgentHistoryPage({
        client: host.client,
        serverId: host.serverId,
        serverLabel: host.serverLabel,
        cursor: cursorByServerId[host.serverId] ?? null,
        ...(input.search ? { search: input.search } : {}),
        searchGroup: input.searchGroup,
        signal: input.signal,
      });
      return { host, page };
    }),
  );
  input.signal?.throwIfAborted();
  const pages = settledPages.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (pages.length === 0) {
    throw new Error(AGENT_HISTORY_ALL_HOSTS_FAILED_MESSAGE);
  }
  // allSettled preserves order, so a rejection still names the host it came
  // from. Losing that name is what would let the list quietly under-report.
  const hostErrors = settledPages.flatMap((result, index) =>
    result.status === "rejected"
      ? [
          {
            serverId: hostsToFetch[index].serverId,
            serverName: hostsToFetch[index].serverLabel,
          },
        ]
      : [],
  );

  const agents = pages.flatMap(({ page }) => page.agents);
  const pageInfoByServerId = Object.fromEntries(
    pages.map(({ host, page }) => [host.serverId, page.pageInfo]),
  );
  return {
    agents: agents.sort(compareLatestActivity),
    pageInfoByServerId,
    hostErrors,
    ...(input.search
      ? { isSearchTruncated: pages.some(({ page }) => page.isSearchTruncated) }
      : {}),
  };
}

interface AgentHistoryOptions {
  serverId?: string | null;
  /** Restrict an all-hosts query to these hosts. */
  serverIds?: readonly string[];
  enabled?: boolean;
  search?: string;
  /**
   * Leave out hosts that predate search, instead of searching no host. For a surface that adds
   * history matches to other results, where a missing host is not a claim of "no matches".
   */
  searchableHostsOnly?: boolean;
  /** Keep the previous query's results until the next query's arrive. */
  keepPreviousResults?: boolean;
}

const EMPTY_PAGES: AgentHistoryBatchPage[] = [];

function useAgentHistoryPages(options: AgentHistoryOptions) {
  const searchGroup = useId();
  const { t } = useTranslation();
  const daemons = useHosts();
  const runtime = getHostRuntimeStore();
  const serverId = useMemo(() => {
    const value = options.serverId;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  }, [options.serverId]);
  const enabled = options.enabled ?? true;
  const requestedServerIds = useMemo(
    () => (serverId ? [serverId] : (options.serverIds ?? daemons.map((daemon) => daemon.serverId))),
    [daemons, options.serverIds, serverId],
  );
  const searchableServerIds = useSessionStore(
    useShallow((state) =>
      requestedServerIds.filter(
        (id) => state.sessions[id]?.serverInfo?.features?.agentHistorySearch === true,
      ),
    ),
  );
  const serverIds = options.searchableHostsOnly ? searchableServerIds : requestedServerIds;
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  // A host the user asked about splits two ways: one this fetch can reach, and
  // one whose sessions will be missing from the answer. Both come out of here,
  // because dropping the unreachable ones silently is what lets the list — and
  // worse, "No sessions match" — overstate what was actually searched.
  const { targetHosts, unreachableHosts } = useMemo(() => {
    const serverLabelById = new Map(daemons.map((daemon) => [daemon.serverId, daemon.label]));
    const hosts: AgentHistoryHost[] = [];
    const unreachable: AgentHistoryHostError[] = [];

    for (const targetServerId of serverIds) {
      const client = runtime.getClient(targetServerId);
      const serverName = serverLabelById.get(targetServerId) ?? targetServerId;
      if (!client || connectionStatuses.get(targetServerId) !== "online") {
        unreachable.push({ serverId: targetServerId, serverName });
        continue;
      }
      hosts.push({ serverId: targetServerId, serverLabel: serverName, client });
    }

    return { targetHosts: hosts, unreachableHosts: unreachable };
  }, [daemons, runtime, connectionStatuses, serverIds]);
  const targetServerIds = useMemo(() => targetHosts.map((host) => host.serverId), [targetHosts]);
  // One gate, checked before the field is offered: a fleet where any host
  // predates search has no search, rather than a list that silently omits that
  // host's sessions.
  const isSearchSupported = useSessionStore(
    useCallback(
      (state) =>
        targetServerIds.length > 0 &&
        targetServerIds.every(
          (id) => state.sessions[id]?.serverInfo?.features?.agentHistorySearch === true,
        ),
      [targetServerIds],
    ),
  );
  const search = useMemo(() => {
    const trimmed = options.search?.trim() ?? "";
    return isSearchSupported ? trimmed : "";
  }, [isSearchSupported, options.search]);
  const queryKey = useMemo(
    () => [
      ...(serverId ? agentHistoryQueryKey(serverId) : allAgentHistoryQueryKey(targetServerIds)),
      search,
    ],
    [search, serverId, targetServerIds],
  );
  const serverLabelById = useMemo(
    () => new Map(daemons.map((daemon) => [daemon.serverId, daemon.label])),
    [daemons],
  );

  const queryEnabled = Boolean(enabled && targetHosts.length > 0);
  const historyQuery = useInfiniteQuery<
    AgentHistoryBatchPage,
    Error,
    { pages: AgentHistoryBatchPage[] },
    readonly unknown[],
    AgentHistoryCursorByServerId | null
  >({
    queryKey,
    enabled: queryEnabled,
    staleTime: 30_000,
    // Previous results stand in only until the next query's arrive. With no host to search,
    // nothing will arrive, so they would stand in, and read as still loading, indefinitely.
    ...(options.keepPreviousResults && queryEnabled ? { placeholderData: keepPreviousData } : {}),
    initialPageParam: null,
    getNextPageParam: getNextAgentHistoryPageParam,
    queryFn: async ({ pageParam, signal }) => {
      if (targetHosts.length === 0) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return fetchAgentHistoryBatch({
        hosts: targetHosts,
        cursorByServerId: pageParam,
        ...(search ? { search } : {}),
        searchGroup,
        signal,
      });
    },
  });
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetching,
    isFetchingNextPage,
    isLoading,
    isPlaceholderData,
    refetch,
  } = historyQuery;

  const refreshAll = useCallback(async () => {
    if (!enabled || targetHosts.length === 0) {
      return;
    }
    await refetch();
  }, [enabled, refetch, targetHosts.length]);

  const loadMore = useCallback(() => {
    if (!enabled || targetHosts.length === 0 || !hasNextPage || isFetchingNextPage) {
      return;
    }
    void fetchNextPage();
  }, [enabled, fetchNextPage, hasNextPage, isFetchingNextPage, targetHosts.length]);

  const pages = data?.pages ?? EMPTY_PAGES;
  const hasAgents = pages.some((page) => page.agents.length > 0);
  const isInitialLoad = isLoading && !hasAgents;
  const isRevalidating = isFetching && !isFetchingNextPage && hasAgents;
  const isSearchTruncated = Boolean(search && data?.pages.some((page) => page.isSearchTruncated));
  const hostErrors = useMemo(
    () => collectAgentHistoryHostErrors({ pages: data?.pages ?? [], unreachableHosts }),
    [data?.pages, unreachableHosts],
  );

  return {
    pages,
    serverLabelById,
    isLoading,
    isInitialLoad,
    isRevalidating,
    isError,
    hasMore: hasNextPage,
    isLoadingMore: isFetchingNextPage,
    isSearchSupported,
    isSearchTruncated,
    isPreviousResults: isPlaceholderData,
    hostErrors,
    refreshAll,
    loadMore,
  };
}

function cloneAgentWithLabel(agent: AggregatedAgent, serverLabel: string): AggregatedAgent {
  return { ...agent, serverLabel };
}

function relabelAgent(agent: AggregatedAgent, serverLabels: ReadonlyMap<string, string>) {
  const serverLabel = serverLabels.get(agent.serverId);
  if (serverLabel === undefined || agent.serverLabel === serverLabel) {
    return agent;
  }
  return cloneAgentWithLabel(agent, serverLabel);
}

const LINEAR_MERGE_MAX_PAGES = 4;
// Strictly less than any finite Date.getTime() value (±8.64e15) while strictly
// greater than -Infinity (the exhausted-page sentinel in the loser tree).
const NAN_ACTIVITY_TIME = -Number.MAX_VALUE;

function getMergeActivityTime(agent: AggregatedAgent): number {
  const time = agent.lastActivityAt.getTime();
  return Number.isNaN(time) ? NAN_ACTIVITY_TIME : time;
}

function fillRelabeledPages(
  pages: readonly Pick<AgentHistoryBatchPage, "agents">[],
  serverLabelById: ReadonlyMap<string, string>,
  result: AggregatedAgent[],
  startPageIndex: number,
  startAgentIndex: number,
  startWriteIndex: number,
): AggregatedAgent[] {
  const hasServerLabels = serverLabelById.size > 0;
  let writeIdx = startWriteIndex;
  for (let p = startPageIndex; p < pages.length; p += 1) {
    const agents = pages[p].agents;
    const len = agents.length;
    const initial = p === startPageIndex ? startAgentIndex : 0;
    if (hasServerLabels) {
      for (let i = initial; i < len; i += 1) {
        result[writeIdx] = relabelAgent(agents[i], serverLabelById);
        writeIdx += 1;
      }
    } else {
      for (let i = initial; i < len; i += 1) {
        result[writeIdx] = agents[i];
        writeIdx += 1;
      }
    }
  }
  return result;
}

function mergePagesLinear(
  nonEmptyPages: (readonly AggregatedAgent[])[],
  pageLengths: Int32Array,
  headTimes: Float64Array,
  nonEmptyCount: number,
  result: AggregatedAgent[],
  serverLabelById: ReadonlyMap<string, string>,
  hasServerLabels: boolean,
): boolean {
  const cursors = new Int32Array(nonEmptyCount);
  let activeCount = nonEmptyCount;
  let writeIdx = 0;

  while (activeCount > 1) {
    let best = 0;
    let bestTime = headTimes[0];
    for (let i = 1; i < activeCount; i += 1) {
      const t = headTimes[i];
      if (t > bestTime) {
        bestTime = t;
        best = i;
      }
    }

    const bestAgents = nonEmptyPages[best];
    const cursor = cursors[best];
    const agent = bestAgents[cursor];
    result[writeIdx] = hasServerLabels ? relabelAgent(agent, serverLabelById) : agent;
    writeIdx += 1;

    const nextCursor = cursor + 1;
    if (nextCursor < pageLengths[best]) {
      const nextTime = getMergeActivityTime(bestAgents[nextCursor]);
      if (nextTime > bestTime) {
        return false;
      }
      cursors[best] = nextCursor;
      headTimes[best] = nextTime;
    } else {
      activeCount -= 1;
      // Shift down to keep active pages in ascending page order for tie-breaking.
      for (let i = best; i < activeCount; i += 1) {
        nonEmptyPages[i] = nonEmptyPages[i + 1];
        pageLengths[i] = pageLengths[i + 1];
        cursors[i] = cursors[i + 1];
        headTimes[i] = headTimes[i + 1];
      }
    }
  }

  const lastAgents = nonEmptyPages[0];
  const lastLen = pageLengths[0];
  let prevTime = headTimes[0];
  const start = cursors[0];
  if (start < lastLen) {
    result[writeIdx] = hasServerLabels
      ? relabelAgent(lastAgents[start], serverLabelById)
      : lastAgents[start];
    writeIdx += 1;
    for (let i = start + 1; i < lastLen; i += 1) {
      const agent = lastAgents[i];
      const time = getMergeActivityTime(agent);
      if (time > prevTime) {
        return false;
      }
      prevTime = time;
      result[writeIdx] = hasServerLabels ? relabelAgent(agent, serverLabelById) : agent;
      writeIdx += 1;
    }
  }
  return true;
}

/**
 * K-way tournament loser tree keyed by (activityTime desc, pageOrder asc).
 * Performs only 1 comparison per tree level (half the comparisons of a binary
 * heap) and verifies internal descending order of each page inline.
 */
function mergePagesLoserTree(
  nonEmptyPages: readonly (readonly AggregatedAgent[])[],
  pageLengths: Int32Array,
  headTimes: Float64Array,
  nonEmptyCount: number,
  totalLength: number,
  result: AggregatedAgent[],
  serverLabelById: ReadonlyMap<string, string>,
  hasServerLabels: boolean,
): boolean {
  const tree = new Int32Array(nonEmptyCount);
  const cursors = new Int32Array(nonEmptyCount);
  tree.fill(-1);

  // Build loser tree in O(K): first arrival parks at an internal node; second
  // arrival plays against it, leaves the loser, and advances the winner upward.
  for (let i = nonEmptyCount - 1; i >= 0; i -= 1) {
    let winner = i;
    let wTime = headTimes[winner];
    let node = (i + nonEmptyCount) >>> 1;
    while (node > 0) {
      const opp = tree[node];
      if (opp < 0) {
        tree[node] = winner;
        break;
      }
      const oTime = headTimes[opp];
      if (oTime > wTime || (oTime === wTime && opp < winner)) {
        tree[node] = winner;
        winner = opp;
        wTime = oTime;
      }
      node >>>= 1;
    }
    if (node === 0) {
      tree[0] = winner;
    }
  }

  for (let writeIdx = 0; writeIdx < totalLength; writeIdx += 1) {
    const p = tree[0];
    const cursor = cursors[p];
    const currTime = headTimes[p];
    const pageAgents = nonEmptyPages[p];
    const agent = pageAgents[cursor];
    result[writeIdx] = hasServerLabels ? relabelAgent(agent, serverLabelById) : agent;

    const nextCursor = cursor + 1;
    let nextTime: number;
    if (nextCursor < pageLengths[p]) {
      nextTime = getMergeActivityTime(pageAgents[nextCursor]);
      if (nextTime > currTime) {
        return false;
      }
      cursors[p] = nextCursor;
    } else {
      nextTime = -Infinity;
    }
    headTimes[p] = nextTime;

    let winner = p;
    let wTime = nextTime;
    let node = (p + nonEmptyCount) >>> 1;
    while (node > 0) {
      const opp = tree[node];
      const oTime = headTimes[opp];
      if (oTime > wTime || (oTime === wTime && opp < winner)) {
        tree[node] = winner;
        winner = opp;
        wTime = oTime;
      }
      node >>>= 1;
    }
    tree[0] = winner;
  }

  return true;
}

function mergeNonOverlappingPages(
  pages: readonly Pick<AgentHistoryBatchPage, "agents">[],
  serverLabelById: ReadonlyMap<string, string>,
  hasServerLabels: boolean,
  result: AggregatedAgent[],
): AggregatedAgent[] {
  let writeIdx = 0;
  let prevTime = Infinity;
  for (let p = 0; p < pages.length; p += 1) {
    const agents = pages[p].agents;
    const len = agents.length;
    if (len === 0) {
      continue;
    }
    for (let i = 0; i < len; i += 1) {
      const agent = agents[i];
      const time = getActivityTime(agent);
      if (time > prevTime) {
        fillRelabeledPages(pages, serverLabelById, result, p, i, writeIdx);
        return result.sort(compareLatestActivity);
      }
      prevTime = time;
      result[writeIdx] = hasServerLabels ? relabelAgent(agent, serverLabelById) : agent;
      writeIdx += 1;
    }
  }
  return result;
}

/**
 * Merge paginated agent history batches into a single descending-by-activity array
 * while applying live host labels inline.
 *
 * - Non-overlapping descending pages take a single-pass O(N) linear concatenation.
 * - Overlapping sorted pages use a single-pass K-way merge (linear scan for K <= 4,
 *   tournament loser tree for K > 4) with page-order tie-breaking matching stable Array.sort.
 * - Any internally unsorted page falls back to stable `compareLatestActivity` sort.
 */
export function mergeAgentHistoryPages(
  pages: readonly Pick<AgentHistoryBatchPage, "agents">[],
  serverLabelById: ReadonlyMap<string, string>,
): AggregatedAgent[] {
  const pageCount = pages.length;
  if (pageCount === 0) {
    return [];
  }

  const hasServerLabels = serverLabelById.size > 0;

  if (pageCount === 1) {
    const agents = pages[0].agents;
    const len = agents.length;
    if (len === 0) {
      return [];
    }
    const result: AggregatedAgent[] = [];
    result.length = len;
    if (hasServerLabels) {
      for (let i = 0; i < len; i += 1) {
        result[i] = relabelAgent(agents[i], serverLabelById);
      }
    } else {
      for (let i = 0; i < len; i += 1) {
        result[i] = agents[i];
      }
    }
    return result;
  }

  let totalLength = 0;
  let nonEmptyCount = 0;
  let hasBoundaryOverlap = false;
  let prevLastTime = Infinity;

  for (let p = 0; p < pageCount; p += 1) {
    const agents = pages[p].agents;
    const len = agents.length;
    if (len === 0) {
      continue;
    }
    totalLength += len;
    nonEmptyCount += 1;
    if (!hasBoundaryOverlap) {
      const firstTime = getActivityTime(agents[0]);
      if (firstTime > prevLastTime) {
        hasBoundaryOverlap = true;
      } else {
        prevLastTime = getActivityTime(agents[len - 1]);
      }
    }
  }

  if (totalLength === 0) {
    return [];
  }

  const result: AggregatedAgent[] = [];
  result.length = totalLength;

  if (!hasBoundaryOverlap) {
    return mergeNonOverlappingPages(pages, serverLabelById, hasServerLabels, result);
  }

  // Overlapping pages: collect non-empty pages and initial head timestamps in O(P).
  const nonEmptyPages: (readonly AggregatedAgent[])[] = [];
  nonEmptyPages.length = nonEmptyCount;
  const pageLengths = new Int32Array(nonEmptyCount);
  const headTimes = new Float64Array(nonEmptyCount);

  let k = 0;
  for (let p = 0; p < pageCount; p += 1) {
    const agents = pages[p].agents;
    const len = agents.length;
    if (len === 0) {
      continue;
    }
    nonEmptyPages[k] = agents;
    pageLengths[k] = len;
    headTimes[k] = getMergeActivityTime(agents[0]);
    k += 1;
  }

  const merged =
    nonEmptyCount <= LINEAR_MERGE_MAX_PAGES
      ? mergePagesLinear(
          nonEmptyPages,
          pageLengths,
          headTimes,
          nonEmptyCount,
          result,
          serverLabelById,
          hasServerLabels,
        )
      : mergePagesLoserTree(
          nonEmptyPages,
          pageLengths,
          headTimes,
          nonEmptyCount,
          totalLength,
          result,
          serverLabelById,
          hasServerLabels,
        );

  if (!merged) {
    fillRelabeledPages(pages, serverLabelById, result, 0, 0, 0);
    return result.sort(compareLatestActivity);
  }
  return result;
}

export function useAgentHistory(options: AgentHistoryOptions): AgentHistoryResult {
  const { pages, serverLabelById, ...result } = useAgentHistoryPages(options);
  const agents = useMemo(
    () => mergeAgentHistoryPages(pages, serverLabelById),
    [pages, serverLabelById],
  );
  return { ...result, agents };
}

const getIndexedHistoryPages = createCachedHistoryPageIndex(
  (page: AgentHistoryBatchPage) => page.agents,
  compareLatestActivity,
);

export function useIndexedAgentHistory(options: AgentHistoryOptions) {
  const { pages, serverLabelById, ...result } = useAgentHistoryPages(options);
  const rows = useMemo(() => getIndexedHistoryPages(pages), [pages]);
  const agents = useMemo(() => {
    const relabeled = new WeakMap<AggregatedAgent, AggregatedAgent>();
    return {
      length: rows.length,
      getRow(index: number) {
        const agent = rows.getRow(index);
        const cached = relabeled.get(agent);
        if (cached) return cached;
        const row = relabelAgent(agent, serverLabelById);
        if (row !== agent) relabeled.set(agent, row);
        return row;
      },
    };
  }, [rows, serverLabelById]);
  return { ...result, agents };
}
