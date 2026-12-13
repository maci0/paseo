import { prepareTextFieldsScorer, tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import type { ArchivedWorkspacePayload, WorkspaceArchiveListRequest } from "./messages.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import {
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
} from "./workspace-registry.js";

/** Matched agents sent along with the latest one, so one busy workspace cannot swell a reply. */
const MATCHED_AGENT_LIMIT = 4;

const EMPTY_AGENTS: readonly StoredAgentRecord[] = [];

const defaultCollator = new Intl.Collator();
const compareLocaleCollated = defaultCollator.compare;

function compareLocale(left: string, right: string): number {
  if (left === right) return 0;
  return compareLocaleCollated(left, right);
}

export interface WorkspaceArchiveListDependencies {
  listWorkspaces(): Promise<PersistedWorkspaceRecord[]>;
  listProjects(): Promise<PersistedProjectRecord[]>;
  agentStorage: Pick<AgentStorage, "listByWorkspaces">;
}

export type WorkspaceArchiveListQuery = Pick<
  WorkspaceArchiveListRequest,
  "limit" | "query" | "workspaceId" | "includeBackground"
>;

type ArchivedRecord = PersistedWorkspaceRecord & { archivedAt: string };
type TextFieldsScorer = ReturnType<typeof prepareTextFieldsScorer>;

function isEligibleArchivedWorkspace(
  workspace: PersistedWorkspaceRecord,
  projectNames: ReadonlyMap<string, string>,
  request: WorkspaceArchiveListQuery,
): workspace is ArchivedRecord {
  return (
    workspace.archivedAt !== null &&
    projectNames.has(workspace.projectId) &&
    (Boolean(request.includeBackground) || !workspace.background) &&
    (!request.workspaceId || workspace.workspaceId === request.workspaceId)
  );
}

function latestArchiveFirst(left: ArchivedRecord, right: ArchivedRecord): number {
  return (
    compareLocale(right.archivedAt, left.archivedAt) ||
    compareLocale(left.workspaceId, right.workspaceId)
  );
}

function siftDownMax<T>(
  heap: T[],
  index: number,
  size: number,
  compare: (left: T, right: T) => number,
): void {
  const item = heap[index]!;
  const half = size >>> 1;
  while (index < half) {
    let child = (index << 1) + 1;
    const right = child + 1;
    if (right < size && compare(heap[right]!, heap[child]!) > 0) {
      child = right;
    }
    if (compare(item, heap[child]!) >= 0) {
      break;
    }
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = item;
}

class TopKSelector<T> {
  private readonly heap: T[] = [];
  private heapified = false;
  eligibleCount = 0;

  constructor(
    private readonly limit: number,
    private readonly compare: (left: T, right: T) => number,
  ) {}

  add(item: T): void {
    this.eligibleCount += 1;
    if (this.heap.length < this.limit) {
      this.heap.push(item);
      return;
    }
    if (!this.heapified) {
      for (let index = (this.limit >>> 1) - 1; index >= 0; index -= 1) {
        siftDownMax(this.heap, index, this.limit, this.compare);
      }
      this.heapified = true;
    }
    if (this.compare(item, this.heap[0]!) < 0) {
      this.heap[0] = item;
      siftDownMax(this.heap, 0, this.limit, this.compare);
    }
  }

  finish(): T[] {
    return this.heap.sort(this.compare);
  }
}

/**
 * When the user last used the chat. Not its activity time: archiving rewrites that, so it would
 * order agents by which one happened to be archived last.
 */
function lastUsedAt(agent: StoredAgentRecord): string {
  return agent.lastUserMessageAt ?? agent.createdAt;
}

async function listLatestWorkspaceAgent(
  dependencies: WorkspaceArchiveListDependencies,
  workspace: PersistedWorkspaceRecord,
): Promise<StoredAgentRecord | undefined> {
  const records = await dependencies.agentStorage.listByWorkspaces([workspace.workspaceId], {
    includeArchived: true,
  });
  // Every agent of a background workspace is background; elsewhere those stay hidden.
  const includeBackgroundAgents = Boolean(workspace.background);
  let latest: StoredAgentRecord | undefined;
  let latestTime = "";
  for (let i = 0; i < records.length; i += 1) {
    const agent = records[i]!;
    if (agent.internal || (!includeBackgroundAgents && agent.background)) continue;
    const usedAt = lastUsedAt(agent);
    if (!latest || compareLocale(usedAt, latestTime) > 0) {
      latest = agent;
      latestTime = usedAt;
    }
  }
  return latest;
}

function matchesAllScorers(scorers: readonly TextFieldsScorer[], fields: string[]): boolean {
  for (let i = 0; i < scorers.length; i += 1) {
    if (scorers[i]!(fields) === null) return false;
  }
  return true;
}

/**
 * Matches the names people recall, as agent history search does: the workspace's own, or those
 * together with one agent's title. Null when no eligible agent matches the remaining query tokens.
 */
function matchWorkspaceAgents(input: {
  records: readonly StoredAgentRecord[];
  includeBackgroundAgents: boolean;
  missingScorers: readonly TextFieldsScorer[];
  titleScratch: [string];
  stopOnFirstMatch: boolean;
}): { latest: StoredAgentRecord | undefined; matched: StoredAgentRecord[] } | null {
  const { records, includeBackgroundAgents, missingScorers, titleScratch, stopOnFirstMatch } =
    input;
  let latest: StoredAgentRecord | undefined;
  let latestTime = "";
  let matched: StoredAgentRecord[] | undefined;

  for (let i = 0; i < records.length; i += 1) {
    const agent = records[i]!;
    if (agent.internal || (!includeBackgroundAgents && agent.background)) continue;

    if (!stopOnFirstMatch) {
      const usedAt = lastUsedAt(agent);
      if (!latest || compareLocale(usedAt, latestTime) > 0) {
        latest = agent;
        latestTime = usedAt;
      }
    }

    const title = agent.title;
    if (!title) continue;
    titleScratch[0] = title;
    if (matchesAllScorers(missingScorers, titleScratch)) {
      if (stopOnFirstMatch) {
        return { latest: undefined, matched: [] };
      }
      if (!matched) {
        matched = [agent];
      } else {
        matched.push(agent);
      }
    }
  }

  if (!matched) return null;
  if (matched.length > 1) {
    matched.sort((left, right) => compareLocale(lastUsedAt(right), lastUsedAt(left)));
  }
  return { latest, matched };
}

function toPayload(input: {
  workspace: ArchivedRecord;
  projectName: string;
  name?: string;
  latest: StoredAgentRecord | undefined;
  matched: readonly StoredAgentRecord[];
}): ArchivedWorkspacePayload {
  const agents: ArchivedWorkspacePayload["agents"] = [];
  if (input.latest) {
    agents.push({
      id: input.latest.id,
      title: input.latest.title ?? null,
      provider: input.latest.provider,
    });
  }
  let addedMatched = 0;
  for (let i = 0; i < input.matched.length && addedMatched < MATCHED_AGENT_LIMIT; i += 1) {
    const agent = input.matched[i]!;
    if (agent === input.latest) continue;
    agents.push({
      id: agent.id,
      title: agent.title ?? null,
      provider: agent.provider,
    });
    addedMatched += 1;
  }
  return {
    workspaceId: input.workspace.workspaceId,
    projectId: input.workspace.projectId,
    projectName: input.projectName,
    name: input.name ?? resolveWorkspaceDisplayName(input.workspace),
    branch: input.workspace.branch,
    archivedAt: input.workspace.archivedAt,
    agents,
  };
}

async function listUnfilteredArchivedWorkspaces(input: {
  dependencies: WorkspaceArchiveListDependencies;
  allWorkspaces: readonly PersistedWorkspaceRecord[];
  projectNames: ReadonlyMap<string, string>;
  request: WorkspaceArchiveListQuery;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const { dependencies, allWorkspaces, projectNames, request } = input;
  const limit = request.limit;
  if (limit <= 0) {
    for (let i = 0; i < allWorkspaces.length; i += 1) {
      if (isEligibleArchivedWorkspace(allWorkspaces[i]!, projectNames, request)) {
        return { workspaces: [], hasMore: true };
      }
    }
    return { workspaces: [], hasMore: false };
  }

  const selector = new TopKSelector<ArchivedRecord>(limit, latestArchiveFirst);
  for (let i = 0; i < allWorkspaces.length; i += 1) {
    const workspace = allWorkspaces[i]!;
    if (isEligibleArchivedWorkspace(workspace, projectNames, request)) {
      selector.add(workspace);
    }
  }

  const selected = selector.finish();
  const workspaces: ArchivedWorkspacePayload[] = [];
  for (let i = 0; i < selected.length; i += 1) {
    const workspace = selected[i]!;
    const projectName = projectNames.get(workspace.projectId)!;
    const latest = await listLatestWorkspaceAgent(dependencies, workspace);
    workspaces.push(
      toPayload({
        workspace,
        projectName,
        latest,
        matched: EMPTY_AGENTS,
      }),
    );
  }
  return { workspaces, hasMore: selector.eligibleCount > limit };
}

function buildProjectMissingScorers(
  projectNames: ReadonlyMap<string, string>,
  tokenScorers: readonly TextFieldsScorer[],
  singleFieldScratch: [string],
): Map<string, readonly TextFieldsScorer[]> {
  const projectMissingScorers = new Map<string, readonly TextFieldsScorer[]>();
  for (const [projectId, projectName] of projectNames) {
    singleFieldScratch[0] = projectName;
    const missing: TextFieldsScorer[] = [];
    for (let t = 0; t < tokenScorers.length; t += 1) {
      const scorer = tokenScorers[t]!;
      if (scorer(singleFieldScratch) === null) {
        missing.push(scorer);
      }
    }
    projectMissingScorers.set(projectId, missing);
  }
  return projectMissingScorers;
}

async function searchArchivedWorkspaces(input: {
  dependencies: WorkspaceArchiveListDependencies;
  allWorkspaces: readonly PersistedWorkspaceRecord[];
  projectNames: ReadonlyMap<string, string>;
  request: WorkspaceArchiveListQuery;
  query: string;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const { dependencies, allWorkspaces, projectNames, request, query } = input;
  const limit = request.limit;
  const candidates: ArchivedRecord[] = [];
  for (let i = 0; i < allWorkspaces.length; i += 1) {
    const workspace = allWorkspaces[i]!;
    if (isEligibleArchivedWorkspace(workspace, projectNames, request)) {
      candidates.push(workspace);
    }
  }
  candidates.sort(latestArchiveFirst);

  const tokenScorers = tokenizeQuery(query).map((token) =>
    prepareTextFieldsScorer(token, { typoTolerant: true }),
  );
  const singleFieldScratch: [string] = [""];
  const projectMissingScorers = buildProjectMissingScorers(
    projectNames,
    tokenScorers,
    singleFieldScratch,
  );

  const workspaceWithBranchScratch: [string, string] = ["", ""];
  const workspaceOnlyScratch: [string] = [""];
  const missingForAgents: TextFieldsScorer[] = [];
  const workspaces: ArchivedWorkspacePayload[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const workspace = candidates[i]!;
    const projectName = projectNames.get(workspace.projectId)!;
    const workspaceName = resolveWorkspaceDisplayName(workspace);
    const remainingAfterProject = projectMissingScorers.get(workspace.projectId)!;

    missingForAgents.length = 0;
    if (remainingAfterProject.length > 0) {
      let workspaceFields: string[];
      if (workspace.branch) {
        workspaceWithBranchScratch[0] = workspaceName;
        workspaceWithBranchScratch[1] = workspace.branch;
        workspaceFields = workspaceWithBranchScratch;
      } else {
        workspaceOnlyScratch[0] = workspaceName;
        workspaceFields = workspaceOnlyScratch;
      }
      for (let t = 0; t < remainingAfterProject.length; t += 1) {
        const scorer = remainingAfterProject[t]!;
        if (scorer(workspaceFields) === null) {
          missingForAgents.push(scorer);
        }
      }
    }

    if (missingForAgents.length === 0) {
      if (workspaces.length === limit) return { workspaces, hasMore: true };
      const latest = await listLatestWorkspaceAgent(dependencies, workspace);
      workspaces.push(
        toPayload({
          workspace,
          projectName,
          name: workspaceName,
          latest,
          matched: EMPTY_AGENTS,
        }),
      );
      continue;
    }

    const records = await dependencies.agentStorage.listByWorkspaces([workspace.workspaceId], {
      includeArchived: true,
    });
    const match = matchWorkspaceAgents({
      records,
      includeBackgroundAgents: Boolean(workspace.background),
      missingScorers: missingForAgents,
      titleScratch: singleFieldScratch,
      stopOnFirstMatch: workspaces.length === limit,
    });
    if (!match) continue;
    if (workspaces.length === limit) return { workspaces, hasMore: true };
    workspaces.push(
      toPayload({
        workspace,
        projectName,
        name: workspaceName,
        latest: match.latest,
        matched: match.matched,
      }),
    );
  }
  return { workspaces, hasMore: false };
}

/**
 * Archived workspaces, latest archive first. A workspace whose project was removed is left out:
 * the host can no longer restore it.
 */
export async function listArchivedWorkspaces({
  dependencies,
  request,
}: {
  dependencies: WorkspaceArchiveListDependencies;
  request: WorkspaceArchiveListQuery;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const projectNames = new Map<string, string>();
  const projects = await dependencies.listProjects();
  for (let i = 0; i < projects.length; i += 1) {
    const project = projects[i]!;
    projectNames.set(project.projectId, resolveProjectDisplayName(project));
  }

  const allWorkspaces = await dependencies.listWorkspaces();
  const query = request.query?.trim();
  if (!query) {
    return listUnfilteredArchivedWorkspaces({
      dependencies,
      allWorkspaces,
      projectNames,
      request,
    });
  }
  return searchArchivedWorkspaces({
    dependencies,
    allWorkspaces,
    projectNames,
    request,
    query,
  });
}
