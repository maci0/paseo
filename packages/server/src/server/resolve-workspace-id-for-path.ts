import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";

import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "./workspace-registry.js";

export async function resolveRegisteredWorkspaceIdForPath(
  registry: WorkspaceRegistry,
  cwd: string,
): Promise<string | null> {
  if (!registry.listAtPath) return resolveWorkspaceIdForPath(cwd, await registry.listAll());
  const exactPath = resolve(cwd);
  const exact = await registry.listAtPath(exactPath);
  const match = exact.find((workspace) => !workspace.archivedAt) ?? exact[0];
  if (match) return match.workspaceId;

  const userHome = resolve(homedir());
  let path = exactPath;
  for (let parent = dirname(path); parent !== path; parent = dirname(path)) {
    path = parent;
    if (path === userHome) continue;
    const ancestor = (await registry.listAtPath(path)).find((workspace) => !workspace.archivedAt);
    if (ancestor) return ancestor.workspaceId;
  }
  return null;
}

// external path→workspace adapter, not ownership.
//
// Resolves a raw filesystem path to a single workspace id ONLY at the boundary
// where a client hands the daemon a bare worktree path with no id:
// archive-by-path (old client / CLI), auto-archive-after-merge, and the MCP
// `archive_worktree` tool. It is NEVER used to attribute agent status or place
// agents under a workspace — those are keyed by `workspaceId`, and git facts
// derive from a workspace's OWN cwd (id → cwd).
//
// Resolution: active exact match, archived exact match, then the deepest enclosing
// workspace directory, never the home directory; null when nothing encloses it.
export function resolveWorkspaceIdForPath(
  cwd: string,
  workspaces: Iterable<PersistedWorkspaceRecord>,
): string | null {
  const resolvedCwd = resolve(cwd);
  const userHome = resolve(homedir());
  let archivedExactId: string | null = null;
  let bestMatchLength = 0;
  let bestMatchId: string | null = null;
  for (const workspace of workspaces) {
    const workspaceCwd = resolve(workspace.cwd);
    if (workspaceCwd === resolvedCwd) {
      if (!workspace.archivedAt) return workspace.workspaceId;
      archivedExactId ??= workspace.workspaceId;
      continue;
    }
    if (
      archivedExactId !== null ||
      workspace.archivedAt ||
      workspaceCwd.length <= bestMatchLength ||
      workspaceCwd === userHome ||
      !resolvedCwd.startsWith(workspaceCwd) ||
      (!workspaceCwd.endsWith(sep) && resolvedCwd[workspaceCwd.length] !== sep)
    ) {
      continue;
    }
    bestMatchLength = workspaceCwd.length;
    bestMatchId = workspace.workspaceId;
  }
  return archivedExactId ?? bestMatchId;
}
