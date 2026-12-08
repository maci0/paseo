import type { AgentAttentionReason } from "@getpaseo/protocol/agent-attention-notification";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

type AgentAttentionSnapshot = Pick<
  AgentSnapshotPayload,
  | "id"
  | "workspaceId"
  | "archivedAt"
  | "requiresAttention"
  | "pendingPermissions"
  | "attentionReason"
>;

/** Attention belongs to the owning workspace, including when siblings share a directory. */
export function groupClearableAgentIds(
  agents: readonly AgentAttentionSnapshot[],
): Map<string, string[]> {
  const byWorkspace = new Map<string, string[]>();
  for (const agent of agents) {
    const { workspaceId } = agent;
    if (
      workspaceId == null ||
      agent.archivedAt ||
      agent.requiresAttention !== true ||
      (agent.pendingPermissions?.length ?? 0) > 0 ||
      agent.attentionReason === "permission"
    ) {
      continue;
    }
    const ids = byWorkspace.get(workspaceId);
    if (ids) ids.push(agent.id);
    else byWorkspace.set(workspaceId, [agent.id]);
  }
  return byWorkspace;
}

export const PRESENCE_THRESHOLD_MS = 180_000;

export interface ClientPresenceState {
  appVisible: boolean;
  lastActivityAtMs: number | null;
  focusedAgentId: string | null;
  focusedTerminalId: string | null;
}

export type AttentionFocusTarget = { kind: "agent"; id: string } | { kind: "terminal"; id: string };

export interface NotificationPlan {
  inAppRecipientIndex: number | null;
  shouldPush: boolean;
  // The user is looking at the target. Having nobody to notify is not suppression.
  suppressedByFocus: boolean;
}

interface ComputeNotificationPlanInput {
  allStates: ClientPresenceState[];
  // A present, app-visible client focused on the attention target suppresses the
  // notification entirely. Pass null when the target should not suppress notifications.
  focusTarget: AttentionFocusTarget | null;
  // Whether a push notification is allowed when no client is present.
  pushEligible: boolean;
  nowMs: number;
}

function isFocusedOnTarget(
  state: ClientPresenceState,
  target: AttentionFocusTarget | null,
): boolean {
  if (target === null) {
    return false;
  }
  if (target.kind === "agent") {
    return state.focusedAgentId === target.id;
  }
  return state.focusedTerminalId === target.id;
}

export function computeNotificationPlan({
  allStates,
  focusTarget,
  pushEligible,
  nowMs,
}: ComputeNotificationPlanInput): NotificationPlan {
  let mostRecentPresentIndex: number | null = null;
  let mostRecentPresentAtMs = Number.NEGATIVE_INFINITY;

  for (const [clientIndex, state] of allStates.entries()) {
    const clampedActivityAtMs =
      state.lastActivityAtMs === null ? null : Math.min(state.lastActivityAtMs, nowMs);
    const isPresent =
      clampedActivityAtMs !== null && nowMs - clampedActivityAtMs <= PRESENCE_THRESHOLD_MS;

    if (!isPresent) {
      continue;
    }

    if (state.appVisible && isFocusedOnTarget(state, focusTarget)) {
      return { inAppRecipientIndex: null, shouldPush: false, suppressedByFocus: true };
    }

    if (clampedActivityAtMs > mostRecentPresentAtMs) {
      mostRecentPresentIndex = clientIndex;
      mostRecentPresentAtMs = clampedActivityAtMs;
    }
  }

  if (mostRecentPresentIndex !== null) {
    return {
      inAppRecipientIndex: mostRecentPresentIndex,
      shouldPush: false,
      suppressedByFocus: false,
    };
  }

  return { inAppRecipientIndex: null, shouldPush: pushEligible, suppressedByFocus: false };
}

export function isPushEligibleAttentionReason(_reason: AgentAttentionReason): boolean {
  return true;
}
