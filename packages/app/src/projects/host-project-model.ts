import type { WorkspaceDescriptor } from "@/stores/session-store";
import type {
  WorkspaceStructureHostPlacement,
  WorkspaceStructureProject,
} from "@/projects/workspace-structure";
import { createProjectViewKey } from "@/projects/workspace-structure";
import { compareNames, compareText } from "@/utils/collation";

export type HostProjectListItem = WorkspaceStructureProject;

export interface HostProjectRouteContext {
  serverId: string;
  projectId?: string;
  displayName?: string;
  sourceDirectory?: string;
}

function trimOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : undefined;
}

export function canCreateWorktreeForProjectKind(
  projectKind: WorkspaceDescriptor["projectKind"],
): boolean {
  // Null when the workspace belongs to no project, which has nothing to make a worktree of.
  return projectKind === "git";
}

export function hostProjectFromRoute(route: HostProjectRouteContext): HostProjectListItem | null {
  const projectId = route.projectId?.trim() || undefined;
  const iconWorkingDir = trimOptional(route.sourceDirectory);
  if (!projectId || !iconWorkingDir) {
    return null;
  }
  return {
    viewKey: createProjectViewKey({ kind: "placement", serverId: route.serverId, projectId }),
    projectKey: null,
    projectName: trimOptional(route.displayName) || projectId,
    projectKind: "unknown",
    iconWorkingDir,
    hosts: [
      {
        serverId: route.serverId,
        projectId,
        iconWorkingDir,
        worktreeSupport: "unknown",
      },
    ],
    workspaceKeys: [],
  };
}

export function hostProjectFromWorkspace(input: {
  serverId: string;
  workspace: WorkspaceDescriptor | null;
}): HostProjectListItem | null {
  if (!input.workspace) {
    return null;
  }
  const projectId = input.workspace.projectId?.trim();
  const iconWorkingDir = input.workspace.projectRootPath?.trim();
  const projectKind = input.workspace.projectKind;
  if (!projectId || !iconWorkingDir || !projectKind) {
    return null;
  }
  const canCreate = canCreateWorktreeForProjectKind(projectKind);
  return {
    viewKey: createProjectViewKey({
      kind: "placement",
      serverId: input.serverId,
      projectId,
    }),
    projectKey: input.workspace.project?.projectKey ?? null,
    projectName: input.workspace.projectDisplayName || projectId,
    projectKind,
    iconWorkingDir,
    hosts: [
      {
        serverId: input.serverId,
        projectId,
        iconWorkingDir,
        worktreeSupport: canCreate ? "supported" : "unsupported",
        customIconRevision: input.workspace.projectCustomIconRevision,
      },
    ],
    workspaceKeys: [`${input.serverId}:${input.workspace.id}`],
  };
}

function projectCanCreateWorktree(project: HostProjectListItem): boolean {
  return project.hosts.some((host) => host.worktreeSupport !== "unsupported");
}

function getHostProjectPlacement(
  project: HostProjectListItem,
  serverId: string,
): WorkspaceStructureHostPlacement | null {
  for (const host of project.hosts) {
    if (host.serverId === serverId) return host;
  }
  return null;
}

export function getWorktreeSupportForHostProject(input: {
  project: HostProjectListItem;
  serverId: string;
}): WorkspaceStructureHostPlacement["worktreeSupport"] {
  return getHostProjectPlacement(input.project, input.serverId)?.worktreeSupport ?? "unknown";
}

export function getHostProjectSourceDirectory(
  project: HostProjectListItem,
  serverId: string,
): string | null {
  return getHostProjectPlacement(project, serverId)?.iconWorkingDir ?? null;
}

export function getHostProjectId(project: HostProjectListItem, serverId: string): string | null {
  return getHostProjectPlacement(project, serverId)?.projectId ?? null;
}

export function canCreateWorkspaceForHostProject(input: {
  project: HostProjectListItem;
  serverId: string;
  allowAllProjects: boolean;
}): boolean {
  const host = getHostProjectPlacement(input.project, input.serverId);
  if (!host) {
    return false;
  }
  return input.allowAllProjects || host.worktreeSupport !== "unsupported";
}

// Reopening the launcher can reuse the same immutable catalog.
const lastWorkspaceProjectFilter = new WeakMap<
  readonly HostProjectListItem[],
  { serverId: string; allowAllProjects: boolean; projects: readonly HostProjectListItem[] }
>();

export function filterWorkspaceProjectsForHost(input: {
  projects: readonly HostProjectListItem[];
  serverId: string;
  allowAllProjects: boolean;
}): readonly HostProjectListItem[] {
  const cached = lastWorkspaceProjectFilter.get(input.projects);
  if (cached?.serverId === input.serverId && cached.allowAllProjects === input.allowAllProjects) {
    return cached.projects;
  }
  const projects = input.projects.filter((project) =>
    canCreateWorkspaceForHostProject({
      project,
      serverId: input.serverId,
      allowAllProjects: input.allowAllProjects,
    }),
  );
  lastWorkspaceProjectFilter.set(input.projects, {
    serverId: input.serverId,
    allowAllProjects: input.allowAllProjects,
    projects,
  });
  return projects;
}

function compareHostProjectsForServer(
  left: HostProjectListItem,
  right: HostProjectListItem,
  serverId: string,
): number {
  return (
    compareNames(left.projectName, right.projectName) ||
    compareText(getHostProjectId(left, serverId) ?? "", getHostProjectId(right, serverId) ?? "") ||
    compareText(left.viewKey, right.viewKey)
  );
}

export function resolveExactHostProjectCandidate(input: {
  candidate: HostProjectListItem;
  projects: readonly HostProjectListItem[];
  serverId: string;
}): HostProjectListItem | null {
  const { candidate, projects, serverId } = input;
  const candidatePlacement = getHostProjectId(candidate, serverId);
  if (candidate.projectKey === null) {
    return candidatePlacement
      ? (projects.find((project) => getHostProjectId(project, serverId) === candidatePlacement) ??
          null)
      : null;
  }

  let exactView: HostProjectListItem | undefined;
  for (const project of projects) {
    if (candidatePlacement && getHostProjectId(project, serverId) === candidatePlacement) {
      return project;
    }
    if (!exactView && project.viewKey === candidate.viewKey) {
      exactView = project;
      if (!candidatePlacement) break;
    }
  }
  return exactView?.projectKey === candidate.projectKey ? exactView : null;
}

export function resolveEquivalentHostProjectCandidate(input: {
  candidate: HostProjectListItem;
  projects: readonly HostProjectListItem[];
  serverId: string;
}): HostProjectListItem | null {
  if (input.candidate.projectKey === null) return null;
  let best: HostProjectListItem | null = null;
  for (const project of input.projects) {
    if (project.projectKey !== input.candidate.projectKey) continue;
    if (!best || compareHostProjectsForServer(project, best, input.serverId) < 0) {
      best = project;
    }
  }
  return best;
}

export function resolveHostProjectCandidate(input: {
  candidate: HostProjectListItem;
  projects: readonly HostProjectListItem[];
  serverId: string;
}): HostProjectListItem | null {
  return resolveExactHostProjectCandidate(input) ?? resolveEquivalentHostProjectCandidate(input);
}

export function resolveInitialWorkspaceProject(input: {
  routeProject: HostProjectListItem | null;
  lastActiveProject: HostProjectListItem | null;
  projects: readonly HostProjectListItem[];
  serverId: string;
  allowAllProjects: boolean;
}): HostProjectListItem | null {
  const candidates = [input.routeProject, input.lastActiveProject];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const hydratedProject =
      resolveHostProjectCandidate({
        candidate,
        projects: input.projects,
        serverId: input.serverId,
      }) ?? candidate;
    if (
      canCreateWorkspaceForHostProject({
        project: hydratedProject,
        serverId: input.serverId,
        allowAllProjects: input.allowAllProjects,
      })
    ) {
      return hydratedProject;
    }
  }

  return input.projects[0] ?? null;
}

export function resolveInitialWorktreeProject(input: {
  routeProject: HostProjectListItem | null;
  lastActiveProject: HostProjectListItem | null;
  projects: readonly HostProjectListItem[];
}): HostProjectListItem | null {
  if (input.routeProject && projectCanCreateWorktree(input.routeProject)) {
    return input.routeProject;
  }
  if (input.lastActiveProject && projectCanCreateWorktree(input.lastActiveProject)) {
    return input.lastActiveProject;
  }
  return input.projects.find((project) => projectCanCreateWorktree(project)) ?? null;
}

export function resolveSelectedHostProject(input: {
  selectedViewKey: string | null;
  projects: readonly HostProjectListItem[];
  routeProject: HostProjectListItem | null;
  lastActiveProject: HostProjectListItem | null;
}): HostProjectListItem | null {
  const selectedViewKey = input.selectedViewKey?.trim() ?? "";
  if (!selectedViewKey) {
    return null;
  }

  return (
    input.projects.find((project) => project.viewKey === selectedViewKey) ??
    (input.routeProject?.viewKey === selectedViewKey ? input.routeProject : null) ??
    (input.lastActiveProject?.viewKey === selectedViewKey ? input.lastActiveProject : null)
  );
}
