import type { PendingCreateAttempt } from "@/stores/create-flow-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabSnapshot } from "@/stores/workspace-layout-actions";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export interface WorkspaceAgentVisibility {
  activeAgentIds: Set<string>;
  activeAgentIdsAreCanonical?: boolean;
  autoOpenAgentIds: Set<string>;
  foreignAgentIds: Set<string>;
}

export function deriveWorkspaceAgentVisibility(input: {
  sessionAgents: Map<string, Agent> | undefined;
  agentDetails?: Map<string, Agent> | undefined;
  workspaceId: string | null | undefined;
  foreignAgentCandidates?: ReadonlySet<string>;
}): WorkspaceAgentVisibility {
  const { sessionAgents, agentDetails } = input;
  const workspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!workspaceId) {
    return {
      activeAgentIds: new Set<string>(),
      autoOpenAgentIds: new Set<string>(),
      foreignAgentIds: new Set<string>(),
    };
  }

  const activeAgentIds = new Set<string>();
  const autoOpenCandidates: Agent[] = [];
  const foreignAgentIds = new Set<string>();
  let activeAgentIdsAreCanonical = true;
  for (const agent of sessionAgents?.values() ?? []) {
    const ownerId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    if (ownerId !== workspaceId) {
      if (ownerId && !input.foreignAgentCandidates) {
        foreignAgentIds.add(agent.id);
      }
      continue;
    }
    if (!agent.archivedAt) {
      // A background agent stays active so a tab opened by id isn't pruned, but never auto-opens.
      activeAgentIds.add(agent.id);
      activeAgentIdsAreCanonical &&= normalizeWorkspaceOpaqueId(agent.id) === agent.id;
      if (shouldAutoOpenAgent({ agent, sessionAgents, agentDetails })) {
        autoOpenCandidates.push(agent);
      }
    }
  }
  // Tabs open in the order their agents were created, so a workspace's first agent stays first.
  autoOpenCandidates.sort(compareAgentsByCreation);
  const autoOpenAgentIds = new Set<string>();
  for (const agent of autoOpenCandidates) {
    autoOpenAgentIds.add(agent.id);
  }
  if (input.foreignAgentCandidates) {
    for (const agentId of input.foreignAgentCandidates) {
      const agent = sessionAgents?.get(agentId) ?? agentDetails?.get(agentId);
      const ownerId = normalizeWorkspaceOpaqueId(agent?.workspaceId);
      if (ownerId && ownerId !== workspaceId) foreignAgentIds.add(agentId);
    }
    return { activeAgentIds, activeAgentIdsAreCanonical, autoOpenAgentIds, foreignAgentIds };
  }
  addForeignAgentDetails(foreignAgentIds, sessionAgents, agentDetails, workspaceId);
  return { activeAgentIds, activeAgentIdsAreCanonical, autoOpenAgentIds, foreignAgentIds };
}

function addForeignAgentDetails(
  foreignAgentIds: Set<string>,
  sessionAgents: ReadonlyMap<string, Agent> | undefined,
  agentDetails: ReadonlyMap<string, Agent> | undefined,
  workspaceId: string,
): void {
  for (const agent of agentDetails?.values() ?? []) {
    if (sessionAgents?.has(agent.id)) {
      continue;
    }
    const ownerId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    if (ownerId && ownerId !== workspaceId) {
      foreignAgentIds.add(agent.id);
    }
  }
}

function compareAgentsByCreation(a: Agent, b: Agent): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
}

export function hasForeignWorkspaceOwner(
  session: AgentMapsSnapshot["sessions"][string],
  workspaceId: string,
  agentId: string,
): boolean {
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const ownerId = normalizeWorkspaceOpaqueId(agent?.workspaceId);
  return ownerId !== null && ownerId !== normalizeWorkspaceOpaqueId(workspaceId);
}

function shouldAutoOpenAgent(input: {
  agent: Agent;
  sessionAgents: Map<string, Agent> | undefined;
  agentDetails: Map<string, Agent> | undefined;
}): boolean {
  const { agent, sessionAgents, agentDetails } = input;
  if (agent.background) {
    return false;
  }
  const parentAgent = agent.parentAgentId
    ? (sessionAgents?.get(agent.parentAgentId) ?? agentDetails?.get(agent.parentAgentId))
    : undefined;
  return isWorkspaceRootAgent(agent, parentAgent);
}

const visibilityMapKeys = new WeakMap<Map<string, Agent>, object>();

function visibilityMapKey(agents: Map<string, Agent> | undefined): object | undefined {
  if (!agents) return undefined;
  let key = visibilityMapKeys.get(agents);
  if (!key) {
    key = {};
    visibilityMapKeys.set(agents, key);
  }
  return key;
}

// The directory supplies the ID only when the rest of the map is unchanged.
export function inheritWorkspaceAgentVisibility(
  before: Map<string, Agent>,
  after: Map<string, Agent>,
  agentId: string,
): void {
  const key = visibilityMapKeys.get(before);
  if (!key || before === after) return;
  const old = before.get(agentId);
  const next = after.get(agentId);
  if (
    old &&
    next &&
    old.id === next.id &&
    old.workspaceId === next.workspaceId &&
    old.parentAgentId === next.parentAgentId &&
    Boolean(old.archivedAt) === Boolean(next.archivedAt) &&
    Boolean(old.background) === Boolean(next.background) &&
    Object.is(old.createdAt.getTime(), next.createdAt.getTime())
  ) {
    visibilityMapKeys.set(after, key);
  }
}

interface AgentMapsSnapshot {
  sessions: Record<
    string,
    { agents: Map<string, Agent>; agentDetails: Map<string, Agent> } | undefined
  >;
}

// Session-store selectors run on every store update, including every stream tick, which
// leaves the agent maps untouched. Reuse the result until visibility inputs change, and
// retain it when recomputing yields the same sets.
export function createWorkspaceAgentVisibilitySelector(input: {
  serverId: string;
  workspaceId: string | null | undefined;
  foreignAgentCandidates?: ReadonlySet<string>;
}): (state: AgentMapsSnapshot) => WorkspaceAgentVisibility {
  let previousAgents: object | undefined;
  let previousAgentDetails: object | undefined;
  let previousVisibility: WorkspaceAgentVisibility | null = null;

  return (state) => {
    const session = state.sessions[input.serverId];
    const agents = session?.agents;
    const agentDetails = session?.agentDetails;
    const agentKey = visibilityMapKey(agents);
    const detailKey = visibilityMapKey(agentDetails);
    if (previousVisibility && agentKey === previousAgents && detailKey === previousAgentDetails) {
      return previousVisibility;
    }

    const visibility = deriveWorkspaceAgentVisibility({
      sessionAgents: agents,
      agentDetails,
      workspaceId: input.workspaceId,
      foreignAgentCandidates: input.foreignAgentCandidates,
    });
    previousAgents = agentKey;
    previousAgentDetails = detailKey;
    if (!previousVisibility || !workspaceAgentVisibilityEqual(previousVisibility, visibility)) {
      previousVisibility = visibility;
    }
    return previousVisibility;
  };
}

export function createWorkspacePendingDraftSelector(
  tabs: Iterable<Pick<WorkspaceTab, "target">>,
  serverId: string,
) {
  const draftIds: string[] = [];
  for (const { target } of tabs) {
    if (target.kind === "draft") draftIds.push(target.draftId);
  }
  return (state: { pendingByDraftId: Record<string, PendingCreateAttempt> }) =>
    draftIds.some((draftId) => {
      const pending = state.pendingByDraftId[draftId];
      return pending?.serverId === serverId && pending.lifecycle === "active";
    });
}

export function buildWorkspaceTabSnapshot(input: {
  agentVisibility: WorkspaceAgentVisibility;
  agentsHydrated: boolean;
  terminalsHydrated: boolean;
  terminalsSettled?: boolean;
  knownTerminalIds: Iterable<string>;
  standaloneTerminalIds: Iterable<string>;
  hasActivePendingTerminalCreate: boolean;
  hasActivePendingDraftCreate: boolean;
}): WorkspaceTabSnapshot {
  return {
    agentsHydrated: input.agentsHydrated,
    terminalsHydrated: input.terminalsHydrated,
    ...(input.terminalsSettled !== undefined ? { terminalsSettled: input.terminalsSettled } : {}),
    activeAgentIds: input.agentVisibility.activeAgentIds,
    ...(input.agentVisibility.activeAgentIdsAreCanonical
      ? { canonicalActiveAgentIds: input.agentVisibility.activeAgentIds }
      : {}),
    autoOpenAgentIds: input.agentVisibility.autoOpenAgentIds,
    foreignAgentIds: input.agentVisibility.foreignAgentIds,
    knownTerminalIds: input.knownTerminalIds,
    standaloneTerminalIds: input.standaloneTerminalIds,
    hasActivePendingTerminalCreate: input.hasActivePendingTerminalCreate,
    hasActivePendingDraftCreate: input.hasActivePendingDraftCreate,
  };
}

export function workspaceAgentVisibilityEqual(
  a: WorkspaceAgentVisibility,
  b: WorkspaceAgentVisibility,
): boolean {
  return (
    a === b ||
    (setsEqual(a.activeAgentIds, b.activeAgentIds) &&
      setsEqual(a.autoOpenAgentIds, b.autoOpenAgentIds) &&
      setsEqual(a.foreignAgentIds, b.foreignAgentIds))
  );
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}

// Prune agent tabs that are no longer active once agents are hydrated.
// Archived agents get pruned so that archiving on one client closes the tab on all clients.
export function shouldPruneWorkspaceAgentTab(input: {
  agentId: string;
  agentsHydrated: boolean;
  activeAgentIds: Set<string>;
}): boolean {
  if (!input.agentId.trim()) {
    return false;
  }
  if (!input.agentsHydrated) {
    return false;
  }
  return !input.activeAgentIds.has(input.agentId);
}
