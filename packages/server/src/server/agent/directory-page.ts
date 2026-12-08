import { setImmediate } from "node:timers/promises";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";
import type {
  ProjectPlacementPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../messages.js";
import type { DecodedCursor } from "../pagination/cursor.js";
import type { SortablePager, SortSpec } from "../pagination/sortable-pager.js";
import { matchesAgentUpdatesFilter } from "../session/agent-updates/agent-updates-service.js";
import {
  candidateSnapshot,
  candidateUpdatedAtMs,
  type AgentDirectoryCandidate,
} from "./directory.js";

type AgentFilter = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>["filter"];
type Entry = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"]["entries"][number];
type Placement = ProjectPlacementPayload | null;
type PlacementLookup = (workspaceId: string | undefined) => Placement | Promise<Placement>;
const CANDIDATES_PER_TURN = 8192;
const MAX_CACHED_PLACEMENTS = 4096;

export function cacheAgentPagePlacements(load: PlacementLookup): PlacementLookup {
  const placements = new Map<string, Placement | Promise<Placement>>();
  const insertionOrder: string[] = [];
  let nextSlot = 0;
  return (id) => {
    if (!id) return null;
    const existing = placements.get(id);
    if (existing !== undefined) return existing;
    const result = load(id);
    const value =
      result instanceof Promise
        ? result.then((resolved) => {
            if (placements.get(id) === value) placements.set(id, resolved);
            return resolved;
          })
        : result;
    // Sparse searches can touch every workspace in a single request.
    const evicted = insertionOrder[nextSlot];
    if (evicted !== undefined) placements.delete(evicted);
    insertionOrder[nextSlot] = id;
    nextSlot = (nextSlot + 1) % MAX_CACHED_PLACEMENTS;
    placements.set(id, value);
    return value;
  };
}

interface CollectOptions {
  candidates: Iterable<AgentDirectoryCandidate>;
  limit: number;
  getPlacement: PlacementLookup;
  filter?: AgentFilter;
  search?: string;
  signal?: AbortSignal;
  matchesSearch?: ReturnType<typeof prepareAgentHistoryQuery> | null;
  acceptsCandidate?: (candidate: AgentDirectoryCandidate) => boolean;
  onMatch?: (
    candidate: AgentDirectoryCandidate,
    project: ProjectPlacementPayload,
  ) => boolean | void;
}

export async function collectAgentDirectorySearchPage<K extends string>({
  candidates,
  pager,
  sort,
  cursor,
  ...options
}: Omit<CollectOptions, "candidates" | "acceptsCandidate" | "onMatch" | "matchesSearch"> & {
  candidates: readonly AgentDirectoryCandidate[];
  pager: SortablePager<AgentDirectoryCandidate, K>;
  sort: readonly SortSpec<K>[];
  cursor?: DecodedCursor<K>;
}): Promise<Entry[]> {
  const matchesSearch = options.search ? prepareAgentHistoryQuery(options.search, { oneWorkspace: Boolean(options.filter?.workspaceId) }) : null;
  const prefix = await pager.preparePrefix(
    candidates,
    sort,
    Math.max(25, (options.limit + 1) * 2),
    cursor,
    options.signal,
  );
  if (!prefix) {
    return collectAgentDirectoryPage({
      ...options,
      matchesSearch,
      candidates: pager.sorted(candidates, sort, cursor),
    });
  }
  const first = await collectAgentDirectoryPage({
    ...options,
    matchesSearch,
    candidates: prefix.items,
  });
  const remaining = options.limit + 1 - first.length;
  if (remaining === 0 || prefix.complete) return first;

  const prefixCounts = new Map<AgentDirectoryCandidate, number>();
  for (const candidate of prefix.items) {
    prefixCounts.set(candidate, (prefixCounts.get(candidate) ?? 0) + 1);
  }
  let pending: AgentDirectoryCandidate[] = [];
  let placements = new Map<AgentDirectoryCandidate, ProjectPlacementPayload>();
  await collectAgentDirectoryPage({
    ...options,
    matchesSearch,
    candidates,
    acceptsCandidate(candidate) {
      const seen = prefixCounts.get(candidate);
      if (seen) {
        prefixCounts.set(candidate, seen - 1);
        return false;
      }
      return !cursor || pager.compareWithCursor(candidate, cursor, sort) > 0;
    },
    onMatch(candidate, project) {
      pending.push(candidate);
      placements.set(candidate, project);
      if (pending.length < remaining * 2) return;
      pending = pager.take(pending, sort, remaining);
      placements = new Map(pending.map((item) => [item, placements.get(item)!]));
    },
  });
  return [
    ...first,
    ...pager.take(pending, sort, remaining).map((candidate) => ({
      agent: candidateSnapshot(candidate),
      project: placements.get(candidate)!,
    })),
  ];
}

export async function collectAgentDirectoryBatches<K extends string>({
  batches,
  pager,
  sort,
  cursor,
  ...options
}: Omit<CollectOptions, "candidates" | "acceptsCandidate" | "onMatch" | "matchesSearch"> & {
  batches: AsyncIterable<AgentDirectoryCandidate[]> & {
    historyBoundary?: () => { updatedAt: number; id?: string };
  };
  pager: SortablePager<AgentDirectoryCandidate, K>;
  sort: readonly SortSpec<K>[];
  cursor?: DecodedCursor<K>;
}): Promise<Entry[]> {
  let ranked: AgentDirectoryCandidate[] = [];
  let placements = new Map<AgentDirectoryCandidate, ProjectPlacementPayload>();
  const size = options.limit + 1;
  options.signal?.throwIfAborted();
