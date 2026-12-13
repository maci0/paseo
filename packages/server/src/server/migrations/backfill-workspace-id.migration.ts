// COMPAT(workspaceIdBackfill): one-time legacy backfill, delete after 2026-12-16
// once floor >= the release that always stamps workspaceId at create time.
//
// This is the ONLY place in the codebase that maps a cwd to a workspaceId.
// Every other code path treats a record's `workspaceId` field as authoritative
// ownership. Legacy agent records persisted before workspaceId stamping have no
// owner, so this migration stamps each one with the workspace that owned its
// directory at the time it was written. It runs once at startup and writes the
// id back to storage, after which all runtime code can assume the field exists.
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";

import type { Logger } from "pino";

import type { AgentStorage } from "../agent/agent-storage.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";

// Picks the workspace that owned `cwd` for a legacy, unstamped agent record.
// Prefers an exact-cwd workspace (oldest wins) and otherwise attributes to the
// deepest enclosing workspace directory, never letting the home directory own
// descendants. Live records only consider live workspaces; archived records can
// resolve to archived workspaces so History/restore retains legacy ownership.
// Used only by the one-time backfill below.
async function resolveLegacyWorkspaceOwner(
  cwd: string,
  listAtPath: (path: string) => Promise<readonly PersistedWorkspaceRecord[]>,
  includeArchived: boolean,
): Promise<string | null> {
  const exact = resolve(cwd);
  const userHome = resolve(homedir());
  let path = exact;
  while (true) {
    if (path === exact || (path !== userHome && !path.endsWith(sep))) {
      let oldest: PersistedWorkspaceRecord | undefined;
      for (const candidate of await listAtPath(path)) {
        if (!includeArchived && candidate.archivedAt) continue;
        if (!oldest || candidate.createdAt < oldest.createdAt) oldest = candidate;
      }
      if (oldest) return oldest.workspaceId;
    }
    const parent = dirname(path);
    if (parent === path) return null;
    path = parent;
  }
}

export async function backfillWorkspaceIdForLegacyAgents(options: {
  agentStorage: AgentStorage;
  workspaceRegistry: Pick<WorkspaceRegistry, "listAll" | "listAtPath">;
  logger: Logger;
}): Promise<number> {
  // One-time migration updates archived agents as well as active agents.
  const records = await options.agentStorage.listWithoutWorkspace();
  if (records.length === 0) return 0;

  // One-time migration resolves ownership against archived workspace history.
  const { workspaceRegistry } = options;
  const byPath = new Map<string, PersistedWorkspaceRecord[]>();
  if (!workspaceRegistry.listAtPath) {
    for (const workspace of await workspaceRegistry.listAll()) {
      const path = resolve(workspace.cwd);
      const matches = byPath.get(path);
      if (matches) matches.push(workspace);
      else byPath.set(path, [workspace]);
    }
  }
  const listAtPath = (path: string) =>
    workspaceRegistry.listAtPath?.(path) ?? Promise.resolve(byPath.get(path) ?? []);
  let migrated = 0;

  for (const record of records) {
    const workspaceId = await resolveLegacyWorkspaceOwner(
      record.cwd,
      listAtPath,
      record.archivedAt != null,
    );
    if (!workspaceId) {
      continue;
    }

    await options.agentStorage.upsert({ ...record, workspaceId });
    migrated += 1;
  }

  if (migrated > 0) {
    options.logger.info({ migrated }, "Backfilled workspaceId for legacy agent records");
  }
  return migrated;
}
