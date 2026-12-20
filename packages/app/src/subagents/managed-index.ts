import type { Agent } from "@/stores/session-store";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";

type AgentMap = ReadonlyMap<string, Agent>;
type ParentAgentIndex = Map<string, Set<string>>;
type ParentIndex = Map<string, ParentAgentIndex>;

const indexes = new WeakMap<AgentMap, Map<string, ParentIndex>>();

function agentParent(
  agent: Agent | undefined,
  serverId: string,
): { serverId: string; agentId: string } | undefined {
  if (!agent || agent.archivedAt || agent.background) return;
  return getParentAddressFromLabels(agent.labels, serverId) ?? undefined;
}

function cacheIndex(agents: AgentMap, serverId: string, index: ParentIndex): void {
  const cached = indexes.get(agents) ?? new Map();
  cached.set(serverId, index);
  indexes.set(agents, cached);
}

export function managedSubagentIds(
  agents: AgentMap,
  serverId: string,
  parentServerId: string,
  parentAgentId: string,
): ReadonlySet<string> | undefined {
  let index = indexes.get(agents)?.get(serverId);
  if (!index) {
    index = new Map();
    for (const [id, agent] of agents) {
      const parent = agentParent(agent, serverId);
      if (parent === undefined) continue;
      let byAgent = index.get(parent.serverId);
      if (!byAgent) {
        byAgent = new Map();
        index.set(parent.serverId, byAgent);
      }
      const ids = byAgent.get(parent.agentId);
      if (ids) ids.add(id);
      else byAgent.set(parent.agentId, new Set([id]));
    }
    cacheIndex(agents, serverId, index);
  }
  return index.get(parentServerId)?.get(parentAgentId);
}

export function inheritManagedSubagentIndex(
  previous: AgentMap,
  next: AgentMap,
  serverId: string,
  id: string,
): void {
  const index = indexes.get(previous)?.get(serverId);
  if (!index || previous === next) return;
  const oldParent = agentParent(previous.get(id), serverId);
  const newParent = agentParent(next.get(id), serverId);
  if (oldParent?.serverId === newParent?.serverId && oldParent?.agentId === newParent?.agentId) {
    cacheIndex(next, serverId, index);
    return;
  }
  // A moved or unhidden child keeps its original map position among timestamp ties.
  if (newParent !== undefined && previous.has(id)) return;
  const changed = new Map(index);
  if (oldParent !== undefined) {
    const byAgent = index.get(oldParent.serverId);
    const oldIds = byAgent?.get(oldParent.agentId);
    if (byAgent && oldIds) {
      const nextIds = new Set(oldIds);
      nextIds.delete(id);
      const nextByAgent = new Map(byAgent);
      if (nextIds.size > 0) nextByAgent.set(oldParent.agentId, nextIds);
      else nextByAgent.delete(oldParent.agentId);
      if (nextByAgent.size > 0) changed.set(oldParent.serverId, nextByAgent);
      else changed.delete(oldParent.serverId);
    }
  }
  if (newParent !== undefined) {
    const byAgent = changed.get(newParent.serverId);
    const nextByAgent = new Map(byAgent);
    const existingIds = nextByAgent.get(newParent.agentId);
    const nextIds = existingIds ? new Set(existingIds) : new Set<string>();
    nextIds.add(id);
    nextByAgent.set(newParent.agentId, nextIds);
    changed.set(newParent.serverId, nextByAgent);
  }
  cacheIndex(next, serverId, changed);
}
