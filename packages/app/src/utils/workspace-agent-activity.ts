import { getWorkspaceStateBucketPriority } from "@getpaseo/protocol/agent-state-bucket";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { deriveSidebarStateBucket } from "./sidebar-agent-state";

export interface WorkspaceAgentActivity {
  agentId: string;
  status: WorkspaceDescriptor["status"];
  enteredAt: Date | null;
}

const orderedActivityTimes = new WeakSet<ReadonlyMap<string, Agent>>();

function workspaceAgentStatus(agent: Agent): Agent["status"] {
  if (agent.turn.phase !== "idle") return "running";
  return agent.status === "running" ? "idle" : agent.status;
}

function agentActivityTime(agent: Agent): Date {
  return agent.attentionTimestamp ?? agent.updatedAt;
}

function isActivityCandidate(agent: Agent, agents: ReadonlyMap<string, Agent>): boolean {
  if (agent.archivedAt || agent.background || !agent.workspaceId) return false;
  const parent = agent.parentAgentId ? agents.get(agent.parentAgentId) : undefined;
  return isWorkspaceRootAgent(agent, parent);
}

function workspaceActivity(agent: Agent): WorkspaceAgentActivity {
  return {
    agentId: agent.id,
    status: deriveSidebarStateBucket({
      status: workspaceAgentStatus(agent),
      backgroundWork: agent.backgroundWork,
      waitingOn: agent.waitingOn,
      pendingPermissionCount: agent.pendingPermissions.length,
      requiresAttention: agent.requiresAttention,
      attentionReason: agent.attentionReason,
    }),
    enteredAt: agentActivityTime(agent),
  };
}

function retainActivityEntry(
  activity: WorkspaceAgentActivity,
  previous: WorkspaceAgentActivity | undefined,
  agents: ReadonlyMap<string, Agent>,
): WorkspaceAgentActivity {
  if (previous?.status !== activity.status) return activity;
  if (previous.agentId === activity.agentId) return previous;
  // Usage updates can alternate the winning agent without entering a different status.
  return agents.get(activity.agentId)?.attentionTimestamp
    ? activity
    : { ...activity, enteredAt: previous.enteredAt };
}

/** Update an existing agent in its workspace when its effect on the winner is known. */
export function updateWorkspaceAgentActivityIndex(
  before: ReadonlyMap<string, Agent>,
  after: ReadonlyMap<string, Agent>,
  activity: Map<string, WorkspaceAgentActivity>,
  changedAgentId?: string,
): Map<string, WorkspaceAgentActivity> {
  if (changedAgentId !== undefined && orderedActivityTimes.has(before)) {
    const update = updateWorkspaceActivity(before, after, activity, changedAgentId);
    if (update) {
      orderedActivityTimes.add(after);
      return update;
    }
  }
  return buildWorkspaceAgentActivityIndex(after, activity);
}

function updateWorkspaceActivity(
  before: ReadonlyMap<string, Agent>,
  after: ReadonlyMap<string, Agent>,
  activity: Map<string, WorkspaceAgentActivity>,
  agentId: string,
): Map<string, WorkspaceAgentActivity> | undefined {
  const oldAgent = before.get(agentId);
  const agent = after.get(agentId);
  if (!oldAgent || !agent || oldAgent.workspaceId !== agent.workspaceId) return;

  const workspaceId = agent.workspaceId;
  if (!workspaceId) return activity;
  const previous = activity.get(workspaceId);
  if (!isActivityCandidate(agent, after)) {
    return previous?.agentId === agentId ? undefined : activity;
  }

  const enteredAt = agentActivityTime(agent);
  if (!Number.isFinite(enteredAt.getTime())) return;
  const candidate = workspaceActivity(agent);
  if (previous) {
    const winner = before.get(previous.agentId);
    if (!winner) return;
    const winnerTime = agentActivityTime(winner);
    if (previous.agentId === agentId) {
      if (candidate.status !== previous.status || enteredAt < winnerTime) return;
    } else {
      const previousActivity = { ...previous, enteredAt: winnerTime };
      if (!outranks(candidate.status, enteredAt, previousActivity)) {
        if (candidate.status === previous.status && +enteredAt === +winnerTime) return;
        return activity;
      }
    }
  }

  const next = retainActivityEntry(candidate, previous, after);
  return previous === next ? activity : new Map(activity).set(workspaceId, next);
}

export function buildWorkspaceAgentActivityIndex(
  agents: ReadonlyMap<string, Agent>,
  previous?: ReadonlyMap<string, WorkspaceAgentActivity>,
): Map<string, WorkspaceAgentActivity> {
  const activityByWorkspaceId = new Map<string, WorkspaceAgentActivity>();
  let ordered = true;

  for (const agent of agents.values()) {
    if (!agent.workspaceId || !isActivityCandidate(agent, agents)) continue;

    const activity = workspaceActivity(agent);
    const enteredAt = agentActivityTime(agent);
    if (!Number.isFinite(enteredAt.getTime())) ordered = false;
    if (outranks(activity.status, enteredAt, activityByWorkspaceId.get(agent.workspaceId))) {
      activityByWorkspaceId.set(agent.workspaceId, activity);
    }
  }

  if (ordered) orderedActivityTimes.add(agents);
  else orderedActivityTimes.delete(agents);

  for (const [workspaceId, activity] of activityByWorkspaceId) {
    const retained = retainActivityEntry(activity, previous?.get(workspaceId), agents);
    if (retained !== activity) activityByWorkspaceId.set(workspaceId, retained);
  }

  if (previous && areWorkspaceAgentActivityIndexesIdentical(previous, activityByWorkspaceId)) {
    return previous instanceof Map ? previous : new Map(previous);
  }
  return activityByWorkspaceId;
}

function outranks(
  status: WorkspaceAgentActivity["status"],
  enteredAt: Date,
  current: WorkspaceAgentActivity | undefined,
): boolean {
  if (!current) return true;
  const priorityDifference =
    getWorkspaceStateBucketPriority(status) - getWorkspaceStateBucketPriority(current.status);
  return (
    priorityDifference < 0 ||
    (priorityDifference === 0 && (!current.enteredAt || enteredAt > current.enteredAt))
  );
}

function areWorkspaceAgentActivityIndexesIdentical(
  previous: ReadonlyMap<string, WorkspaceAgentActivity>,
  next: ReadonlyMap<string, WorkspaceAgentActivity>,
): boolean {
  if (previous.size !== next.size) {
    return false;
  }
  for (const [workspaceId, activity] of next) {
    if (previous.get(workspaceId) !== activity) {
      return false;
    }
  }
  return true;
}
