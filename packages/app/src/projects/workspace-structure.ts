import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";
import { compareNames, compareText } from "@/utils/collation";

export interface WorkspaceStructureHostPlacement {
  serverId: string;
  projectId: string;
  iconWorkingDir: string;
  worktreeSupport: "supported" | "unsupported" | "unknown";
  customIconRevision?: string | null;
  iconRevision?: string;
}

export interface WorkspaceStructureProject {
  viewKey: string;
  projectKey: string | null;
  projectName: string;
  projectKind: WorkspaceDescriptor["projectKind"] | "unknown";
  iconWorkingDir: string;
  hosts: WorkspaceStructureHostPlacement[];
  workspaceKeys: string[];
}

export interface WorkspaceStructure {
  projects: WorkspaceStructureProject[];
  /** Workspaces that belong to no project, across every host, in the active sort. */
  unownedWorkspaceKeys: string[];
}

interface WorkspaceStructureSession {
  serverId: string;
  projects: Iterable<ProjectDescriptor>;
  workspaces: Iterable<WorkspaceDescriptor>;
}

export type WorkspaceSort = "manual" | "created" | "lastPrompt";

interface WorkspaceSortItem {
  workspaceName: string;
  workspaceKey: string;
  sortTime: number;
}

interface ProjectDraft {
  viewKey: string;
  projectKey: string | null;
  projectName: string;
  hasCustomName: boolean;
  projectKind: WorkspaceDescriptor["projectKind"];
  iconWorkingDir: string;
  firstHost: WorkspaceStructureHostPlacement;
  hostsMap: Map<string, WorkspaceStructureHostPlacement> | null;
  workspaces: WorkspaceSortItem[];
}

/**
 * The single app boundary that turns host-local projects into grouped display projects, and
 * collects the workspaces that belong to no project into one list across hosts.
 */
export function buildWorkspaceStructure(input: {
  sessions: WorkspaceStructureSession[];
  workspaceSort?: WorkspaceSort;
}): WorkspaceStructure {
  const byProject = new Map<string, ProjectDraft>();
  const sessionProjects: Array<{ serverId: string; projects: ProjectDescriptor[] }> = [];
  const keyCountsByServer = new Map<string, Map<string, number>>();
  const allocatedViewKeys = new Set<string>();

  for (const session of input.sessions) {
    const serverId = session.serverId;
    const projects: ProjectDescriptor[] = [];
    let counts = keyCountsByServer.get(serverId);
    for (const project of session.projects) {
      projects.push(project);
      const sharedKey = project.projectKey;
      if (sharedKey) {
        allocatedViewKeys.add(sharedKey);
        if (!counts) {
          counts = new Map();
          keyCountsByServer.set(serverId, counts);
        }
        counts.set(sharedKey, (counts.get(sharedKey) ?? 0) + 1);
      }
    }
    if (projects.length > 0) {
      sessionProjects.push({ serverId, projects });
    }
  }

  const draftByServerProjectId = new Map<string, Map<string, ProjectDraft>>();

  for (let i = 0; i < sessionProjects.length; i += 1) {
    const { serverId, projects } = sessionProjects[i]!;
    const keyCounts = keyCountsByServer.get(serverId);
    let draftsByProjectId = draftByServerProjectId.get(serverId);
    if (!draftsByProjectId) {
      draftsByProjectId = new Map();
      draftByServerProjectId.set(serverId, draftsByProjectId);
    }
    for (let j = 0; j < projects.length; j += 1) {
      const project = projects[j]!;
      const draft = addProjectToView(byProject, keyCounts, allocatedViewKeys, serverId, project);
      draftsByProjectId.set(project.projectId, draft);
    }
  }

  const unownedWorkspaces: WorkspaceSortItem[] = [];
  for (const session of input.sessions) {
    const draftsByProjectId = draftByServerProjectId.get(session.serverId);
    const keyPrefix = `${session.serverId}:`;
    for (const workspace of session.workspaces) {
      let target: WorkspaceSortItem[];
      if (workspace.projectId === null) {
        target = unownedWorkspaces;
      } else {
        const draft = draftsByProjectId?.get(workspace.projectId);
        if (!draft) continue;
        target = draft.workspaces;
      }
      target.push({
        sortTime: workspaceSortTime(workspace, input.workspaceSort),
        workspaceName: workspace.name,
        workspaceKey: `${keyPrefix}${workspace.id}`,
      });
    }
  }
  const compareWorkspaces = input.workspaceSort
    ? compareWorkspaceTimes
    : compareWorkspaceStructureItems;

  const projects: WorkspaceStructureProject[] = [];
  for (const draft of byProject.values()) {
    projects.push({
      viewKey: draft.viewKey,
      projectKey: draft.projectKey,
      projectName: draft.projectName,
      projectKind: draft.projectKind,
      iconWorkingDir: draft.iconWorkingDir,
      hosts: draft.hostsMap ? Array.from(draft.hostsMap.values()) : [draft.firstHost],
      workspaceKeys: extractSortedWorkspaceKeys(draft.workspaces, compareWorkspaces),
    });
  }
  if (projects.length > 1) {
    projects.sort(compareWorkspaceStructureProjects);
  }
  return {
    projects,
    unownedWorkspaceKeys: extractSortedWorkspaceKeys(unownedWorkspaces, compareWorkspaces),
  };
}

function extractSortedWorkspaceKeys(
  workspaces: WorkspaceSortItem[],
  workspaceComparator: (left: WorkspaceSortItem, right: WorkspaceSortItem) => number,
): string[] {
  const workspaceCount = workspaces.length;
  if (workspaceCount === 0) return [];
  if (workspaceCount === 1) return [workspaces[0]!.workspaceKey];

  workspaces.sort(workspaceComparator);
  const workspaceKeys: string[] = [];
  for (let i = 0; i < workspaceCount; i += 1) {
    workspaceKeys.push(workspaces[i]!.workspaceKey);
  }
  return workspaceKeys;
}

function needsJsonEscape(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      return true;
    }
  }
  return false;
}

export function createProjectViewKey(
  identity:
    | { kind: "equivalence"; projectKey: string }
    | { kind: "placement"; serverId: string; projectId: string },
): string {
  if (identity.kind === "equivalence") {
    return identity.projectKey;
  }
  const { serverId, projectId } = identity;
  if (needsJsonEscape(serverId) || needsJsonEscape(projectId)) {
    return JSON.stringify([serverId, projectId]);
  }
  return `["${serverId}","${projectId}"]`;
}

function allocatePlacementViewKey(
  allocatedViewKeys: Set<string>,
  serverId: string,
  projectId: string,
): string {
  const legacyKey = createProjectViewKey({ kind: "placement", serverId, projectId });
  if (!allocatedViewKeys.has(legacyKey)) {
    allocatedViewKeys.add(legacyKey);
    return legacyKey;
  }

  const escapeNeeded = needsJsonEscape(serverId) || needsJsonEscape(projectId);
  for (let suffix = 0; ; suffix += 1) {
    const collisionKey = escapeNeeded
      ? JSON.stringify(["placement", serverId, projectId, suffix])
      : `["placement","${serverId}","${projectId}",${suffix}]`;
    if (allocatedViewKeys.has(collisionKey)) continue;
    allocatedViewKeys.add(collisionKey);
    return collisionKey;
  }
}

function addProjectToView(
  byProject: Map<string, ProjectDraft>,
  keyCounts: Map<string, number> | undefined,
  allocatedViewKeys: Set<string>,
  serverId: string,
  project: ProjectDescriptor,
): ProjectDraft {
  const sharedKey = project.projectKey ?? null;
  const canUseSharedKey = sharedKey !== null && keyCounts?.get(sharedKey) === 1;
  const viewKey = canUseSharedKey
    ? createProjectViewKey({ kind: "equivalence", projectKey: sharedKey })
    : allocatePlacementViewKey(allocatedViewKeys, serverId, project.projectId);
  const placement: WorkspaceStructureHostPlacement = {
    serverId,
    projectId: project.projectId,
    iconWorkingDir: project.projectRootPath,
    worktreeSupport: project.projectKind === "git" ? "supported" : "unsupported",
    customIconRevision: project.projectCustomIconRevision,
    iconRevision: project.projectIconRevision,
  };
  let draft = byProject.get(viewKey);
  if (!draft) {
    draft = {
      viewKey,
      projectKey: sharedKey,
      projectName:
        project.projectCustomName ??
        project.projectDisplayName ??
        projectDisplayNameFromProjectId(project.projectId),
      hasCustomName: Boolean(project.projectCustomName),
      projectKind: project.projectKind,
      iconWorkingDir: project.projectRootPath,
      firstHost: placement,
      hostsMap: null,
      workspaces: [],
    };
    byProject.set(viewKey, draft);
  } else {
    if (project.projectCustomName && !draft.hasCustomName) {
      draft.projectName = project.projectCustomName;
      draft.hasCustomName = true;
    }
    if (draft.hostsMap === null) {
      if (draft.firstHost.serverId === serverId) {
        draft.firstHost = placement;
      } else {
        const hostsMap = new Map<string, WorkspaceStructureHostPlacement>();
        hostsMap.set(draft.firstHost.serverId, draft.firstHost);
        hostsMap.set(serverId, placement);
        draft.hostsMap = hostsMap;
      }
    } else {
      draft.hostsMap.set(serverId, placement);
    }
  }
  return draft;
}

function compareWorkspaceStructureProjects(
  left: WorkspaceStructureProject,
  right: WorkspaceStructureProject,
): number {
  if (left.projectName !== right.projectName) {
    const nameDiff = compareNames(left.projectName, right.projectName);
    if (nameDiff !== 0) return nameDiff;
  }
  if (left.viewKey === right.viewKey) return 0;
  return compareText(left.viewKey, right.viewKey);
}

function compareWorkspaceStructureItems(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  if (left.workspaceName !== right.workspaceName) {
    const nameDiff = compareNames(left.workspaceName, right.workspaceName);
    if (nameDiff !== 0) return nameDiff;
  }
  if (left.workspaceKey === right.workspaceKey) return 0;
  return compareText(left.workspaceKey, right.workspaceKey);
}

export function workspaceSortTime(
  workspace: Pick<WorkspaceDescriptor, "createdAt" | "lastUserMessageAt">,
  sort: WorkspaceSort | undefined,
): number {
  if (!sort) return 0;
  const time =
    sort === "lastPrompt"
      ? (workspace.lastUserMessageAt ?? workspace.createdAt)
      : workspace.createdAt;
  return time?.getTime() ?? 0;
}

function compareWorkspaceTimes(left: WorkspaceSortItem, right: WorkspaceSortItem): number {
  const timeDiff = right.sortTime - left.sortTime;
  if (timeDiff) return timeDiff;
  if (left.workspaceKey === right.workspaceKey) return 0;
  return compareText(left.workspaceKey, right.workspaceKey);
}
