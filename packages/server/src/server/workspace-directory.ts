import { parseWorkspaceObservationTimestamp } from "./workspace-observation-time.js";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import type pino from "pino";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "./messages.js";
import {
  deriveAgentStateBucket,
  isAgentRunning,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { SortablePager } from "./pagination/sortable-pager.js";
import { listActiveWorkspacesForProject, resolveProjectDisplayName } from "./workspace-registry.js";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  WorkspaceActivityRecord,
  WorkspaceObservationRecord,
  WorkspaceRegistry,
} from "./workspace-registry.js";
import {
  deriveTerminalActivityStatusBucket,
  type TerminalActivity,
} from "@getpaseo/protocol/terminal-activity";
import type { ProviderSubagentDescriptor } from "./agent/provider-subagents/store.js";

const FETCH_WORKSPACES_SORT_KEYS = [
  "status_priority",
  "activity_at",
  "name",
  "project_id",
] as const;

/**
 * Per-workspace bucket history. Drives the priority-unmasking semantic for
 * `statusEnteredAt`: when the winning bucket changes from a higher-priority
 * mask to a lower-priority bucket, the new entry time is the unmask time
 * (i.e., the moment the higher-priority bucket cleared), not when the
 * underlying agent originally entered the lower-priority bucket. A fresh
 * workspace enters its initial `done` bucket at creation time, even before any
 * agent or terminal contributes activity.
 */
interface WorkspaceBucketHistoryEntry {
  bucket: WorkspaceStateBucket;
  enteredAt: string;
}

interface WorkspaceBucketTimestampEntry {
  bucket: WorkspaceStateBucket;
  changedAtIso: string;
}

type FetchWorkspacesRequestMessage = Extract<
  SessionInboundMessage,
  { type: "fetch_workspaces_request" }
>;
type FetchWorkspacesRequestFilter = NonNullable<FetchWorkspacesRequestMessage["filter"]>;
type FetchWorkspacesRequestSort = NonNullable<FetchWorkspacesRequestMessage["sort"]>[number];
type FetchWorkspacesResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"];
type FetchWorkspacesResponseEntry = FetchWorkspacesResponsePayload["entries"][number];
type FetchWorkspacesResponsePageInfo = FetchWorkspacesResponsePayload["pageInfo"];
type WorkspaceProjectDescriptor = FetchWorkspacesResponsePayload["emptyProjects"][number];

export type WorkspaceUpdatesFilter = FetchWorkspacesRequestFilter;

export type ProviderSubagentWorkspaceActivity = Pick<
  ProviderSubagentDescriptor,
  "parentAgentId" | "status" | "updatedAt"
>;

type WorkspacePageFields = Pick<
  WorkspaceDescriptorPayload,
  | "id"
  | "projectId"
  | "status"
  | "activityAt"
  | "background"
  | "createdAt"
  | "lastUserMessageAt"
  | "archivingAt"
  | "statusEnteredAt"
> & { name?: string };

type WorkspaceStatusLookup = (id: string) => Pick<WorkspacePageFields, "status"> | undefined;

type WorkspacePageCandidate = WorkspaceDescriptorPayload | WorkspacePagePreview;

type WorkspacePagePreview = WorkspacePageFields & {
  record: PersistedWorkspaceRecord;
  projectRecord: PersistedProjectRecord | null;
};

export interface WorkspaceDirectoryDeps {
  logger: pino.Logger;
  projectRegistry: {
    list(): Promise<PersistedProjectRecord[]>;
    get?(id: string): Promise<PersistedProjectRecord | null>;
  };
  workspaceRegistry: Pick<
    WorkspaceRegistry,
    | "listActive"
    | "listActiveForProject"
    | "hasVisibleWorkspaceForProject"
    | "listColdProjectActivity"
    | "listColdObservationRecords"
    | "get"
    | "getMany"
    | "isPublicationDeferred"
  >;
  getArchivingAt(workspaceId: string): string | null;
  listAgentPayloads(workspaceIds?: Iterable<string>): Promise<AgentSnapshotPayload[]>;
  workspaceLastUserMessageTimes(
    workspaceIds?: Iterable<string>,
  ): Promise<ReadonlyMap<string, string>>;
  listProviderSubagentActivity(
    parentIds?: Iterable<string>,
  ): Promise<ProviderSubagentWorkspaceActivity[]>;
  listTerminalActivityContributions(
    workspaceIds?: ReadonlySet<string>,
  ): Promise<Array<{ cwd: string; workspaceId?: string; activity: TerminalActivity | null }>>;
  isProviderVisibleToClient(provider: string): boolean;
  resolveWorkspaceName(
    workspace: PersistedWorkspaceRecord,
    options: { includeGitData: boolean },
  ): string;
  /** The descriptor starts with done status and no activity before activity aggregation. */
  workspacePagePreview?: boolean;
  buildWorkspaceDescriptor(input: {
    workspace: PersistedWorkspaceRecord;
    projectRecord?: PersistedProjectRecord | null;
    includeGitData: boolean;
    includeScripts?: boolean;
  }): Promise<WorkspaceDescriptorPayload>;
  workspaceScriptsSnapshot?(
    workspace: PersistedWorkspaceRecord,
  ): Promise<WorkspaceDescriptorPayload["scripts"]>;
}

/**
 * Git facts (branch, diff, dirty, PR) belong to a checkout on disk, not to a
 * workspace identity. Every workspace whose own cwd is that checkout re-derives
 * its git facts from the same folder. This returns the ids of those workspaces
 * so a git change can fan out to all of them. This is git-fact display, NOT
 * ownership: do not use it to decide which workspace owns an arbitrary path.
 */
export function workspaceIdsOnCheckout(
  workspaces: Iterable<PersistedWorkspaceRecord>,
  cwd: string,
): string[] {
  const resolvedCwd = resolve(cwd);
  return Array.from(workspaces)
    .filter((workspace) => !workspace.archivedAt && resolve(workspace.cwd) === resolvedCwd)
    .map((workspace) => workspace.workspaceId);
}

export async function registeredWorkspaceIdsOnCheckout(
  registry: WorkspaceRegistry,
  cwd: string,
): Promise<string[]> {
  if (!registry.listAtPath) return workspaceIdsOnCheckout(await registry.listActive(), cwd);
  return (await registry.listAtPath(cwd))
    .filter((workspace) => !workspace.archivedAt)
    .map((workspace) => workspace.workspaceId);
}

export function workspaceIdsForProjects(
  workspaces: Iterable<PersistedWorkspaceRecord>,
  projectIds: ReadonlySet<string>,
): string[] {
  const workspaceIds = new Set<string>();
  for (const workspace of workspaces) {
    if (projectIds.has(workspace.projectId)) workspaceIds.add(workspace.workspaceId);
  }
  return Array.from(workspaceIds);
}

function activeWorkspaceRecords<T extends { projectId: string; archivedAt?: string | null }>(
  workspaces: T[],
  projects: PersistedProjectRecord[],
): T[] {
  const archivedProjects = new Set(
    projects.filter((project) => project.archivedAt).map((project) => project.projectId),
  );
  return workspaces.filter(
    (workspace) => !workspace.archivedAt && !archivedProjects.has(workspace.projectId),
  );
}

function matchesWorkspaceFilterFields(input: {
  id: string;
  projectId: string;
  background: boolean;
  getName: () => string;
  filter: FetchWorkspacesRequestFilter | undefined;
}): boolean {
  const { id, projectId, background, getName, filter } = input;
  if (background && filter?.includeBackground !== true && filter?.query !== id) {
    return false;
  }
  if (!filter) {
    return true;
  }

  const projectIdFilter = filter.projectId?.trim();
  if (projectIdFilter && projectIdFilter.length > 0) {
    if (projectId !== projectIdFilter) {
      return false;
    }
  }

  const queryFilter = filter.query?.trim();
  if (queryFilter && queryFilter.length > 0) {
    const query = queryFilter.toLocaleLowerCase();
    if (
      !id.toLocaleLowerCase().includes(query) &&
      !projectId.toLocaleLowerCase().includes(query) &&
      !getName().toLocaleLowerCase().includes(query)
    ) {
      return false;
    }
  }

  return true;
}

export class WorkspaceDirectory {
  /**
   * Per-workspace last-seen winning bucket + entered-at. Persists across
   * `buildDescriptorMap` calls inside the daemon process; reset on cold start.
   * Server-private; never crosses the wire.
   */
  // Inactive workspaces need only the timestamp of their current done bucket.
  private readonly bucketHistoryByWorkspaceId = new Map<
    string,
    WorkspaceBucketHistoryEntry | string
  >();

  private readonly pager = new SortablePager<
    WorkspacePageCandidate,
    FetchWorkspacesRequestSort["key"]
  >({
    validKeys: FETCH_WORKSPACES_SORT_KEYS,
    defaultSort: [{ key: "activity_at", direction: "desc" }],
    label: "fetch_workspaces",
    getId: (workspace) => workspace.id,
    getSortValue: (workspace, key) => {
      switch (key) {
        case "status_priority":
          return getWorkspaceStateBucketPriority(workspace.status);
        case "activity_at":
          return workspace.activityAt ? Date.parse(workspace.activityAt) : null;
        case "name":
          return workspace.name?.toLocaleLowerCase() ?? null;
        case "project_id":
          return workspace.projectId.toLocaleLowerCase();
        default:
          throw new Error("unreachable");
      }
    },
  });

  private readonly activityPager = new SortablePager<
    WorkspaceActivityRecord,
    FetchWorkspacesRequestSort["key"]
  >({
    validKeys: FETCH_WORKSPACES_SORT_KEYS,
    defaultSort: [{ key: "activity_at", direction: "desc" }],
    label: "fetch_workspaces",
    getId: (workspace) => workspace.workspaceId,
    getSortValue: () => null,
  });

  constructor(private readonly deps: WorkspaceDirectoryDeps) {}

  async buildDescriptorMap(options: {
    includeGitData: boolean;
    workspaceIds?: Iterable<string>;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    const requestedIds = options.workspaceIds ? new Set(options.workspaceIds) : undefined;
    if (requestedIds && requestedIds.size === 0) {
      return new Map();
    }
    const [persistedWorkspaces, persistedProjects] = requestedIds
      ? await this.readRequestedRecords([...requestedIds])
      : await Promise.all([
          this.deps.workspaceRegistry.listActive(),
          this.deps.projectRegistry.list(),
        ]);
    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
    );
    return this.buildDescriptorsForRecords({
      activeRecords,
      persistedProjects,
      includeGitData: options.includeGitData,
      requestedIds,
    });
  }

  private async readRequestedRecords(ids: readonly string[]) {
    const { workspaceRegistry, projectRegistry } = this.deps;
    const workspaces = workspaceRegistry.getMany
      ? await workspaceRegistry.getMany(ids)
      : (await Promise.all(ids.map((id) => workspaceRegistry.get(id)))).filter(
          (record): record is PersistedWorkspaceRecord => record !== null,
        );
    const getProject = projectRegistry.get?.bind(projectRegistry);
    if (!getProject) return [workspaces, await projectRegistry.list()] as const;
    const projects = await Promise.all(
      Array.from(new Set(workspaces.map((record) => record.projectId)), getProject),
    );
    return [
      workspaces,
      projects.filter((record): record is PersistedProjectRecord => record !== null),
    ] as const;
  }

  private async buildDescriptorsForRecords(options: {
    activeRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    includeGitData: boolean;
    includeScripts?: boolean;
    requestedIds: Set<string> | undefined;
  }): Promise<Map<string, WorkspaceDescriptorPayload>> {
    const { activeRecords, persistedProjects, includeGitData, includeScripts, requestedIds } =
      options;
    const includedWorkspaces = requestedIds
      ? activeRecords.filter((workspace) => requestedIds.has(workspace.workspaceId))
      : activeRecords;
    if (includedWorkspaces.length === 0) {
      return new Map();
    }

    const [activity, lastUserMessageTimes] = await Promise.all([
      this.readWorkspaceActivity(requestedIds),
      this.deps.workspaceLastUserMessageTimes(requestedIds),
    ]);
    const activeProjects = activeProjectsById(persistedProjects);
    const descriptorsByWorkspaceId = new Map<string, WorkspaceDescriptorPayload>();
    // Bound pending descriptor and script reads independently of registry size.
    for (let start = 0; start < includedWorkspaces.length; start += 256) {
      const batch = includedWorkspaces.slice(start, start + 256);
      const descriptors = await Promise.all(
        batch.map((workspace) =>
          this.deps.buildWorkspaceDescriptor({
            workspace,
            projectRecord: activeProjects.get(workspace.projectId) ?? null,
            includeGitData,
            ...(includeScripts === false ? { includeScripts: false } : {}),
          }),
        ),
      );
      for (let index = 0; index < batch.length; index++) {
        const workspace = batch[index]!;
        const workspaceId = workspace.workspaceId;
        const descriptor = { ...descriptors[index]! };
        descriptor.createdAt = workspace.createdAt;
        descriptor.lastUserMessageAt = lastUserMessageTimes.get(workspaceId) ?? null;
        descriptor.archivingAt = this.deps.getArchivingAt(workspaceId);
        descriptorsByWorkspaceId.set(workspaceId, descriptor);
      }
    }

    const { updateStatus } = this.workspaceStatusUpdater(activity, (id) =>
      descriptorsByWorkspaceId.get(id),
    );
    for (const [workspaceId, descriptor] of descriptorsByWorkspaceId) {
      updateStatus(workspaceId, descriptor);
    }
    return descriptorsByWorkspaceId;
  }

  private async readWorkspaceActivity(requestedIds: Set<string> | undefined) {
    const agentPayloads = this.deps.listAgentPayloads(requestedIds);
    const providerActivity = requestedIds
      ? agentPayloads.then((agents) => {
          const parentIds = function* () {
            for (const agent of agents) yield agent.id;
          };
          return this.deps.listProviderSubagentActivity(parentIds());
        })
      : this.deps.listProviderSubagentActivity();
    const [agents, providerSubagentActivity, terminalContributions] = await Promise.all([
      agentPayloads,
      providerActivity,
      this.deps.listTerminalActivityContributions(requestedIds),
    ]);
    return { agents, providerSubagentActivity, terminalContributions };
  }

  private workspaceStatusUpdater(
    {
      agents,
      terminalContributions,
      providerSubagentActivity,
    }: Awaited<ReturnType<WorkspaceDirectory["readWorkspaceActivity"]>>,
    descriptorFor: WorkspaceStatusLookup,
  ) {
    const { activeAgents, activeAgentsById, contributingAgentsByWorkspaceId } =
      indexWorkspaceActivityAgents(
        agents,
        (provider) => this.deps.isProviderVisibleToClient(provider),
        providerSubagentActivity.length > 0,
      );
    const roots = new Map<string, AgentSnapshotPayload | null>();
    const resolveRoot = (agent: AgentSnapshotPayload) =>
      resolveWorkspaceRootAgent(agent, activeAgentsById, roots);
    this.applyAgentBucketContributions({
      activeAgents,
      resolveRoot,
      descriptorFor,
    });

    // Terminal activity contributions: working terminal → running bucket.
    const activityEntriesByWorkspaceId = this.applyTerminalContributions(
      terminalContributions,
      descriptorFor,
    );
    this.applyProviderSubagentContributions({
      activeAgentsById,
      resolveRoot,
      providerSubagentActivity,
      descriptorFor,
      activityEntriesByWorkspaceId,
    });

    const nowIso = new Date().toISOString();
    const hasContributingAgents = contributingAgentsByWorkspaceId.size > 0;
    const hasActivityEntries = activityEntriesByWorkspaceId.size > 0;
    const history = this.bucketHistoryByWorkspaceId;
    const observeIdle = (workspaceId: string, createdAt: string | undefined) => {
      const previous = history.get(workspaceId);
      if (typeof previous === "string") return previous;
      const enteredAt = previous ? nowIso : createdAt || null;
      if (enteredAt !== null) history.set(workspaceId, enteredAt);
      return enteredAt;
    };
    const updateStatus = (
      workspaceId: string,
      descriptor: Pick<WorkspacePageFields, "status" | "createdAt" | "statusEnteredAt">,
    ) => {
      const contributingAgents = hasContributingAgents
        ? contributingAgentsByWorkspaceId.get(workspaceId)
        : undefined;
      const activityEntries = hasActivityEntries
        ? activityEntriesByWorkspaceId.get(workspaceId)
        : undefined;
      if (!contributingAgents?.length && !activityEntries?.length) {
        descriptor.statusEnteredAt = observeIdle(workspaceId, descriptor.createdAt);
        return;
      }
      const previous = history.get(workspaceId);
      const result = this.resolveStatusEnteredAt({
        workspaceId,
        winningBucket: descriptor.status,
        contributingAgents: contributingAgents ?? [],
        activityEntries: activityEntries ?? [],
        previous:
          typeof previous === "string"
            ? { bucket: "done", enteredAt: previous }
            : (previous ?? null),
        nowIso,
      });
      descriptor.statusEnteredAt = result.statusEnteredAt;
      if (result.recordUpdate) {
        this.bucketHistoryByWorkspaceId.set(
          workspaceId,
          result.recordUpdate.bucket === "done"
            ? result.recordUpdate.enteredAt
            : result.recordUpdate,
        );
      }
    };
    return {
      updateStatus,
      observeIdle: hasContributingAgents || hasActivityEntries ? undefined : observeIdle,
    };
  }

  private async buildPagePreviews(
    selectedRecords: PersistedWorkspaceRecord[],
    persistedProjects: PersistedProjectRecord[],
    requestedIds: Set<string> | undefined,
    resolveNames: boolean,
    activityRecords?: WorkspaceActivityRecord[],
  ): Promise<WorkspacePagePreview[]> {
    const activity = await this.readWorkspaceActivity(requestedIds);
    const projects = activeProjectsById(persistedProjects);
    // Only workspaces reached by an activity source need an entry in this map.
    const statuses = new Map<string, Pick<WorkspacePageFields, "status">>();
    const { updateStatus, observeIdle } = this.workspaceStatusUpdater(activity, (id) => {
      let status = statuses.get(id);
      if (!status) {
        status = { status: "done" };
        statuses.set(id, status);
      }
      return status;
    });
    const hasStatuses = statuses.size > 0;
    const toPreview = (record: PersistedWorkspaceRecord): WorkspacePagePreview => {
      const id = record.workspaceId;
      const preview: WorkspacePagePreview = {
        id,
        projectId: record.projectId,
        name: resolveNames
          ? this.deps.resolveWorkspaceName(record, { includeGitData: true })
          : undefined,
        background: record.background,
        status: (hasStatuses ? statuses.get(id)?.status : undefined) ?? "done",
        activityAt: null,
        archivingAt: this.deps.getArchivingAt(id),
        statusEnteredAt: null,
        createdAt: record.createdAt,
        record,
        projectRecord: projects.get(record.projectId) ?? null,
      };
      return preview;
    };
    if (!activityRecords) {
      return selectedRecords.map((record) => {
        const preview = toPreview(record);
        updateStatus(preview.id, preview);
        return preview;
      });
    }

    const page = selectedRecords.map(toPreview);
    if (observeIdle) {
      for (const record of activityRecords) observeIdle(record.workspaceId, record.createdAt);
      for (const preview of page) updateStatus(preview.id, preview);
      return page;
    }
    const byId = new Map(page.map((row) => [row.id, row]));
    const scratch: Pick<WorkspacePageFields, "status" | "createdAt" | "statusEnteredAt"> = {
      status: "done",
      statusEnteredAt: null,
    };
    for (const record of activityRecords) {
      const preview = byId.get(record.workspaceId);
      if (preview) {
        updateStatus(record.workspaceId, preview);
      } else {
        scratch.status =
          (hasStatuses ? statuses.get(record.workspaceId)?.status : undefined) ?? "done";
        scratch.createdAt = record.createdAt;
        updateStatus(record.workspaceId, scratch);
      }
    }
    return page;
  }

  private applyProviderSubagentContributions(params: {
    activeAgentsById: ReadonlyMap<string, AgentSnapshotPayload>;
    resolveRoot: (agent: AgentSnapshotPayload) => AgentSnapshotPayload | null;
    providerSubagentActivity: ProviderSubagentWorkspaceActivity[];
    descriptorFor: WorkspaceStatusLookup;
    activityEntriesByWorkspaceId: Map<string, WorkspaceBucketTimestampEntry[]>;
  }): void {
    const {
      activeAgentsById,
      resolveRoot,
      providerSubagentActivity,
      descriptorFor,
      activityEntriesByWorkspaceId,
    } = params;

    for (const subagent of providerSubagentActivity) {
      if (subagent.status !== "running") {
        continue;
      }
      const parent = activeAgentsById.get(subagent.parentAgentId);
      if (!parent) {
        continue;
      }
      const workspaceAgent = resolveRoot(parent);
      const workspaceId = workspaceAgent?.workspaceId;
      if (!workspaceId) {
        continue;
      }
      const descriptor = descriptorFor(workspaceId);
      if (!descriptor) {
        continue;
      }
      if (
        getWorkspaceStateBucketPriority("running") <
        getWorkspaceStateBucketPriority(descriptor.status)
      ) {
        descriptor.status = "running";
      }
      const entries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
      entries.push({ bucket: "running", changedAtIso: subagent.updatedAt });
      activityEntriesByWorkspaceId.set(workspaceId, entries);
    }
  }

  // Aggregate each agent's state bucket into its owning workspace descriptor,
  // keeping the highest-priority bucket. A record's owner IS its `workspaceId`;
  // status never fans out to same-cwd siblings. A subagent in another workspace
  // is a root for that workspace. Same-workspace descendants contribute only
  // running activity to the nearest ancestor in that workspace.
  private applyAgentBucketContributions(params: {
    activeAgents: AgentSnapshotPayload[];
    resolveRoot: (agent: AgentSnapshotPayload) => AgentSnapshotPayload | null;
    descriptorFor: WorkspaceStatusLookup;
  }): void {
    const { activeAgents, resolveRoot, descriptorFor } = params;

    for (const agent of activeAgents) {
      const workspaceAgent = resolveRoot(agent);
      if (!workspaceAgent) {
        continue;
      }
      const isWorkspaceRoot = workspaceAgent.id === agent.id;
      if (!isWorkspaceRoot && !isAgentRunning(agent)) {
        continue;
      }
      const bucket = isWorkspaceRoot
        ? deriveAgentStateBucket({
            status: agent.status,
            pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
            requiresAttention: agent.requiresAttention,
            attentionReason: agent.attentionReason ?? null,
            backgroundWork: agent.backgroundWork,
          })
        : "running";

      const workspaceId = workspaceAgent.workspaceId;
      if (!workspaceId) {
        continue;
      }
      const existing = descriptorFor(workspaceId);
      if (!existing) {
        continue;
      }
      if (
        getWorkspaceStateBucketPriority(bucket) < getWorkspaceStateBucketPriority(existing.status)
      ) {
        existing.status = bucket;
      }
    }
  }

  // Apply working terminal contributions to descriptor statuses and seed the
  // activity timestamp entries used by `resolveStatusEnteredAt`.
  // A terminal contributes only to the workspace it carries; same-cwd siblings
  // are untouched.
  private applyTerminalContributions(
    terminalContributions: Array<{
      cwd: string;
      workspaceId?: string;
      activity: TerminalActivity | null;
    }>,
    descriptorFor: WorkspaceStatusLookup,
  ): Map<string, WorkspaceBucketTimestampEntry[]> {
    const activityEntriesByWorkspaceId = new Map<string, WorkspaceBucketTimestampEntry[]>();
    for (const { workspaceId, activity } of terminalContributions) {
      if (!activity || !workspaceId) {
        continue;
      }
      const bucket = deriveTerminalActivityStatusBucket(activity);
      if (!bucket) continue;
      const existing = descriptorFor(workspaceId);
      if (!existing) {
        continue;
      }
      if (
        getWorkspaceStateBucketPriority(bucket) < getWorkspaceStateBucketPriority(existing.status)
      ) {
        existing.status = bucket;
      }
      const entries = activityEntriesByWorkspaceId.get(workspaceId) ?? [];
      entries.push({ bucket, changedAtIso: new Date(activity.changedAt).toISOString() });
      activityEntriesByWorkspaceId.set(workspaceId, entries);
    }
    return activityEntriesByWorkspaceId;
  }

  // Aggregate the workspace-level `statusEnteredAt` from its activity sources.
  // Aggregate semantics:
  //   - winning bucket = highest-priority across contributing activity;
  //   - entry time = best-effort timestamp from sources in the winning bucket;
  //   - priority unmasking: when the winning bucket transitions (e.g. a
  //     higher-priority bucket cleared), the new entry time is "now";
  //   - same-bucket emits reuse the previous entered-at;
  //   - empty workspaces that never had contributing activity use
  //     their workspace creation time as their initial `done` entry time.
  //   - when archived agents leave a previously active workspace empty, keep
  //     the previous done timestamp or stamp the transition to done now.
  private resolveStatusEnteredAt(params: {
    workspaceId: string;
    winningBucket: WorkspaceStateBucket;
    contributingAgents: AgentSnapshotPayload[];
    activityEntries: WorkspaceBucketTimestampEntry[];
    previous: WorkspaceBucketHistoryEntry | null;
    nowIso: string;
  }): {
    statusEnteredAt: string | null;
    recordUpdate?: WorkspaceBucketHistoryEntry;
  } {
    const { winningBucket, contributingAgents, activityEntries, previous, nowIso } = params;

    if (!previous) {
      const newestInWinningBucket = this.findNewestTimestampInBucket(
        contributingAgents,
        activityEntries,
        winningBucket,
      );
      const enteredAt = newestInWinningBucket ?? nowIso;
      return {
        statusEnteredAt: enteredAt,
        recordUpdate: { bucket: winningBucket, enteredAt },
      };
    }

    if (previous.bucket !== winningBucket) {
      return {
        statusEnteredAt: nowIso,
        recordUpdate: { bucket: winningBucket, enteredAt: nowIso },
      };
    }

    return {
      statusEnteredAt: previous.enteredAt,
      recordUpdate: previous,
    };
  }

  // Best-effort newest timestamp across contributing agents and other activity
  // whose bucket matches `winningBucket`. For agents, uses:
  //   - `attentionTimestamp` when attention is set (covers attention/failed)
  //   - `updatedAt` as a general fallback for any bucket
  // Returns `null` if no matching contributor has a timestamp.
  private findNewestTimestampInBucket(
    contributingAgents: AgentSnapshotPayload[],
    activityEntries: WorkspaceBucketTimestampEntry[],
    winningBucket: WorkspaceStateBucket,
  ): string | null {
    let newest: string | null = null;
    for (const agent of contributingAgents) {
      const derived = deriveAgentStateBucket({
        status: agent.status,
        pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
        requiresAttention: agent.requiresAttention,
        attentionReason: agent.attentionReason ?? null,
        backgroundWork: agent.backgroundWork,
      });
      if (derived !== winningBucket) continue;
      const timestamp = agent.attentionTimestamp || agent.updatedAt;
      if (typeof timestamp === "string" && timestamp && (newest === null || timestamp > newest)) {
        newest = timestamp;
      }
    }
    for (const entry of activityEntries) {
      if (entry.bucket === winningBucket && (newest === null || entry.changedAtIso > newest)) {
        newest = entry.changedAtIso;
      }
    }
    return newest;
  }

  async getEmptyProject(projectId: string): Promise<WorkspaceProjectDescriptor | null> {
    const { projectRegistry, workspaceRegistry } = this.deps;
    const project = projectRegistry.get
      ? await projectRegistry.get(projectId)
      : (await projectRegistry.list()).find((record) => record.projectId === projectId);
    if (!project || project.archivedAt) return null;

    const hasVisibleWorkspace = workspaceRegistry.hasVisibleWorkspaceForProject
      ? await workspaceRegistry.hasVisibleWorkspaceForProject(projectId)
      : (await listActiveWorkspacesForProject(workspaceRegistry, projectId)).some(
          (record) =>
            !record.archivedAt &&
            !record.background &&
            !workspaceRegistry.isPublicationDeferred?.(record.workspaceId),
        );
    return hasVisibleWorkspace ? null : this.describeProject(project);
  }

  private describeProject(project: PersistedProjectRecord): WorkspaceProjectDescriptor {
    return {
      projectId: project.projectId,
      projectKey: project.projectKey ?? undefined,
      projectDisplayName: resolveProjectDisplayName(project),
      projectCustomName: project.customName ?? null,
      projectCustomIconRevision: project.customIconRevision ?? null,
      projectRootPath: project.rootPath,
      projectKind: project.kind,
    };
  }

  private emptyProjectsFromRecords(
    persistedWorkspaces: PersistedWorkspaceRecord[],
    persistedProjects: PersistedProjectRecord[],
    options?: { includeBackground?: boolean },
  ): WorkspaceProjectDescriptor[] {
    // A project whose only workspaces are hidden reads as empty to that caller.
    const projectIdsWithActiveWorkspaces = new Set<string>();
    for (const workspace of persistedWorkspaces) {
      if (
        !workspace.archivedAt &&
        (options?.includeBackground === true || !workspace.background) &&
        !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId)
      ) {
        projectIdsWithActiveWorkspaces.add(workspace.projectId);
      }
    }
    return persistedProjects
      .filter(
        (project) => !project.archivedAt && !projectIdsWithActiveWorkspaces.has(project.projectId),
      )
      .map((project) => this.describeProject(project));
  }

  async listObservationTargets(
    signal?: AbortSignal,
  ): Promise<
    Iterable<Pick<WorkspaceDescriptorPayload, "id" | "workspaceDirectory" | "workspaceKind">>
  > {
    const { workspaceRegistry, projectRegistry } = this.deps;
    const [projected, projects] = await Promise.all([
      workspaceRegistry.listColdObservationRecords?.(signal),
      projectRegistry.list(),
    ]);
    const workspaces: (WorkspaceObservationRecord | PersistedWorkspaceRecord)[] =
      projected ?? (await workspaceRegistry.listActive());
    const archivedProjects = new Set(
      projects.filter((project) => project.archivedAt).map((project) => project.projectId),
    );
    const candidates: typeof workspaces = projected ?? [];
    let retained = 0;
    for (let start = 0; start < workspaces.length; start += OBSERVATION_SORT_BATCH_SIZE) {
      signal?.throwIfAborted();
      const end = Math.min(workspaces.length, start + OBSERVATION_SORT_BATCH_SIZE);
      for (let index = start; index < end; index++) {
        const workspace = workspaces[index]!;
        if (
          ("archivedAt" in workspace && workspace.archivedAt) ||
          archivedProjects.has(workspace.projectId) ||
          workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId)
        )
          continue;
        candidates[retained++] = workspace;
      }
      if (end < workspaces.length) await setImmediate();
    }
    candidates.length = retained;
    const ordered = await prepareWorkspaceObservationTargets(candidates, signal);
    return (function* () {
      for (const workspace of ordered) {
        yield {
          id: workspace.workspaceId,
          workspaceDirectory: workspace.cwd,
          workspaceKind: workspace.kind,
        };
      }
    })();
  }

  // Every active workspace, background ones included. Callers that answer a
  // listing go through matchesFilter so background workspaces stay opt-in.
  async listDescriptors(): Promise<WorkspaceDescriptorPayload[]> {
    return Array.from(
      (
        await this.buildDescriptorMap({
          includeGitData: true,
        })
      ).values(),
    );
  }

  private matchesRecordFilter(input: {
    workspace: PersistedWorkspaceRecord;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    const { workspace, filter } = input;
    return matchesWorkspaceFilterFields({
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      background: workspace.background === true,
      getName: () => this.deps.resolveWorkspaceName(workspace, { includeGitData: true }),
      filter,
    });
  }

  matchesFilter(input: {
    workspace: WorkspacePageFields;
    filter: FetchWorkspacesRequestFilter | undefined;
  }): boolean {
    const { workspace, filter } = input;
    return matchesWorkspaceFilterFields({
      id: workspace.id,
      projectId: workspace.projectId,
      background: workspace.background === true,
      getName: () => workspace.name ?? "",
      filter,
    });
  }

  private async readCandidatePage(input: {
    activeRecords: PersistedWorkspaceRecord[];
    persistedProjects: PersistedProjectRecord[];
    filter: FetchWorkspacesRequestFilter | undefined;
    deferScripts: boolean;
    preview: boolean;
    sort: readonly FetchWorkspacesRequestSort[];
    limit: number;
    cursorToken?: string | null;
  }) {
    const {
      activeRecords,
      persistedProjects,
      filter,
      deferScripts,
      preview,
      sort,
      limit,
      cursorToken,
    } = input;
    const candidateRecords = activeRecords.filter((workspace) =>
      this.matchesRecordFilter({ workspace, filter }),
    );
    const hasQuery = Boolean(filter?.query?.trim());
    const isScoped =
      Boolean(filter?.projectId?.trim()) ||
      hasQuery ||
      candidateRecords.length < activeRecords.length;
    const requestedIds = isScoped ? await collectWorkspaceIds(candidateRecords) : undefined;
    if (preview && !hasQuery && sort.length === 1 && sort[0]?.key === "activity_at") {
      // Workspace previews have a null activity key. Rank persisted IDs before allocating previews.
      const page = await this.selectWorkspacePage(
        this.activityPager,
        candidateRecords,
        sort,
        limit,
        cursorToken,
      );
      const pagedEntries = candidateRecords.length
        ? await this.buildPagePreviews(
            page.pagedEntries,
            persistedProjects,
            requestedIds,
            false,
            candidateRecords,
          )
        : [];
      return { ...page, pagedEntries, filteredCount: candidateRecords.length };
    }

    let entries: WorkspacePageCandidate[] = [];
    if (candidateRecords.length) {
      entries = preview
        ? await this.buildPagePreviews(
            candidateRecords,
            persistedProjects,
            requestedIds,
            hasQuery || sort.some(({ key }) => key === "name"),
          )
        : Array.from(
            (
              await this.buildDescriptorsForRecords({
                activeRecords: candidateRecords,
                persistedProjects,
                includeGitData: true,
                includeScripts: !deferScripts,
                requestedIds,
              })
            ).values(),
          );
    }
    if (!preview || hasQuery) {
      entries = entries.filter((workspace) => this.matchesFilter({ workspace, filter }));
    }
    const page = await this.selectWorkspacePage(this.pager, entries, sort, limit, cursorToken);
    return { ...page, filteredCount: entries.length };
  }

  private async hydratePageScripts(
    page: WorkspaceDescriptorPayload[],
    records: PersistedWorkspaceRecord[],
  ): Promise<WorkspaceDescriptorPayload[]> {
    const readScripts = this.deps.workspaceScriptsSnapshot;
    if (!readScripts || page.length === 0) return page;
    const pageIds = new Set(page.map(({ id }) => id));
    const recordsById = new Map<string, PersistedWorkspaceRecord>();
    for (const record of records) {
      if (pageIds.has(record.workspaceId)) recordsById.set(record.workspaceId, record);
      if (recordsById.size === pageIds.size) break;
    }
    return Promise.all(
      page.map(async (workspace) => ({
        ...workspace,
        scripts: await readScripts(recordsById.get(workspace.id)!),
      })),
    );
  }

  private async hydratePage(
    page: WorkspacePageCandidate[],
    records: PersistedWorkspaceRecord[],
    deferScripts: boolean,
    preview: boolean,
  ): Promise<WorkspaceDescriptorPayload[]> {
    if (!preview) {
      const descriptors = page as WorkspaceDescriptorPayload[];
      return deferScripts ? this.hydratePageScripts(descriptors, records) : descriptors;
    }
    if (page.length === 0) return [];
    // Prompt timestamps are returned to the client but do not affect filtering or sort order.
    const [lastUserMessageTimes, descriptors] = await Promise.all([
      this.deps.workspaceLastUserMessageTimes(page.map(({ id }) => id)),
      Promise.all(
        page.map(async (candidate) => {
          if (!("record" in candidate)) return candidate;
          const { record, projectRecord, name, ...fields } = candidate;
          const descriptor = await this.deps.buildWorkspaceDescriptor({
            workspace: record,
            projectRecord,
            includeGitData: true,
          });
          return { ...descriptor, ...fields, name: name ?? descriptor.name };
        }),
      ),
    ]);
    for (const descriptor of descriptors) {
      descriptor.lastUserMessageAt = lastUserMessageTimes.get(descriptor.id) ?? null;
    }
    return descriptors;
  }

  private readPageRecords(projectId: string | undefined) {
    const { workspaceRegistry, projectRegistry } = this.deps;
    return Promise.all([
      projectId && workspaceRegistry.listActiveForProject
        ? workspaceRegistry.listActiveForProject(projectId)
        : workspaceRegistry.listActive(),
      projectId && projectRegistry.get
        ? projectRegistry.get(projectId).then((project) => (project ? [project] : []))
        : projectRegistry.list(),
    ]);
  }

  private async selectWorkspacePage<T, Row extends T>(
    pager: SortablePager<T, FetchWorkspacesRequestSort["key"]>,
    entries: Row[],
    sort: readonly FetchWorkspacesRequestSort[],
    limit: number,
    cursorToken?: string | null,
  ) {
    const cursor = cursorToken ? pager.decode(cursorToken, sort) : undefined;
    const prefix = await pager.preparePrefix(entries, sort, limit + 1, cursor);
    if (!prefix && cursor) {
      entries = entries.filter((workspace) => pager.compareWithCursor(workspace, cursor, sort) > 0);
    }

    const pagedEntries = prefix ? prefix.items.slice(0, limit) : pager.take(entries, sort, limit);
    const hasMore = (prefix?.items.length ?? entries.length) > limit;
    const nextCursor =
      hasMore && pagedEntries.length > 0
        ? pager.encode(pagedEntries[pagedEntries.length - 1], sort)
        : null;

    // Ranking only selects a subset of the input rows.
    return { pagedEntries: pagedEntries as Row[], hasMore, nextCursor };
  }

  private canProjectActivityPage(
    request: FetchWorkspacesRequestMessage,
    sort: readonly FetchWorkspacesRequestSort[],
  ): boolean {
    return (
      this.deps.workspacePagePreview === true &&
      request.filter?.query === undefined &&
      sort.length === 1 &&
      sort[0]?.key === "activity_at"
    );
  }

  private async readColdProjectPage(
    request: FetchWorkspacesRequestMessage,
    projectId: string | undefined,
    sort: readonly FetchWorkspacesRequestSort[],
    limit: number,
  ) {
    const { workspaceRegistry, projectRegistry } = this.deps;
    if (
      !projectId ||
      !this.canProjectActivityPage(request, sort) ||
      !workspaceRegistry.getMany ||
      !projectRegistry.get
    ) {
      return undefined;
    }
    const projected = await workspaceRegistry.listColdProjectActivity?.(projectId, limit);
    if (!projected || projected.length <= limit) return undefined;

    const project = await projectRegistry.get(projectId);
    if (project?.archivedAt) return undefined;
    const projects = project ? [project] : [];
    const cursor = request.page?.cursor ?? null;
    const { listedCount, requested } = await this.selectVisibleActivityRecords(
      projected,
      request.filter?.includeBackground === true,
    );
    if (listedCount <= limit) return undefined;
    const page = await this.selectWorkspacePage(this.activityPager, projected, sort, limit, cursor);
    const selected = await workspaceRegistry.getMany(
      page.pagedEntries.map((row) => row.workspaceId),
    );
    if (!this.matchesProjectedPage(page.pagedEntries, selected)) return undefined;

    const previews = projected.length
      ? await this.buildPagePreviews(selected, projects, requested, false, projected)
      : [];
    return {
      entries: await this.hydratePage(previews, selected, false, true),
      emptyProjects: cursor || projected.length ? [] : this.emptyProjectsFromRecords([], projects),
      pageInfo: { nextCursor: page.nextCursor, prevCursor: cursor, hasMore: page.hasMore },
    };
  }

  private async selectVisibleActivityRecords(
    projected: WorkspaceActivityRecord[],
    includeBackground: boolean,
  ) {
    const requested = new Set<string>();
    let listedCount = 0;
    let visibleCount = 0;
    for (let start = 0; start < projected.length; start += WORKSPACE_ID_BATCH_SIZE) {
      if (start > 0) await setImmediate();
      const end = Math.min(projected.length, start + WORKSPACE_ID_BATCH_SIZE);
      for (let index = start; index < end; index++) {
        const row = projected[index]!;
        if (this.deps.workspaceRegistry.isPublicationDeferred?.(row.workspaceId)) continue;
        listedCount++;
        if (!includeBackground && row.background) continue;
        projected[visibleCount++] = row;
        requested.add(row.workspaceId);
      }
    }
    projected.length = visibleCount;
    return { requested, listedCount };
  }

  private matchesProjectedPage(
    projected: WorkspaceActivityRecord[],
    records: PersistedWorkspaceRecord[],
  ) {
    return (
      projected.length === records.length &&
      records.every((row, index) => {
        const key = projected[index]!;
        return (
          row.workspaceId === key.workspaceId &&
          row.projectId === key.projectId &&
          row.background === key.background &&
          row.createdAt === key.createdAt &&
          !row.archivedAt &&
          !this.deps.workspaceRegistry.isPublicationDeferred?.(row.workspaceId)
        );
      })
    );
  }

  async listFetchEntries(request: FetchWorkspacesRequestMessage): Promise<{
    entries: FetchWorkspacesResponseEntry[];
    emptyProjects: WorkspaceProjectDescriptor[];
    pageInfo: FetchWorkspacesResponsePageInfo;
  }> {
    const filter = request.filter;
    const projectIdFilter = filter?.projectId?.trim();
    const sort = this.pager.normalizeSort(request.sort);
    const limit = request.page?.limit ?? 200;
    const projected = await this.readColdProjectPage(request, projectIdFilter, sort, limit);
    if (projected) return projected;
    const [persistedWorkspaces, persistedProjects] = await this.readPageRecords(projectIdFilter);
    const activeRecords = activeWorkspaceRecords(persistedWorkspaces, persistedProjects).filter(
      (workspace) => !this.deps.workspaceRegistry.isPublicationDeferred?.(workspace.workspaceId),
    );
    const listedCount = activeRecords.length;
    // Scripts do not affect sorting or filtering and off-page configs need no read.
    const deferScripts = listedCount > limit && this.deps.workspaceScriptsSnapshot !== undefined;
    const preview = listedCount > limit && this.deps.workspacePagePreview === true;
    const cursorToken = request.page?.cursor;
    const { pagedEntries, hasMore, nextCursor, filteredCount } = await this.readCandidatePage({
      activeRecords,
      persistedProjects,
      filter,
      deferScripts,
      preview,
      sort,
      limit,
      cursorToken,
    });

    // Project parents with no active workspaces ride only on the first page so
    // the sidebar can render them without duplicating them across pagination.
    const emptyProjects = cursorToken
      ? []
      : this.emptyProjectsFromRecords(persistedWorkspaces, persistedProjects, {
          includeBackground: filter?.includeBackground,
        }).filter((project) => !projectIdFilter || project.projectId === projectIdFilter);

    this.deps.logger.debug(
      {
        requestId: request.requestId,
        filter: request.filter ?? null,
        sort,
        page: request.page ?? null,
        listedCount,
        filteredCount,
        returnedCount: pagedEntries.length,
        hasMore,
        nextCursor,
      },
      "fetch_workspaces_entries_listed",
    );

    return {
      entries: await this.hydratePage(pagedEntries, activeRecords, deferScripts, preview),
      emptyProjects,
      pageInfo: {
        nextCursor,
        prevCursor: request.page?.cursor ?? null,
        hasMore,
      },
    };
  }
}

const WORKSPACE_ID_BATCH_SIZE = 8_192;

async function collectWorkspaceIds(
  records: readonly WorkspaceActivityRecord[],
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (let start = 0; start < records.length; start += WORKSPACE_ID_BATCH_SIZE) {
    if (start > 0) await setImmediate();
    const end = Math.min(records.length, start + WORKSPACE_ID_BATCH_SIZE);
    for (let index = start; index < end; index++) ids.add(records[index]!.workspaceId);
  }
  return ids;
}

function activeProjectsById(projects: PersistedProjectRecord[]) {
  return new Map(
    projects
      .filter((project) => !project.archivedAt)
      .map((project) => [project.projectId, project]),
  );
}

function indexWorkspaceActivityAgents(
  agents: AgentSnapshotPayload[],
  isProviderVisible: (provider: AgentSnapshotPayload["provider"]) => boolean,
  needsAncestry: boolean,
) {
  const activeAgents: AgentSnapshotPayload[] = [];
  const activeAgentsById = new Map<string, AgentSnapshotPayload>();
  const contributingAgentsByWorkspaceId = new Map<string, AgentSnapshotPayload[]>();
  for (const agent of agents) {
    // Background agents report to their creator; they never move the workspace's status.
    if (agent.archivedAt || agent.background || !isProviderVisible(agent.provider)) continue;
    activeAgents.push(agent);
    needsAncestry ||= Boolean(agent.labels?.[PARENT_AGENT_ID_LABEL]);
    const workspaceId = agent.workspaceId;
    if (!workspaceId) continue;
    const entries = contributingAgentsByWorkspaceId.get(workspaceId);
    if (entries) entries.push(agent);
    else contributingAgentsByWorkspaceId.set(workspaceId, [agent]);
  }
  if (needsAncestry) {
    for (const agent of activeAgents) activeAgentsById.set(agent.id, agent);
  }
  return { activeAgents, activeAgentsById, contributingAgentsByWorkspaceId };
}

export function resolveWorkspaceRootAgent(
  agent: AgentSnapshotPayload,
  activeAgentsById: ReadonlyMap<string, AgentSnapshotPayload>,
  roots?: Map<string, AgentSnapshotPayload | null>,
): AgentSnapshotPayload | null {
  let seen: Set<string> | undefined;
  let current = agent;
  let root: AgentSnapshotPayload | null;

  while (true) {
    const cached = roots?.get(current.id);
    if (cached !== undefined) {
      root = cached;
      break;
    }
    const parentAgentId = getParentAgentIdFromLabels(current.labels);
    if (!parentAgentId) {
      root = current;
      break;
    }
    if (parentAgentId === current.id || seen?.has(parentAgentId)) {
      root = null;
      break;
    }
    const parent = activeAgentsById.get(parentAgentId);
    // A parent this daemon does not have, such as one on another host, leaves `current` as the root.
    if (!parent || parent.workspaceId !== current.workspaceId) {
      root = current;
      break;
    }
    (seen ??= new Set()).add(current.id);
    current = parent;
  }
  if (roots && seen) {
    for (const id of seen) roots.set(id, root);
  }
  return root;
}

export interface WorkspaceObservationPriorityInput {
  background?: boolean;
  pinnedAt?: string | null;
  pinned?: boolean;
  observationActivityMs?: number;
  status?: WorkspaceStateBucket;
  lastUserMessageAt?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

const DONE_BUCKET_PRIORITY = getWorkspaceStateBucketPriority("done");

function latestWorkspaceActivityMs(workspace: WorkspaceObservationPriorityInput): number {
  return (
    workspace.observationActivityMs ??
    Math.max(
      parseWorkspaceObservationTimestamp(workspace.lastUserMessageAt),
      parseWorkspaceObservationTimestamp(workspace.activityAt),
      parseWorkspaceObservationTimestamp(workspace.statusEnteredAt),
      parseWorkspaceObservationTimestamp(workspace.updatedAt),
      parseWorkspaceObservationTimestamp(workspace.createdAt),
    )
  );
}

/**
 * Orders workspace observation targets so visible, pinned, active, and most
 * recently active workspaces hydrate first instead of oldest-first creation order.
 */
export function compareWorkspaceObservationPriority(
  left: WorkspaceObservationPriorityInput,
  right: WorkspaceObservationPriorityInput,
): number {
  const backgroundOrder = Number(Boolean(left.background)) - Number(Boolean(right.background));
  if (backgroundOrder !== 0) return backgroundOrder;

  const pinnedOrder =
    Number(!(left.pinned ?? left.pinnedAt)) - Number(!(right.pinned ?? right.pinnedAt));
  if (pinnedOrder !== 0) return pinnedOrder;

  const leftBucket = left.status
    ? getWorkspaceStateBucketPriority(left.status)
    : DONE_BUCKET_PRIORITY;
  const rightBucket = right.status
    ? getWorkspaceStateBucketPriority(right.status)
    : DONE_BUCKET_PRIORITY;
  if (leftBucket !== rightBucket) return leftBucket - rightBucket;

  const leftActivity = latestWorkspaceActivityMs(left);
  const rightActivity = latestWorkspaceActivityMs(right);
  if (leftActivity !== rightActivity) return rightActivity - leftActivity;
  return 0;
}

export function sortWorkspaceObservationTargets<T extends WorkspaceObservationPriorityInput>(
  targets: T[],
): T[] {
  if (targets.length < 256) return targets.sort(compareWorkspaceObservationPriority);
  const visibility = new Uint8Array(targets.length);
  const status = new Uint8Array(targets.length);
  const activity = new Float64Array(targets.length);
  const order = new Uint32Array(targets.length);
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]!;
    visibility[index] =
      Number(Boolean(target.background)) * 2 + Number(!(target.pinned ?? target.pinnedAt));
    status[index] = target.status
      ? getWorkspaceStateBucketPriority(target.status)
      : DONE_BUCKET_PRIORITY;
    activity[index] = latestWorkspaceActivityMs(target);
    order[index] = index;
  }
  order.sort(
    (left, right) =>
      visibility[left]! - visibility[right]! ||
      status[left]! - status[right]! ||
      activity[right]! - activity[left]! ||
      0,
  );
  return Array.from(order, (index) => targets[index]!);
}

const OBSERVATION_SORT_BATCH_SIZE = 32_768;

async function sortObservationPass(
  order: Uint32Array,
  next: Uint32Array,
  keys: Uint32Array | Uint16Array,
  shift: number,
  counts: Uint32Array,
  signal?: AbortSignal,
): Promise<void> {
  counts.fill(0);
  for (let start = 0; start < order.length; start += OBSERVATION_SORT_BATCH_SIZE) {
    const end = Math.min(order.length, start + OBSERVATION_SORT_BATCH_SIZE);
    for (let index = start; index < end; index++) {
      const digit = (keys[index]! >>> shift) & 0xffff;
      counts[digit]!++;
    }
    await setImmediate();
    signal?.throwIfAborted();
  }

  let offset = 0;
  for (let digit = 0; digit < counts.length; digit++) {
    const size = counts[digit]!;
    counts[digit] = offset;
    offset += size;
  }
  for (let start = 0; start < order.length; start += OBSERVATION_SORT_BATCH_SIZE) {
    const end = Math.min(order.length, start + OBSERVATION_SORT_BATCH_SIZE);
    for (let index = start; index < end; index++) {
      const position = order[index]!;
      const digit = (keys[position]! >>> shift) & 0xffff;
      next[counts[digit]!++] = position;
    }
    await setImmediate();
    signal?.throwIfAborted();
  }
}

/** Stable radix passes keep large observer priorities off the synchronous sort path. */
export async function prepareWorkspaceObservationTargets<
  T extends WorkspaceObservationPriorityInput,
>(targets: T[], signal?: AbortSignal): Promise<T[]> {
  signal?.throwIfAborted();
  const length = targets.length;
  if (length < OBSERVATION_SORT_BATCH_SIZE) return sortWorkspaceObservationTargets(targets);

  const highWord = new Uint32Array(length);
  const lowWord = new Uint32Array(length);
  const priority = new Uint16Array(length);
  let order = new Uint32Array(length);
  let next = new Uint32Array(length);
  let variedHigh = 0;
  let variedLow = 0;
  let variedPriority = 0;
  for (let start = 0; start < length; start += OBSERVATION_SORT_BATCH_SIZE) {
    const end = Math.min(length, start + OBSERVATION_SORT_BATCH_SIZE);
    for (let index = start; index < end; index++) {
      const target = targets[index]!;
      const timestamp = latestWorkspaceActivityMs(target);
      // Invert both words for descending timestamps. Missing dates sort last.
      const hasTimestamp = Number.isFinite(timestamp);
      highWord[index] = hasTimestamp ? ~(Math.floor(timestamp / 2 ** 32) ^ 0x80000000) : 0xffffffff;
      lowWord[index] = hasTimestamp ? ~(timestamp >>> 0) : 0xffffffff;
      const bucket = target.status
        ? getWorkspaceStateBucketPriority(target.status)
        : DONE_BUCKET_PRIORITY;
      priority[index] =
        (Number(Boolean(target.background)) * 2 + Number(!(target.pinned ?? target.pinnedAt))) *
          256 +
        bucket;
      variedHigh |= highWord[index]! ^ highWord[0]!;
      variedLow |= lowWord[index]! ^ lowWord[0]!;
      variedPriority |= priority[index]! ^ priority[0]!;
      order[index] = index;
    }
    await setImmediate();
    signal?.throwIfAborted();
  }

  const counts = new Uint32Array(1 << 16);
  for (const [keys, varied, shift] of [
    [lowWord, variedLow, 0],
    [lowWord, variedLow, 16],
    [highWord, variedHigh, 0],
    [highWord, variedHigh, 16],
    [priority, variedPriority, 0],
  ] as const) {
    if (((varied >>> shift) & 0xffff) === 0) continue;
    await sortObservationPass(order, next, keys, shift, counts, signal);
    [order, next] = [next, order];
  }
  const result: T[] = [];
  for (let start = 0; start < length; start += OBSERVATION_SORT_BATCH_SIZE) {
    const end = Math.min(length, start + OBSERVATION_SORT_BATCH_SIZE);
    for (let index = start; index < end; index++) result.push(targets[order[index]!]!);
    await setImmediate();
    signal?.throwIfAborted();
  }
  return result;
}
