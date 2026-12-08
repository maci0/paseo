import { getAgentStatusPriority } from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { resolveStoredAgentUpdatedAtMs } from "../persistence-hooks.js";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";

/**
 * Which background agents a discovery read admits. An agent is effectively background when
 * it or its workspace is background.
 * - `false`: none, the default for lists.
 * - `true`: all of them.
 * - `"workspaces"`: only agents in background workspaces.
 *   COMPAT(backgroundAgents): added in v0.15.0, remove after 2027-05-03 once client floor
 *   >= v0.15.0. Inclusive reads from sources without `background_agents` use it: older apps
 *   replicate inclusively and auto-open a tab for every root agent.
 */
export type BackgroundVisibility = boolean | "workspaces";

interface AgentDirectoryFilter {
  /** An existing set is borrowed for the duration of the request. */
  workspaceIds?: Iterable<string>;
  /** Activity reducers consume agent records without requiring workspace request order. */
  workspaceOrder?: "storage";
  /** Include parent chains by ID for workspace root classification. */
  includeAncestors?: boolean;
  labels?: Record<string, string>;
  includeArchived?: boolean;
  includeBackground?: BackgroundVisibility;
  includeUnavailablePersisted?: boolean;
}

export type AgentDirectoryCandidate =
  | AgentSnapshotPayload
  | {
      stored: StoredAgentRecord;
      snapshot(): AgentSnapshotPayload;
    };

class StoredCandidate {
  private projected?: AgentSnapshotPayload;

  constructor(
    readonly stored: StoredAgentRecord,
    private readonly project: (record: StoredAgentRecord) => AgentSnapshotPayload,
  ) {}

  snapshot(): AgentSnapshotPayload {
    return (this.projected ??= this.project(this.stored));
  }
}

export function candidateSnapshot(candidate: AgentDirectoryCandidate): AgentSnapshotPayload {
  return "stored" in candidate ? candidate.snapshot() : candidate;
}

export function candidateUpdatedAtMs(candidate: AgentDirectoryCandidate): number {
  return "stored" in candidate
    ? resolveStoredAgentUpdatedAtMs(candidate.stored)
    : Date.parse(candidate.updatedAt);
}

export function candidateStatusPriority(candidate: AgentDirectoryCandidate): number {
  if ("stored" in candidate && candidate.stored.archivedAt) {
    // Archived snapshots have no pending permissions or live background work.
    const record = candidate.stored;
    return getAgentStatusPriority({
      status: record.lastStatus,
      requiresAttention: record.requiresAttention,
      attentionReason: record.attentionReason,
    });
  }
  const agent = candidateSnapshot(candidate);
  return getAgentStatusPriority({
    status: agent.status,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
    backgroundWork: agent.backgroundWork,
  });
}

interface DiscoverableAgent {
  workspaceId?: string;
  internal?: boolean;
  background?: boolean;
}

/** Public agent discovery owns background visibility for live and durable records. */
export class AgentDirectory {
  constructor(
    private readonly deps: {
      manager: Pick<AgentManager, "listAgents">;
      storage: Pick<
        AgentStorage,
        "get" | "listActive" | "listByWorkspaces" | "lastUserMessageAtByWorkspace"
      > &
        Partial<Pick<AgentStorage, "archivedListingBatches">>;
      workspaces: Pick<WorkspaceRegistry, "get">;
      projectLive(agent: ManagedAgent): Promise<AgentSnapshotPayload>;
      projectStored(
        record: StoredAgentRecord,
        providers: ReadonlySet<string>,
      ): AgentSnapshotPayload;
      isProviderVisible(provider: string): boolean;
      registeredProviders(): readonly string[];
    },
  ) {}

  /** Human prompt recency includes archived/unavailable agents without projecting their UI payloads. */
  async workspaceLastUserMessageTimes(
    workspaceIds?: Iterable<string>,
  ): Promise<Map<string, string>> {
    const requested =
      workspaceIds instanceof Set ? workspaceIds : workspaceIds && new Set(workspaceIds);
    const live = this.deps.manager.listAgents();
    const times = new Map(
      await this.deps.storage.lastUserMessageAtByWorkspace(requested, {
        excludeAgentIds: live.map((agent) => agent.id),
        workspaceOrder: "storage",
      }),
    );
    for (const agent of live) {
      if (agent.internal || agent.background || !agent.workspaceId || !agent.lastUserMessageAt)
        continue;
      if (requested && !requested.has(agent.workspaceId)) continue;
      const at = agent.lastUserMessageAt.toISOString();
      if (at > (times.get(agent.workspaceId) ?? "")) times.set(agent.workspaceId, at);
    }
    return times;
  }

  async includes(
    agent: DiscoverableAgent,
    visibility: BackgroundVisibility = false,
  ): Promise<boolean> {
    if (visibility !== false || agent.internal || agent.background) {
      return admits(agent, false, visibility);
    }
    const workspace = agent.workspaceId ? await this.deps.workspaces.get(agent.workspaceId) : null;
    return admits(agent, workspace?.background === true, visibility);
  }

  private async appendAncestors(
    live: ManagedAgent[],
    selectedLive: ManagedAgent[],
    records: StoredAgentRecord[],
  ): Promise<void> {
    const pending = [...selectedLive, ...records];
    const selectedIds = new Set(pending.map((agent) => agent.id));
    let liveById: Map<string, ManagedAgent> | undefined;
    for (const agent of pending) {
      const parentId = getParentAgentIdFromLabels(agent.labels);
      if (!parentId || selectedIds.has(parentId)) continue;
      selectedIds.add(parentId);
      liveById ??= new Map(live.map((entry) => [entry.id, entry]));
      const liveParent = liveById.get(parentId);
      if (liveParent) {
        pending.push(liveParent);
        selectedLive.push(liveParent);
      } else {
        const storedParent = await this.deps.storage.get(parentId);
        if (storedParent) {
          pending.push(storedParent);
          records.push(storedParent);
        }
      }
    }
  }

  async list(filter?: AgentDirectoryFilter): Promise<AgentSnapshotPayload[]> {
    return (await this.listCandidates(filter)).map(candidateSnapshot);
  }

  private async readBackgroundWorkspaces(agentGroups: DiscoverableAgent[][]) {
    const backgroundWorkspaceIds = new Set<string>();
    const workspaceIds = new Set<string>();
    for (const agents of agentGroups) {
      for (const agent of agents) {
        if (agent.workspaceId && !agent.internal && !agent.background) {
          workspaceIds.add(agent.workspaceId);
        }
      }
    }
    const batch: string[] = [];
    const resolveBatch = async () => {
      const resolved = await Promise.all(batch.map((id) => this.deps.workspaces.get(id)));
      for (const [index, workspace] of resolved.entries()) {
        if (workspace?.background) backgroundWorkspaceIds.add(batch[index]!);
      }
      batch.length = 0;
    };
    for (const id of workspaceIds) {
      batch.push(id);
      if (batch.length === 256) await resolveBatch();
    }
    if (batch.length > 0) await resolveBatch();
    return backgroundWorkspaceIds;
  }

  async listCandidates(filter?: AgentDirectoryFilter): Promise<AgentDirectoryCandidate[]> {
    const workspaceIds = filter?.workspaceIds;
    const requested =
      workspaceIds instanceof Set ? workspaceIds : workspaceIds && new Set(workspaceIds);
    const live = this.deps.manager.listAgents();
    const records = requested
      ? await this.deps.storage.listByWorkspaces(requested, filter)
      : await this.deps.storage.listActive(filter);
    for await (const batch of this.selectCandidateBatches(
      [records],
      filter,
      requested ?? null,
      live,
    ))
      return batch;
    return [];
  }

  async archivedCandidateBatches(
    filter: AgentDirectoryFilter,
    byUpdatedAt?: Parameters<AgentStorage["archivedListingBatches"]>[0],
    search?: {
      query: string;
      getPlacement: (
        workspaceId: string | undefined,
      ) => ProjectPlacementPayload | null | Promise<ProjectPlacementPayload | null>;
    },
    signal?: AbortSignal,
  ): Promise<
    | (AsyncIterable<AgentDirectoryCandidate[]> & {
        historyBoundary?: () => { updatedAt: number; id?: string };
      })
    | null
  > {
    const matches = search && prepareAgentHistoryQuery(search.query);
    const records = await this.deps.storage.archivedListingBatches?.(
      byUpdatedAt,
      search && matches
        ? async (workspaceId) => {
            signal?.throwIfAborted();
            const project = await search.getPlacement(workspaceId);
            return project !== null && matches({ agent: {}, project });
          }
        : undefined,
      signal,
    );
    if (!records) return null;
    const candidates = this.selectCandidateBatches(records, filter, null);
    return Object.assign(candidates, { historyBoundary: records.historyBoundary });
  }

  private async *selectCandidateBatches(
    batches: Iterable<StoredAgentRecord[]> | AsyncIterable<StoredAgentRecord[]>,
    filter: AgentDirectoryFilter | undefined,
    requested: Set<string> | null,
    live = this.deps.manager.listAgents(),
  ): AsyncIterable<AgentDirectoryCandidate[]> {
    const liveIds = new Set(live.map((agent) => agent.id));
    const labels = Object.entries(filter?.labels ?? {});
    const visibility = filter?.includeBackground ?? false;
    const selectedLive = requested
      ? live.filter((agent) => requested.has(agent.workspaceId ?? ""))
      : live;
    const matches = (
      agent: DiscoverableAgent & { archivedAt?: string | null; labels?: Record<string, string> },
      backgroundWorkspaceIds: ReadonlySet<string> | null,
    ) =>
      (filter?.includeArchived || !agent.archivedAt) &&
      admits(
        agent,
        agent.workspaceId !== undefined && backgroundWorkspaceIds?.has(agent.workspaceId) === true,
        visibility,
      ) &&
      labels.every(([key, value]) => agent.labels?.[key] === value);
    const providers = new Set(this.deps.registeredProviders());
    const storedProviderVisible = (provider: string) =>
      this.deps.isProviderVisible(provider) &&
      (filter?.includeUnavailablePersisted || providers.has(provider));
    const projectStored = (record: StoredAgentRecord) => this.deps.projectStored(record, providers);
    const projectVisibleLive = async (background: ReadonlySet<string> | null) => {
      const active = await Promise.all(
        selectedLive
          .filter((agent) => matches(agent, background))
          .map((agent) => this.deps.projectLive(agent)),
      );
      return active.filter(
        (agent) => matches(agent, background) && this.deps.isProviderVisible(agent.provider),
      );
    };
    // The array-backed path can deduplicate live and stored workspace lookups.
    let sentLive = false;
    for await (const records of batches) {
      if (filter?.includeAncestors && requested) {
        await this.appendAncestors(live, selectedLive, records);
      }
      const background =
        visibility === false
          ? await this.readBackgroundWorkspaces([sentLive ? [] : selectedLive, records])
          : null;
      const candidates: AgentDirectoryCandidate[] = sentLive
        ? []
        : await projectVisibleLive(background);
      sentLive = true;
      for (const record of records) {
        if (
          !liveIds.has(record.id) &&
          matches(record, background) &&
          storedProviderVisible(record.provider)
        ) {
          candidates.push(new StoredCandidate(record, projectStored));
        }
      }
      yield candidates;
    }
    if (!sentLive) {
      const background =
        visibility === false ? await this.readBackgroundWorkspaces([selectedLive]) : null;
      yield await projectVisibleLive(background);
    }
  }
}

function admits(
  agent: DiscoverableAgent,
  inBackgroundWorkspace: boolean,
  visibility: BackgroundVisibility,
): boolean {
  if (agent.internal) return false;
  if (agent.background) return visibility === true;
  return !inBackgroundWorkspace || visibility !== false;
}
