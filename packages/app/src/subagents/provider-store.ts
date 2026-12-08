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
  trackParent(serverId: string, parentAgentId: string): void;
  hideFromTrack(serverId: string, parentAgentId: string, subagentIds: readonly string[]): void;
  replaceList(
    serverId: string,
    parentAgentId: string,
    subagents: ProviderSubagentDescriptorPayload[],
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
  const request = client
    .listProviderSubagents(parentAgentId)
    .then((payload) => {
      useProviderSubagentStore.getState().replaceList(serverId, parentAgentId, payload.subagents);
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

export const useProviderSubagentStore = create<ProviderSubagentState>((set, get) => ({
  descriptors: new ProviderChildIndex(),
  timelines: new ProviderChildIndex(),
  hiddenFromTrack: new ProviderChildIndex(),
  trackedParents: new Map(),
  trackParent(serverId, parentAgentId) {
    const tracked = get().trackedParents;
    let parents = tracked.get(serverId);
    if (!parents) {
      parents = new Set();
      tracked.set(serverId, parents);
    }
    parents.add(parentAgentId);
  },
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
  replaceList(serverId, parentAgentId, subagents) {
    set((state) => {
      const prefix = parentPrefix(serverId, parentAgentId);
      const bucket = new Map<string, ProviderSubagentDescriptorPayload>();
      const previousHidden = state.hiddenFromTrack.get(prefix);
      let hidden: Map<string, true> | undefined;
      for (const subagent of subagents) {
        const key = providerSubagentKey(serverId, parentAgentId, subagent.id);
        bucket.set(key, subagent);
        if (subagent.status === "running" && previousHidden?.has(key)) {
          (hidden ??= new Map(previousHidden)).delete(key);
        }
      }
      const descriptors = state.descriptors.withBucket(prefix, bucket);
      const previousBucket = state.descriptors.get(prefix);
      const currentTimelines = state.timelines.get(prefix);
      let timelines = state.timelines;
      if (currentTimelines) {
        const retained = new Map<string, ProviderSubagentTimelineState>();
        for (const [key, current] of currentTimelines) {
          const subagent = bucket.get(key);
          if (!subagent) continue;
          retained.set(
            key,
            previousBucket?.get(key)?.status === subagent.status
              ? current
              : settleTimeline(current, subagent),
          );
        }
        timelines = timelines.withBucket(prefix, retained);
      }
      return {
        descriptors,
        timelines,
        hiddenFromTrack: hidden
          ? state.hiddenFromTrack.withBucket(prefix, hidden)
          : state.hiddenFromTrack,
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
        const hiddenFromTrack =
          payload.subagent.status === "running"
            ? state.hiddenFromTrack.withItem(key)
            : state.hiddenFromTrack;
        const previous = state.descriptors.getItem(key);
        const descriptors = state.descriptors.withItem(key, payload.subagent);
        let timelines = state.timelines;
        const current = state.timelines.getItem(key);
        if (current && previous?.status !== payload.subagent.status) {
          timelines = timelines.withItem(key, settleTimeline(current, payload.subagent));
        }
        return { descriptors, timelines, hiddenFromTrack };
      }
      if (payload.kind === "remove") {
        const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
        const descriptors = state.descriptors.withItem(key);
        const timelines = state.timelines.withItem(key);
        return { descriptors, timelines };
      }
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.getItem(key);
      if (existing?.epoch && existing.epoch !== payload.epoch) {
        return state;
      }
      const current = existing ?? EMPTY_TIMELINE;
      if (payload.seq <= current.lastSeq) {
        return state;
      }
      const next = processAgentStreamEvent({
        currentTail: current.tail,
        currentHead: current.head,
        currentCursor: current.cursor,
        hasAuthoritativeBaseline: current.cursor !== undefined,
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
            cursor: next.cursor ?? current.cursor,
            hasOlder: current.hasOlder,
            needsRefresh:
              current.needsRefresh || next.sideEffects.some((effect) => effect.type === "catch_up"),
          },
          state.descriptors.getItem(key),
        ),
      );
      return { timelines };
    });
  },
  replaceTimeline(serverId, payload) {
    const provider = payload.provider;
    if (!provider) {
      return;
    }
    set((state) => {
      const key = providerSubagentKey(serverId, payload.parentAgentId, payload.subagentId);
      const existing = state.timelines.getItem(key);
      const current = existing ?? EMPTY_TIMELINE;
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
          state.descriptors.getItem(key),
        ),
      );
      return { timelines };
    });
  },
}));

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
      // A later stream update or reopening the pane retries a disconnected read.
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
