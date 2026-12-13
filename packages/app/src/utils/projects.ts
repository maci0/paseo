import {
  resolveWorkspaceBranch,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { HostProjectListItem } from "@/projects/host-project-model";
import { buildWorkspaceStructure } from "@/projects/workspace-structure";
import { selectPrHintFromStatus } from "@/git/pr-hint";
import { compareText } from "@/utils/collation";

export interface WorkspaceSummary {
  id: string;
  name: string;
  title?: string;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  /** Started by automation rather than the user. The sidebar hides it unless asked. */
  background: boolean;
  status: WorkspaceDescriptor["status"];
  currentBranch: string | null;
  archivingAt?: string;
  /** Pull/merge request number backing this workspace, so a query can find it. */
  changeRequestNumber: number | null;
  statusEnteredAt: Date | null;
}

export interface ProjectHostEntry {
  serverId: string;
  projectId: string;
  projectName: string;
  projectCustomName: string | null;
  serverName: string;
  isOnline: boolean;
  repoRoot: string;
  workspaceCount: number;
  workspaces: WorkspaceSummary[];
  gitRuntime?: WorkspaceDescriptor["gitRuntime"];
  githubRuntime?: WorkspaceDescriptor["githubRuntime"];
  customIconRevision?: string | null;
  iconRevision?: string;
}

export interface ProjectSummary {
  viewKey: string;
  projectName: string;
  projectCustomName?: string | null;
  hosts: ProjectHostEntry[];
  totalWorkspaceCount: number;
  hostCount: number;
  onlineHostCount: number;
  githubUrl?: string;
}

export interface ProjectHost {
  serverId: string;
  serverName: string;
  isOnline: boolean;
  workspaces: WorkspaceDescriptor[];
  projects: ProjectDescriptor[];
}

export interface BuildProjectsInput {
  hosts: ProjectHost[];
}

/** A workspace that belongs to no project, on the host that runs it. */
export interface UnownedWorkspaceEntry {
  serverId: string;
  serverName: string;
  workspace: WorkspaceSummary;
}

export interface BuildProjectsResult {
  projects: ProjectSummary[];
  unownedWorkspaces: UnownedWorkspaceEntry[];
}

export function getProjectSummaryForHostProject(
  projects: readonly ProjectSummary[],
  serverId: string,
  projectId: string,
): ProjectSummary | undefined {
  for (const project of projects) {
    for (const host of project.hosts) {
      if (host.serverId === serverId && host.projectId === projectId) return project;
    }
  }
  return undefined;
}

export function getProjectHostEntry(
  project: ProjectSummary | undefined,
  serverId: string,
  projectId?: string,
): ProjectHostEntry | undefined {
  for (const host of project?.hosts ?? []) {
    if (host.serverId === serverId && (!projectId || host.projectId === projectId)) return host;
  }
  return undefined;
}

interface HostGroup {
  serverId: string;
  projectId: string;
  projectName: string;
  projectCustomName: string | null;
  serverName: string;
  isOnline: boolean;
  workspaces: WorkspaceDescriptor[];
  customIconRevision?: string | null;
  iconRevision?: string;
  // The project record exists before its first workspace. Keep its editable
  // root at the project boundary instead of deriving it from child rows.
  projectRoot: string;
}

interface HostProjectPlacement {
  project: HostProjectListItem;
  placement: HostProjectListItem["hosts"][number];
}

interface ProjectGroup {
  viewKey: string;
  projectName: string;
  projectCustomName: string | null;
  firstHost: HostGroup;
  hostsByServerId: Map<string, HostGroup> | null;
}

function buildHostProjectEntries(hosts: ProjectHost[]): HostProjectListItem[] {
  return buildWorkspaceStructure({
    sessions: hosts.map((host) => ({
      serverId: host.serverId,
      projects: host.projects,
      // Workspace membership is attached below in descriptor order.
      workspaces: [],
    })),
  }).projects;
}

function resolveHostRepoRoot(input: {
  projectRoot: string;
  workspaces: readonly WorkspaceDescriptor[];
}): string {
  return input.workspaces[0]?.projectRootPath || input.projectRoot;
}

/**
 * Resolve the workspace's pull/merge request number.
 *
 * The wire carries the number directly, so prefer it. `selectPrHintFromStatus`
 * is only the fallback: it derives the number by regex-parsing the PR/MR URL,
 * which yields null for a noncanonical or absent URL even when the daemon sent
 * a perfectly good number.
 */
function toChangeRequestNumber(workspace: WorkspaceDescriptor): number | null {
  const pullRequest = workspace.githubRuntime?.pullRequest;
  if (!pullRequest) return null;
  return pullRequest.number ?? selectPrHintFromStatus(pullRequest, workspace.forge)?.number ?? null;
}

function toWorkspaceSummary(workspace: WorkspaceDescriptor): WorkspaceSummary {
  return {
    id: workspace.id,
    name: workspace.name,
    ...(workspace.title ? { title: workspace.title } : {}),
    workspaceKind: workspace.workspaceKind,
    background: workspace.background ?? false,
    status: workspace.status,
    currentBranch: resolveWorkspaceBranch(workspace),
    ...(workspace.archivingAt ? { archivingAt: workspace.archivingAt } : {}),
    changeRequestNumber: toChangeRequestNumber(workspace),
    statusEnteredAt: workspace.statusEnteredAt,
  };
}

function toHostEntry(group: HostGroup): ProjectHostEntry {
  const workspaces = group.workspaces;
  const repoRoot = resolveHostRepoRoot(group);
  let canonical: WorkspaceDescriptor | undefined;
  const workspaceSummaries: WorkspaceSummary[] = [];
  for (const workspace of workspaces) {
    if (!canonical && workspace.projectRootPath === repoRoot) {
      canonical = workspace;
    }
    workspaceSummaries.push(toWorkspaceSummary(workspace));
  }
  canonical ??= workspaces[0];
  return {
    serverId: group.serverId,
    projectId: group.projectId,
    projectName: group.projectName,
    projectCustomName: group.projectCustomName,
    serverName: group.serverName,
    isOnline: group.isOnline,
    repoRoot,
    workspaceCount: workspaces.length,
    workspaces: workspaceSummaries,
    gitRuntime: canonical?.gitRuntime,
    githubRuntime: canonical?.githubRuntime,
    customIconRevision: canonical?.projectCustomIconRevision ?? group.customIconRevision,
    iconRevision: group.iconRevision,
  };
}

export function compareHosts(left: ProjectHostEntry, right: ProjectHostEntry): number {
  if (left.serverName !== right.serverName) {
    const name = compareText(left.serverName, right.serverName);
    if (name !== 0) {
      return name;
    }
  }
  if (left.serverId === right.serverId) {
    return 0;
  }
  return compareText(left.serverId, right.serverId);
}

export function compareProjects(left: ProjectSummary, right: ProjectSummary): number {
  if (left.projectName !== right.projectName) {
    const name = compareText(left.projectName, right.projectName);
    if (name !== 0) {
      return name;
    }
  }
  if (left.viewKey === right.viewKey) {
    return 0;
  }
  return compareText(left.viewKey, right.viewKey);
}

function buildHostRankMap(hosts: readonly ProjectHost[]): Map<string, number> | undefined {
  if (hosts.length <= 1) {
    return undefined;
  }
  const seen = new Set<string>();
  const uniqueHosts: Array<{ serverId: string; serverName: string }> = [];
  for (const host of hosts) {
    if (!seen.has(host.serverId)) {
      seen.add(host.serverId);
      uniqueHosts.push({ serverId: host.serverId, serverName: host.serverName });
    }
  }
  if (uniqueHosts.length <= 1) {
    return undefined;
  }
  uniqueHosts.sort((left, right) => {
    if (left.serverName !== right.serverName) {
      const name = compareText(left.serverName, right.serverName);
      if (name !== 0) {
        return name;
      }
    }
    if (left.serverId === right.serverId) {
      return 0;
    }
    return compareText(left.serverId, right.serverId);
  });
  const rankByServerId = new Map<string, number>();
  for (let i = 0; i < uniqueHosts.length; i += 1) {
    rankByServerId.set(uniqueHosts[i]!.serverId, i);
  }
  return rankByServerId;
}

function buildProjectNameRankMap(
  projects: readonly ProjectSummary[],
): Map<string, number> | undefined {
  const len = projects.length;
  if (len < 128) {
    return undefined;
  }
  const sampleSize = Math.min(len, 256);
  const sampleNames = new Set<string>();
  for (let i = 0; i < sampleSize; i += 1) {
    sampleNames.add(projects[i]!.projectName);
  }
  if (sampleNames.size > sampleSize * 0.85) {
    return undefined;
  }
  for (let i = sampleSize; i < len; i += 1) {
    sampleNames.add(projects[i]!.projectName);
  }
  if (sampleNames.size > len * 0.75) {
    return undefined;
  }

  const sortedNames = Array.from(sampleNames);
  if (sortedNames.length > 1) {
    sortedNames.sort(compareText);
  }
  const rankByName = new Map<string, number>();
  let rank = 0;
  let prev = sortedNames[0]!;
  rankByName.set(prev, 0);
  for (let i = 1; i < sortedNames.length; i += 1) {
    const curr = sortedNames[i]!;
    if (compareText(prev, curr) !== 0) {
      rank += 1;
      prev = curr;
    }
    rankByName.set(curr, rank);
  }
  return rankByName;
}

export function sortProjects(projects: ProjectSummary[]): ProjectSummary[] {
  if (projects.length <= 1) {
    return projects;
  }
  const rankByName = buildProjectNameRankMap(projects);
  if (!rankByName) {
    projects.sort(compareProjects);
    return projects;
  }

  const len = projects.length;
  const ranks = new Int32Array(len);
  const indices = new Int32Array(len);
  for (let i = 0; i < len; i += 1) {
    ranks[i] = rankByName.get(projects[i]!.projectName)!;
    indices[i] = i;
  }
  indices.sort((leftIdx, rightIdx) => {
    const rankDelta = ranks[leftIdx]! - ranks[rightIdx]!;
    if (rankDelta !== 0) {
      return rankDelta;
    }
    const leftKey = projects[leftIdx]!.viewKey;
    const rightKey = projects[rightIdx]!.viewKey;
    if (leftKey === rightKey) {
      return 0;
    }
    return compareText(leftKey, rightKey);
  });

  const sorted: ProjectSummary[] = [];
  for (let i = 0; i < len; i += 1) {
    sorted.push(projects[indices[i]!]!);
  }
  return sorted;
}

function toProjectSummary(
  draft: ProjectGroup,
  hostRankByServerId: Map<string, number> | undefined,
): ProjectSummary {
  if (draft.hostsByServerId === null) {
    const entry = toHostEntry(draft.firstHost);
    return {
      viewKey: draft.viewKey,
      projectName: draft.projectName,
      projectCustomName: draft.projectCustomName,
      hosts: [entry],
      totalWorkspaceCount: entry.workspaceCount,
      hostCount: 1,
      onlineHostCount: entry.isOnline ? 1 : 0,
    };
  }

  const hosts: ProjectHostEntry[] = [];
  let totalWorkspaceCount = 0;
  let onlineHostCount = 0;
  let hostsSorted = true;
  let prevRank = -1;
  for (const hostGroup of draft.hostsByServerId.values()) {
    const entry = toHostEntry(hostGroup);
    hosts.push(entry);
    totalWorkspaceCount += entry.workspaceCount;
    if (entry.isOnline) {
      onlineHostCount += 1;
    }
    if (hostRankByServerId) {
      const rank = hostRankByServerId.get(entry.serverId)!;
      if (rank < prevRank) {
        hostsSorted = false;
      }
      prevRank = rank;
    }
  }
  if (hosts.length > 1 && !hostsSorted) {
    if (hostRankByServerId) {
      hosts.sort(
        (left, right) =>
          hostRankByServerId.get(left.serverId)! - hostRankByServerId.get(right.serverId)!,
      );
    } else {
      hosts.sort(compareHosts);
    }
  }
  return {
    viewKey: draft.viewKey,
    projectName: draft.projectName,
    projectCustomName: draft.projectCustomName,
    hosts,
    totalWorkspaceCount,
    hostCount: hosts.length,
    onlineHostCount,
  };
}

function indexHostProjects(projects: readonly ProjectDescriptor[]): {
  firstProjectById: Map<string, ProjectDescriptor>;
  repoRootOverrideByProjectId: Map<string, string> | undefined;
} {
  const firstProjectById = new Map<string, ProjectDescriptor>();
  let repoRootOverrideByProjectId: Map<string, string> | undefined;
  for (const project of projects) {
    if (!firstProjectById.has(project.projectId)) {
      firstProjectById.set(project.projectId, project);
    } else {
      repoRootOverrideByProjectId ??= new Map();
      repoRootOverrideByProjectId.set(project.projectId, project.projectRootPath);
    }
  }
  return { firstProjectById, repoRootOverrideByProjectId };
}

function getOrCreateHostGroup(
  group: ProjectGroup,
  host: ProjectHost,
  create: () => HostGroup,
): HostGroup {
  if (group.hostsByServerId === null) {
    if (group.firstHost.serverId === host.serverId) {
      return group.firstHost;
    }
    const hostGroup = create();
    group.hostsByServerId = new Map([
      [group.firstHost.serverId, group.firstHost],
      [host.serverId, hostGroup],
    ]);
    return hostGroup;
  }
  let hostGroup = group.hostsByServerId.get(host.serverId);
  if (!hostGroup) {
    hostGroup = create();
    group.hostsByServerId.set(host.serverId, hostGroup);
  }
  return hostGroup;
}

function addHostProjects(
  groups: Map<string, ProjectGroup>,
  host: ProjectHost,
  hostProjects: readonly HostProjectPlacement[],
): void {
  const { firstProjectById, repoRootOverrideByProjectId } = indexHostProjects(host.projects);

  const groupByProjectId = new Map<string, HostGroup>();
  for (const { project: hostProject, placement } of hostProjects) {
    const projectId = placement.projectId;
    const metadata = firstProjectById.get(projectId);
    const customName = metadata?.projectCustomName;
    const displayName = metadata?.projectDisplayName ?? hostProject.projectName;
    const makeHostGroup = (): HostGroup => ({
      serverId: host.serverId,
      projectId,
      projectName: displayName,
      projectCustomName: customName ?? null,
      serverName: host.serverName,
      isOnline: host.isOnline,
      workspaces: [],
      customIconRevision: placement.customIconRevision,
      iconRevision: placement.iconRevision,
      projectRoot: repoRootOverrideByProjectId?.get(projectId) ?? metadata?.projectRootPath ?? "",
    });

    let hostGroup: HostGroup;
    const group = groups.get(hostProject.viewKey);
    if (!group) {
      hostGroup = makeHostGroup();
      groups.set(hostProject.viewKey, {
        viewKey: hostProject.viewKey,
        projectName: displayName,
        projectCustomName: customName ?? null,
        firstHost: hostGroup,
        hostsByServerId: null,
      });
    } else {
      if (customName && !group.projectCustomName) {
        group.projectCustomName = customName;
        group.projectName = displayName;
      }
      hostGroup = getOrCreateHostGroup(group, host, makeHostGroup);
    }
    if (projectId) groupByProjectId.set(projectId, hostGroup);
  }

  if (groupByProjectId.size === 0 || host.workspaces.length === 0) {
    return;
  }

  for (const workspace of host.workspaces) {
    if (workspace.projectId === null) continue;
    groupByProjectId.get(workspace.projectId)?.workspaces.push(workspace);
  }
}

export function buildProjects(input: BuildProjectsInput): BuildProjectsResult {
  const groups = new Map<string, ProjectGroup>();
  const placementsByHost = new Map<string, HostProjectPlacement[]>();
  for (const project of buildHostProjectEntries(input.hosts)) {
    for (const placement of project.hosts) {
      let placements = placementsByHost.get(placement.serverId);
      if (!placements) {
        placements = [];
        placementsByHost.set(placement.serverId, placements);
      }
      placements.push({ project, placement });
    }
  }
  for (const host of input.hosts) {
    const hostProjects = placementsByHost.get(host.serverId);
    if (hostProjects && hostProjects.length > 0) {
      addHostProjects(groups, host, hostProjects);
    }
  }

  const hostRankByServerId = buildHostRankMap(input.hosts);
  const projects: ProjectSummary[] = [];
  for (const group of groups.values()) {
    projects.push(toProjectSummary(group, hostRankByServerId));
  }

  const unownedWorkspaces = input.hosts.flatMap((host) =>
    host.workspaces
      .filter((workspace) => workspace.projectId === null)
      .map((workspace) => ({
        serverId: host.serverId,
        serverName: host.serverName,
        workspace: toWorkspaceSummary(workspace),
      })),
  );

  return { projects: sortProjects(projects), unownedWorkspaces };
}
