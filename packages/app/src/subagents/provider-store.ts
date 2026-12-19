import type {
  AgentStreamEventPayload,
  ProviderSubagentDescriptorPayload,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { create } from "zustand";
import { ProviderChildIndex } from "./provider-index";
import { applyStreamEvent } from "@/types/stream";
import {
  processTimelineResponse,
  processAgentStreamEvent,
  type TimelineCursor,
} from "@/timeline/session-stream-reducers";
import type { StreamItem } from "@/types/stream";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";

export interface ProviderSubagentTimelineState {
  tail: StreamItem[];
  head: StreamItem[];
  epoch: string | null;
  lastSeq: number;
  hasOlder: boolean;
  cursor: TimelineCursor | undefined;
  needsRefresh: boolean;
}

interface ProviderSubagentState {
  descriptors: ProviderChildIndex<ProviderSubagentDescriptorPayload>;
  timelines: ProviderChildIndex<ProviderSubagentTimelineState>;
  hiddenFromTrack: ProviderChildIndex<true>;
  /** Reconnect bookkeeping. Mutated in place because UI selectors never observe it. */
  trackedParents: Map<string, Set<string>>;
  pendingArchivedIds: Set<string>;
  archiveFenceByParent: Map<string, number>;
  trackParent(serverId: string, parentAgentId: string): void;
  hideFromTrack(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  markPendingArchive(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  confirmArchived(
    serverId: string,
    parentAgentId: string,
    archived: ReadonlyArray<{ subagentId: string; archivedAt: string }>,
  ): void;
  rollbackPendingArchive(
    serverId: string,
    parentAgentId: string,
    subagentIds: readonly string[],
  ): void;
  replaceList(
    serverId: string,
    parentAgentId: string,
    subagents: ProviderSubagentDescriptorPayload[],
    options?: { expectedArchiveFence?: number },
  ): void;
  applyUpdate(
    serverId: string,
    payload: Extract<
      SessionOutboundMessage,
      { type: "agent.provider_subagents.update" }
    >["payload"],
  ): void;
  replaceTimeline(
    serverId: string,
    payload: Extract<
      SessionOutboundMessage,
      { type: "agent.provider_subagents.timeline.get.response" }
    >["payload"],
  ): void;
}

export function providerSubagentKey(
  serverId: string,
  parentAgentId: string,
  subagentId: string,
): string {
  return `${serverId}\0${parentAgentId}\0${subagentId}`;
}

export function providerSubagentLifecycleStatus(
  status: ProviderSubagentDescriptorPayload["status"],
): AgentLifecycleStatus {
  if (status === "running") return "running";
  if (status === "failed") return "error";
  return "idle";
}

type ProviderSubagentListClient = Pick<DaemonClient, "listProviderSubagents">;

const pendingListRequests = new WeakMap<ProviderSubagentListClient, Map<string, Promise<void>>>();

export function refreshProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
  parentAgentId: string,
): Promise<void> {
  const requestKey = `${serverId}\0${parentAgentId}`;
  let clientRequests = pendingListRequests.get(client);
  if (!clientRequests) {
    clientRequests = new Map();
    pendingListRequests.set(client, clientRequests);
  }
  const pending = clientRequests.get(requestKey);
  if (pending) return pending;

  useProviderSubagentStore.getState().trackParent(serverId, parentAgentId);
  const expectedArchiveFence =
    useProviderSubagentStore
      .getState()
      .archiveFenceByParent.get(parentPrefix(serverId, parentAgentId)) ?? 0;
  const request = client
    .listProviderSubagents(parentAgentId)
    .then((payload) => {
      useProviderSubagentStore
        .getState()
        .replaceList(serverId, parentAgentId, payload.subagents, { expectedArchiveFence });
      return undefined;
    })
    .finally(() => {
      clientRequests?.delete(requestKey);
    });
  clientRequests.set(requestKey, request);
  return request;
}

function parentPrefix(serverId: string, parentAgentId: string): string {
  return `${serverId}\0${parentAgentId}\0`;
}

/**
 * Updates are not replayed across a reconnect, so a child that finished or started while the
 * update feed was down stays stale until its parent is listed again. Call this once the feed has
 * resubscribed, so every update after the list is delivered.
 */
export async function resyncProviderSubagents(
  client: ProviderSubagentListClient,
  serverId: string,
): Promise<void> {
  const parents = useProviderSubagentStore.getState().trackedParents.get(serverId);
  if (!parents?.size) return;

  const parentIds = parents.values();
  let remaining = parents.size;
  const workerCount = Math.min(8, remaining);
  async function refreshNext() {
    while (remaining > 0) {
      remaining--;
      const next = parentIds.next();
      if (next.done) return;
      // A parent may have been archived since it was first tracked.
      try {
        await refreshProviderSubagents(client, serverId, next.value);
      } catch {
        // Continue refreshing the other parents if one list fails.
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, refreshNext));
}

const EMPTY_TIMELINE: ProviderSubagentTimelineState = {
  tail: [],
  head: [],
  epoch: null,
  lastSeq: 0,
  hasOlder: false,
  cursor: undefined,
  needsRefresh: false,
};

function providerSubagentTerminalEvent(
  subagent: ProviderSubagentDescriptorPayload,
): AgentStreamEventPayload | null {
  if (subagent.status === "running") {
    return null;
  }
  if (subagent.status === "failed") {
    return { type: "turn_failed", provider: subagent.provider, error: "Subagent failed" };
  }
  if (subagent.status === "canceled") {
    return { type: "turn_canceled", provider: subagent.provider, reason: "canceled" };
  }
  return { type: "turn_completed", provider: subagent.provider };
}

function settleTimeline(
  timeline: ProviderSubagentTimelineState,
  descriptor?: ProviderSubagentDescriptorPayload,
): ProviderSubagentTimelineState {
  const event = descriptor ? providerSubagentTerminalEvent(descriptor) : null;
  if (!event || !descriptor) return timeline;
  return {
    ...timeline,
    ...applyStreamEvent({
      tail: timeline.tail,
      head: timeline.head,
      event,
      timestamp: new Date(descriptor.updatedAt),
    }),
  };
}

function bumpArchiveFence(
  archiveFenceByParent: Map<string, number>,
  serverId: string,
  parentAgentId: string,
): Map<string, number> {
  const next = new Map(archiveFenceByParent);
  const prefix = parentPrefix(serverId, parentAgentId);
  next.set(prefix, (next.get(prefix) ?? 0) + 1);
  return next;
}

function mergeTimelineDescriptor(
  existing: ProviderSubagentDescriptorPayload | undefined,
  incoming: ProviderSubagentDescriptorPayload,
): ProviderSubagentDescriptorPayload {
  if (!existing) return incoming;
  if (incoming.updatedAt < existing.updatedAt) {
    return existing;
  }
  if (incoming.updatedAt > existing.updatedAt) {
    return incoming;
  }
  if (existing.status === "running" && existing.archivedAt == null && incoming.archivedAt != null) {
    return existing;
  }
  if (existing.archivedAt != null && incoming.archivedAt == null && incoming.status !== "running") {
    return existing;
  }
  return incoming;
}

function applyTimelineDescriptor(
  state: ProviderSubagentState,
  serverId: string,
  parentAgentId: string,
  key: string,
  incoming: ProviderSubagentDescriptorPayload | null | undefined,
) {
  if (!incoming) {
    return {
      descriptors: state.descriptors,
      pendingArchivedIds: state.pendingArchivedIds,
      archiveFenceByParent: state.archiveFenceByParent,
    };
  }
  const nextDescriptor = mergeTimelineDescriptor(state.descriptors.getItem(key), incoming);
  const descriptors = state.descriptors.withItem(key, nextDescriptor);
  let pendingArchivedIds = state.pendingArchivedIds;
  let archiveFenceByParent = state.archiveFenceByParent;
  if (nextDescriptor.archivedAt != null) {
    if (pendingArchivedIds.has(key)) {
      pendingArchivedIds = new Set(pendingArchivedIds);
      pendingArchivedIds.delete(key);
    }
    archiveFenceByParent = bumpArchiveFence(archiveFenceByParent, serverId, parentAgentId);
  }
  return { descriptors, pendingArchivedIds, archiveFenceByParent };
}

function retainListedTimelines(
  timelines: ProviderChildIndex<ProviderSubagentTimelineState>,
  prefix: string,
  descriptors: ReadonlyMap<string, ProviderSubagentDescriptorPayload>,
  previous?: ReadonlyMap<string, ProviderSubagentDescriptorPayload>,
): ProviderChildIndex<ProviderSubagentTimelineState> {
  const current = timelines.get(prefix);
  if (!current) return timelines;
  const retained = new Map<string, ProviderSubagentTimelineState>();
  for (const [key, timeline] of current) {
    const descriptor = descriptors.get(key);
    if (!descriptor) continue;
    retained.set(
      key,
      previous?.get(key)?.status === descriptor.status
        ? timeline
        : settleTimeline(timeline, descriptor),
    );
  }
  return timelines.withBucket(prefix, retained);
}

export const useProviderSubagentStore = create<ProviderSubagentState>((set, get) => ({
  descriptors: new ProviderChildIndex(),
  timelines: new ProviderChildIndex(),
  hiddenFromTrack: new ProviderChildIndex(),
  trackedParents: new Map(),
  pendingArchivedIds: new Set(),
  archiveFenceByParent: new Map(),
  trackParent(serverId, parentAgentId) {
    const tracked = get().trackedParents;
    let parents = tracked.get(serverId);
    if (!parents) {
      parents = new Set();
      tracked.set(serverId, parents);
    }
    parents.add(parentAgentId);
  },
  // COMPAT(providerSubagentArchive): added in v0.23.0, remove after 2027-06-16.
  hideFromTrack(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const descriptors = state.descriptors.get(prefix);
      const previous = state.hiddenFromTrack.get(prefix);
      let hidden: Map<string, true> | undefined;
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (descriptors?.get(key)?.status === "running" || previous?.has(key)) continue;
        (hidden ??= new Map(previous)).set(key, true);
      }
      return hidden ? { hiddenFromTrack: state.hiddenFromTrack.withBucket(prefix, hidden) } : state;
    });
  },
  markPendingArchive(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      let added = false;
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (state.descriptors.getItem(key)?.status === "running") continue;
        if (!pendingArchivedIds.has(key)) {
          pendingArchivedIds.add(key);
          added = true;
        }
      }
      const archiveFenceByParent = bumpArchiveFence(
        state.archiveFenceByParent,
        serverId,
        parentAgentId,
      );
      return added ? { pendingArchivedIds, archiveFenceByParent } : { archiveFenceByParent };
    });
  },
  confirmArchived(serverId, parentAgentId, archived) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      let descriptors = state.descriptors;
      for (const { subagentId, archivedAt } of archived) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        pendingArchivedIds.delete(key);
        const existing = descriptors.getItem(key);
        if (existing) {
          descriptors = descriptors.withItem(key, { ...existing, archivedAt });
        }
      }
      const archiveFenceByParent = bumpArchiveFence(
        state.archiveFenceByParent,
        serverId,
        parentAgentId,
      );
      return { descriptors, pendingArchivedIds, archiveFenceByParent };
    });
  },
  rollbackPendingArchive(serverId, parentAgentId, subagentIds) {
    set((state) => {
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      let removed = false;
      for (const subagentId of subagentIds) {
        const key = providerSubagentKey(serverId, parentAgentId, subagentId);
        if (pendingArchivedIds.delete(key)) {
          removed = true;
        }
      }
      return removed ? { pendingArchivedIds } : state;
    });
  },
  replaceList(serverId, parentAgentId, subagents, options) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const currentFence = state.archiveFenceByParent.get(prefix) ?? 0;
      const isStaleArchiveFence =
        options?.expectedArchiveFence !== undefined &&
        options.expectedArchiveFence !== currentFence;
      const pendingArchivedIds = new Set(state.pendingArchivedIds);
      const previousBucket = state.descriptors.get(prefix);
      const bucket = new Map<string, ProviderSubagentDescriptorPayload>();
      for (const [key, descriptor] of previousBucket ?? []) {
        if (descriptor.archivedAt != null || pendingArchivedIds.has(key)) {
          bucket.set(key, descriptor);
        }
      }
      const previousHidden = state.hiddenFromTrack.get(prefix);
      let hidden: Map<string, true> | undefined;
      let archiveFenceByParent = state.archiveFenceByParent;
      for (const subagent of subagents) {
        const key = providerSubagentKey(serverId, parentAgentId, subagent.id);
        const existing = previousBucket?.get(key);
        if (isStaleArchiveFence && (existing?.archivedAt != null || pendingArchivedIds.has(key))) {
          continue;
        }
        bucket.set(key, subagent);
        if (subagent.archivedAt != null) {
          pendingArchivedIds.delete(key);
          archiveFenceByParent = bumpArchiveFence(archiveFenceByParent, serverId, parentAgentId);
        } else if (subagent.status === "running") {
          pendingArchivedIds.delete(key);
          if (previousHidden?.has(key)) (hidden ??= new Map(previousHidden)).delete(key);
        }
      }
      const descriptors = state.descriptors.withBucket(prefix, bucket);
      const timelines = retainListedTimelines(state.timelines, prefix, bucket, previousBucket);
      return {
        descriptors,
        timelines,
        hiddenFromTrack: hidden
          ? state.hiddenFromTrack.withBucket(prefix, hidden)
          : state.hiddenFromTrack,
        pendingArchivedIds,
        archiveFenceByParent,
      };
    });
  },
  applyUpdate(serverId, payload) {
    set((state) => {
      if (payload.kind === "upsert") {
        const key = providerSubagentKey(
          serverId,
          payload.subagent.parentAgentId,
          payload.subagent.id,
        );
        let descriptors = state.descriptors;
        let hiddenFromTrack = state.hiddenFromTrack;
        const pendingArchivedIds = new Set(state.pendingArchivedIds);
        let archiveFenceByParent = state.archiveFenceByParent;
        const previous = descriptors.getItem(key);
        const incoming = payload.subagent;
        if (incoming.archivedAt != null) {
          pendingArchivedIds.delete(key);
          archiveFenceByParent = bumpArchiveFence(
            archiveFenceByParent,
            serverId,
            incoming.parentAgentId,
          );
          descriptors = descriptors.withItem(key, incoming);
        } else if (incoming.status === "running") {
          pendingArchivedIds.delete(key);
          hiddenFromTrack = hiddenFromTrack.withItem(key);
          descriptors = descriptors.withItem(key, incoming);
        } else {
          descriptors = descriptors.withItem(
            key,
            previous?.archivedAt != null
              ? { ...incoming, archivedAt: previous.archivedAt }
              : incoming,
          );
        }
        let timelines = state.timelines;
        const current = state.timelines.getItem(key);
        if (current && previous?.status !== incoming.status) {
          timelines = timelines.withItem(key, settleTimeline(current, descriptors.getItem(key)));
        }
        return {
          descriptors,
          timelines,
          hiddenFromTrack,
          pendingArchivedIds,
          archiveFenceByParent,
        };
      }
      if (payload.kind === "remove") {
        const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
        const descriptors = state.descriptors.withItem(key);
        const timelines = state.timelines.withItem(key);
        const pendingArchivedIds = new Set(state.pendingArchivedIds);
        pendingArchivedIds.delete(key);
        return { descriptors, timelines, pendingArchivedIds };
      }
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.getItem(key);
      // Only a loaded history (replaceTimeline) creates a transcript, so children
      // nobody opened do not accumulate live output.
      if (!existing) return state;
      if (existing.epoch && existing.epoch !== payload.epoch) {
        return state;
      }
      if (payload.seq <= existing.lastSeq) {
        return state;
      }
      const next = processAgentStreamEvent({
        currentTail: existing.tail,
        currentHead: existing.head,
        currentCursor: existing.cursor,
        hasAuthoritativeBaseline: existing.cursor !== undefined,
        event: { type: "timeline", provider: payload.provider, item: payload.item },
        timestamp: new Date(payload.timestamp),
        seq: payload.seq,
        epoch: payload.epoch,
      });
      const timelines = state.timelines.withItem(
        key,
        settleTimeline(
          {
            tail: next.tail,
            head: next.head,
            epoch: payload.epoch,
            lastSeq: payload.seq,
            cursor: next.cursor ?? existing.cursor,
            hasOlder: existing.hasOlder,
            needsRefresh:
              existing.needsRefresh ||
              next.sideEffects.some((effect) => effect.type === "catch_up"),
          },
          state.descriptors.getItem(key),
        ),
      );
      return { timelines };
    });
  },
  replaceTimeline(serverId, payload) {
    const provider = payload.provider ?? payload.descriptor?.provider ?? null;
    if (!provider) {
      return;
    }
    set((state) => {
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.getItem(key);
      const current = existing ?? EMPTY_TIMELINE;
      const { descriptors, pendingArchivedIds, archiveFenceByParent } = applyTimelineDescriptor(
        state,
        serverId,
        payload.parentAgentId,
        key,
        payload.descriptor,
      );
      // Normalize optional wire metadata at the child timeline boundary. Legacy
      // notices are complete singleton items; history always comes from a projected host.
      const entries = payload.rows.map((row) => ({
        ...row,
        provider,
        seqStart: row.seqStart ?? row.seq,
        seqEnd: row.seqEnd ?? row.seq,
      }));
      const result = processTimelineResponse({
        payload: {
          ...payload,
          agentId: payload.subagentId,
          projection: "projected",
          startCursor:
            payload.startCursor ??
            (entries.length ? { seq: Math.min(...entries.map((entry) => entry.seqStart)) } : null),
          endCursor:
            payload.endCursor ??
            (entries.length ? { seq: Math.max(...entries.map((entry) => entry.seqEnd)) } : null),
          entries,
        },
        currentTail: current.tail,
        currentHead: current.head,
        currentCursor: current.cursor,
        isInitializing: current.cursor === undefined,
        hasActiveInitDeferred: current.cursor === undefined,
        initRequestDirection: "tail",
        sendingClientMessageIds: [],
      });
      const timelines = state.timelines.withItem(
        key,
        settleTimeline(
          {
            tail: result.tail,
            head: result.head,
            epoch: payload.epoch,
            lastSeq:
              payload.reset || current.epoch !== payload.epoch
                ? (result.cursor?.endSeq ?? 0)
                : Math.max(current.lastSeq, result.cursor?.endSeq ?? 0),
            cursor: result.cursor ?? undefined,
            hasOlder:
              result.older === "unchanged" ? current.hasOlder : result.older === "available",
            needsRefresh:
              result.sideEffects.some((effect) => effect.type === "catch_up") &&
              (payload.hasNewer || current.lastSeq > (result.cursor?.endSeq ?? 0)),
          },
          descriptors.getItem(key),
        ),
      );
      return {
        descriptors,
        timelines,
        pendingArchivedIds,
        archiveFenceByParent,
      };
    });
  },
}));

export type ProviderSubagentArchiveClient = Pick<DaemonClient, "archiveProviderSubagents">;

export interface ArchiveProviderSubagentsOptimisticResult {
  archivedIds: string[];
  skippedIds: string[];
  dismissedIds: string[];
  failures: Array<{ id: string; error: unknown }>;
}

/**
 * Optimistically marks provider subagents pending archive in 1 frame and dispatches
 * `agent.provider_subagents.archive.request` (falling back to local hide on older daemons).
 */
export async function archiveProviderSubagentsOptimistic(input: {
  client: ProviderSubagentArchiveClient | null;
  supportsProviderSubagentArchive: boolean;
  serverId: string;
  parentAgentId: string;
  subagentIds: readonly string[];
  parentSubagentId?: string | null;
}): Promise<ArchiveProviderSubagentsOptimisticResult> {
  const ids = [...new Set(input.subagentIds)];
  if (ids.length === 0) {
    return { archivedIds: [], skippedIds: [], dismissedIds: [], failures: [] };
  }
  const store = useProviderSubagentStore.getState();
  // COMPAT(providerSubagentArchive): added in v0.23.0, remove after 2027-06-16.
  if (!input.supportsProviderSubagentArchive) {
    store.hideFromTrack(input.serverId, input.parentAgentId, ids);
    return { archivedIds: [], skippedIds: [], dismissedIds: ids, failures: [] };
  }
  store.markPendingArchive(input.serverId, input.parentAgentId, ids);
  if (!input.client) {
    const error = new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
    store.rollbackPendingArchive(input.serverId, input.parentAgentId, ids);
    return {
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: ids.map((id) => ({ id, error })),
    };
  }
  try {
    const result = await input.client.archiveProviderSubagents(input.parentAgentId, {
      subagentIds: ids,
      ...(input.parentSubagentId !== undefined ? { parentSubagentId: input.parentSubagentId } : {}),
    });
    const latest = useProviderSubagentStore.getState();
    latest.confirmArchived(input.serverId, input.parentAgentId, result.archived);
    const archivedSet = new Set(result.archived.map((item) => item.subagentId));
    const unarchivedIds = ids.filter((id) => !archivedSet.has(id));
    if (unarchivedIds.length > 0) {
      latest.rollbackPendingArchive(input.serverId, input.parentAgentId, unarchivedIds);
    }
    return {
      archivedIds: result.archived.map((item) => item.subagentId),
      skippedIds: result.skippedIds,
      dismissedIds: [],
      failures: [],
    };
  } catch (error) {
    useProviderSubagentStore
      .getState()
      .rollbackPendingArchive(input.serverId, input.parentAgentId, ids);
    return {
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: ids.map((id) => ({ id, error })),
    };
  }
}

/** Owns child history bootstrap and recovery while a pane observes the child. */
export async function loadOlderProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
}: {
  client: Pick<DaemonClient, "fetchProviderSubagentTimeline">;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  limit: number;
}): Promise<boolean> {
  const timeline = useProviderSubagentStore
    .getState()
    .timelines.getItem(providerSubagentKey(serverId, parentAgentId, subagentId));
  const seq = timeline?.cursor?.startSeq;
  if (!timeline?.hasOlder || !timeline.epoch || seq == null) return false;
  const payload = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
    direction: "before",
    cursor: { epoch: timeline.epoch, seq },
    limit,
    timeout: 10_000,
  });
  if (payload.error) return false;
  useProviderSubagentStore.getState().replaceTimeline(serverId, payload);
  return true;
}

export function observeProviderSubagentTimeline({
  client,
  serverId,
  parentAgentId,
  subagentId,
  limit,
  reportError,
}: {
  client: Pick<DaemonClient, "fetchProviderSubagentTimeline">;
  serverId: string;
  parentAgentId: string;
  subagentId: string;
  limit: number;
  reportError: (error: unknown) => void;
}): () => void {
  const key = providerSubagentKey(serverId, parentAgentId, subagentId);
  let active = true;
  let fetching = false;
  const refresh = async () => {
    if (!active || fetching) return;
    fetching = true;
    let succeeded = false;
    try {
      const payload = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
        direction: "tail",
        limit,
      });
      if (active) useProviderSubagentStore.getState().replaceTimeline(serverId, payload);
      succeeded = true;
    } catch (error) {
      // Reopening the pane or a reconnect re-runs the observer, which retries a disconnected read.
      if (!(error instanceof DaemonConnectionError)) throw error;
    } finally {
      fetching = false;
      if (
        succeeded &&
        active &&
        useProviderSubagentStore.getState().timelines.getItem(key)?.needsRefresh
      )
        requestRefresh();
    }
  };
  const requestRefresh = () => {
    void refresh().catch(reportError);
  };
  const unsubscribe = useProviderSubagentStore.subscribe((state) => {
    if (state.timelines.getItem(key)?.needsRefresh) requestRefresh();
  });
  requestRefresh();
  return () => {
    active = false;
    unsubscribe();
  };
}
