import { setImmediate } from "node:timers/promises";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";
import type {
  ProjectPlacementPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../messages.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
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
type PlacementResult =
  | ProjectPlacementPayload
  | {
      project: Placement;
      workspace: PersistedWorkspaceRecord | null;
    }
  | null;
type PlacementLookup = (
  workspaceId: string | undefined,
) => PlacementResult | Promise<PlacementResult>;
const CANDIDATES_PER_TURN = 8192;
const MAX_CACHED_PLACEMENTS = 4096;

export function cacheAgentPagePlacements(load: PlacementLookup): PlacementLookup {
  const placements = new Map<string, PlacementResult | Promise<PlacementResult>>();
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
  onMatch?: (candidate: AgentDirectoryCandidate, project: Placement) => boolean | void;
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
  const matchesSearch = options.search
    ? prepareAgentHistoryQuery(options.search, {
        oneWorkspace: Boolean(options.filter?.workspaceId),
      })
    : null;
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
  let placements = new Map<AgentDirectoryCandidate, Placement>();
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
  let placements = new Map<AgentDirectoryCandidate, Placement>();
  const size = options.limit + 1;
  const matchesSearch = options.search
    ? prepareAgentHistoryQuery(options.search, {
        oneWorkspace: Boolean(options.filter?.workspaceId),
      })
    : null;
  options.signal?.throwIfAborted();
  for await (const candidates of batches) {
    const previousSize = ranked.length;
    const ordered = !options.search;
    await collectAgentDirectoryPage({
      ...options,
      matchesSearch,
      candidates: ordered ? pager.ordered(candidates, sort, size * 2, cursor) : candidates,
      acceptsCandidate:
        !ordered && cursor
          ? (candidate) => pager.compareWithCursor(candidate, cursor, sort) > 0
          : undefined,
      onMatch(candidate, project) {
        ranked.push(candidate);
        placements.set(candidate, project);
        return ordered && ranked.length - previousSize === size;
      },
    });
    options.signal?.throwIfAborted();
    if (ranked.length !== previousSize) {
      ranked = pager.take(ranked, sort, size);
      placements = new Map(ranked.map((candidate) => [candidate, placements.get(candidate)!]));
    }
    if (ranked.length === size && batches.historyBoundary) {
      const boundary = batches.historyBoundary();
      const last = ranked[size - 1]!;
      const lastUpdatedAt = candidateUpdatedAtMs(last);
      const lastId = ("stored" in last ? last.stored : last).id;
      if (
        boundary.updatedAt < lastUpdatedAt ||
        (boundary.updatedAt === lastUpdatedAt &&
          boundary.id !== undefined &&
          boundary.id.localeCompare(lastId) >= 0)
      )
        break;
    }
  }
  return ranked.map((candidate) => ({
    agent: candidateSnapshot(candidate),
    project: placements.get(candidate)!,
  }));
}

export async function collectAgentDirectoryPage({
  candidates,
  limit,
  getPlacement,
  filter,
  search,
  signal,
  matchesSearch = search
    ? prepareAgentHistoryQuery(search, { oneWorkspace: Boolean(filter?.workspaceId) })
    : null,
  acceptsCandidate,
  onMatch,
}: CollectOptions): Promise<Entry[]> {
  signal?.throwIfAborted();
  const entries: Entry[] = [];
  const iterator = candidates[Symbol.iterator]();
  let candidatesThisTurn = 0;
  let complete = false;

  function rowFor(candidate: AgentDirectoryCandidate) {
    return "stored" in candidate ? candidate.stored : candidate;
  }

  function append(candidate: AgentDirectoryCandidate, placement: PlacementResult): void {
    if (!placement) return;
    const { project, workspace } =
      "project" in placement ? placement : { project: placement, workspace: null };
    if (
      matchesSearch &&
      !matchesSearch({ agent: { title: rowFor(candidate).title ?? null }, project, workspace })
    ) {
      return;
    }
    if (
      onMatch &&
      "stored" in candidate &&
      filter?.thinkingOptionId === undefined &&
      !filter?.query
    ) {
      const { archivedAt, cwd, internal, labels, lastStatus, requiresAttention, workspaceId } =
        candidate.stored;
      const agent = {
        archivedAt,
        cwd,
        internal,
        labels,
        status: lastStatus,
        requiresAttention,
        workspaceId,
      };
      if (matchesAgentUpdatesFilter({ agent, project, workspace, filter })) {
        complete = onMatch(candidate, project) === true;
      }
      return;
    }
    const agent = candidateSnapshot(candidate);
    if (!matchesAgentUpdatesFilter({ agent, project, workspace, filter })) return;
    if (onMatch) complete = onMatch(candidate, project) === true;
    else {
      entries.push({ agent, project });
      complete = entries.length > limit;
    }
  }

  function placementFor(candidate: AgentDirectoryCandidate) {
    if (acceptsCandidate && !acceptsCandidate(candidate)) return null;
    return getPlacement(rowFor(candidate).workspaceId);
  }

  async function appendColdBatch(
    candidate: AgentDirectoryCandidate,
    placement: Promise<PlacementResult>,
  ) {
    const batch = [candidate];
    const pending: (PlacementResult | Promise<PlacementResult>)[] = [placement];
    while (batch.length < 25) {
      const following = iterator.next();
      if (following.done) break;
      batch.push(following.value);
      pending.push(placementFor(following.value));
    }
    const resolved = await Promise.all(pending);
    signal?.throwIfAborted();
    for (let index = 0; index < batch.length && !complete; index++) {
      append(batch[index]!, resolved[index]!);
    }
    return batch.length;
  }

  try {
    for (let next = iterator.next(); !next.done; next = iterator.next()) {
      const candidate = next.value;
      const placement = placementFor(candidate);
      if (placement instanceof Promise) {
        candidatesThisTurn += (await appendColdBatch(candidate, placement)) - 1;
      } else {
        append(candidate, placement);
      }
      if (complete) return entries;
      // A sparse search can otherwise keep the daemon from servicing other requests.
      if (++candidatesThisTurn >= CANDIDATES_PER_TURN) {
        candidatesThisTurn = 0;
        await setImmediate();
        signal?.throwIfAborted();
      }
    }
    return entries;
  } finally {
    iterator.return?.();
  }
}
