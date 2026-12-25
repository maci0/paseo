import { BrowserAutomationHostCapabilitySchema } from "@getpaseo/protocol/browser-automation/capabilities";
import {
  AgentCreateFailedStatusPayloadSchema,
  AgentCreatedStatusPayloadSchema,
  AgentRefreshedStatusPayloadSchema,
  AgentResumedStatusPayloadSchema,
  AgentSnapshotPayloadSchema,
  DaemonUpdateResponseSchema,
  RestartRequestedStatusPayloadSchema,
  SessionInboundMessageSchema,
  ShutdownRequestedStatusPayloadSchema,
  parseServerInfoStatusPayload,
  type AgentSnapshotPayload,
  type DaemonUpdateResponse,
} from "@getpaseo/protocol/messages";
import {
  prepareOutboundValidator,
  validateWSOutboundMessage,
} from "./daemon-outbound-validator.js";
import type { DaemonProtocolCodec } from "./daemon-protocol-codec.js";

const AGENT_LIFECYCLE_STATUS_SET = new Set(["initializing", "idle", "running", "error", "closed"]);

const ATTENTION_REASON_SET = new Set(["finished", "error", "permission"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainRecord(value)) return false;
  for (const key in value) {
    if (Object.hasOwn(value, key) && typeof value[key] !== "string") return false;
  }
  return true;
}

function tryParseAgentModes(value: unknown): AgentSnapshotPayload["availableModes"] | null {
  if (!Array.isArray(value)) return null;
  for (let i = 0; i < value.length; i += 1) {
    const mode = value[i];
    if (!isPlainRecord(mode)) return null;
    if (typeof mode.id !== "string" || typeof mode.label !== "string") return null;
    let expected = 2;
    if ("description" in mode) {
      if (mode.description !== undefined && typeof mode.description !== "string") return null;
      expected += 1;
    }
    if ("icon" in mode) {
      if (mode.icon !== undefined && typeof mode.icon !== "string") return null;
      expected += 1;
    }
    if ("colorTier" in mode) {
      if (mode.colorTier !== undefined && typeof mode.colorTier !== "string") return null;
      expected += 1;
    }
    if ("isUnattended" in mode) {
      if (mode.isUnattended !== undefined && typeof mode.isUnattended !== "boolean") return null;
      expected += 1;
    }
    if (Object.keys(mode).length !== expected) return null;
  }
  return value as AgentSnapshotPayload["availableModes"];
}

function tryParseCapabilities(value: unknown): AgentSnapshotPayload["capabilities"] | null {
  if (!isPlainRecord(value)) return null;
  if (
    typeof value.supportsStreaming !== "boolean" ||
    typeof value.supportsSessionPersistence !== "boolean" ||
    typeof value.supportsDynamicModes !== "boolean" ||
    typeof value.supportsMcpServers !== "boolean" ||
    typeof value.supportsReasoningStream !== "boolean" ||
    typeof value.supportsToolInvocations !== "boolean"
  ) {
    return null;
  }
  if (
    value.supportsSessionListing !== undefined &&
    typeof value.supportsSessionListing !== "boolean"
  ) {
    return null;
  }
  if (
    typeof value.supportsRewindConversation !== "boolean" ||
    typeof value.supportsRewindFiles !== "boolean" ||
    typeof value.supportsRewindBoth !== "boolean"
  ) {
    return null;
  }
  for (const key in value) {
    if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") return null;
  }
  return value as AgentSnapshotPayload["capabilities"];
}

const isString = (value: unknown): boolean => typeof value === "string";
const isNonEmptyString = (value: unknown): boolean => typeof value === "string" && value.length > 0;
const isNullableString = (value: unknown): boolean => value === null || typeof value === "string";
const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";
const isOptionalNullableString = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === "string";
const isOptionalBoolean = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean";
const isOptionalNonNegInt = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isInteger(value) && value >= 0);

const SNAPSHOT_KEY_VALIDATORS: Record<string, (value: unknown) => boolean> = {
  id: isString,
  cwd: isString,
  createdAt: isString,
  updatedAt: isString,
  provider: isNonEmptyString,
  model: isNullableString,
  lastUserMessageAt: isNullableString,
  currentModeId: isNullableString,
  title: isNullableString,
  status: (value) => typeof value === "string" && AGENT_LIFECYCLE_STATUS_SET.has(value),
  persistence: (value) => value === null,
  pendingPermissions: (value) => Array.isArray(value) && value.length === 0,
  capabilities: (value) => tryParseCapabilities(value) !== null,
  availableModes: (value) => tryParseAgentModes(value) !== null,
  labels: isStringRecord,
  workspaceId: isOptionalString,
  usageScopeKey: isOptionalString,
  lastError: isOptionalString,
  thinkingOptionId: isOptionalNullableString,
  effectiveThinkingOptionId: isOptionalNullableString,
  attentionTimestamp: isOptionalNullableString,
  archivedAt: isOptionalNullableString,
  waitingOn: isOptionalNonNegInt,
  localWaitingOn: isOptionalNonNegInt,
  nextTurnPending: isOptionalBoolean,
  requiresAttention: isOptionalBoolean,
  providerUnavailable: isOptionalBoolean,
  internal: isOptionalBoolean,
  background: isOptionalBoolean,
  activeTurn: (value) => value === undefined || value === null,
  attentionReason: (value) =>
    value === undefined ||
    value === null ||
    (typeof value === "string" && ATTENTION_REASON_SET.has(value)),
};

function isValidSnapshotKey(key: string, value: unknown): boolean {
  const validator = SNAPSHOT_KEY_VALIDATORS[key];
  return validator !== undefined && validator(value);
}

const REQUIRED_SNAPSHOT_KEYS = [
  "id",
  "provider",
  "cwd",
  "model",
  "createdAt",
  "updatedAt",
  "lastUserMessageAt",
  "status",
  "capabilities",
  "currentModeId",
  "availableModes",
  "pendingPermissions",
  "persistence",
  "title",
  "labels",
] as const;

function tryParseAgentSnapshot(value: unknown): AgentSnapshotPayload | null {
  if (!isPlainRecord(value)) return null;
  for (let i = 0; i < REQUIRED_SNAPSHOT_KEYS.length; i += 1) {
    if (!(REQUIRED_SNAPSHOT_KEYS[i]! in value)) return null;
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (!isValidSnapshotKey(key, value[key])) return null;
  }
  return value as AgentSnapshotPayload;
}

export const strictProtocolCodec: DaemonProtocolCodec = {
  ...(prepareOutboundValidator ? { prepare: prepareOutboundValidator } : {}),
  validateOutbound(input) {
    return validateWSOutboundMessage(input);
  },
  parseInbound(message) {
    return SessionInboundMessageSchema.parse(message);
  },
  parseServerInfo(payload) {
    return parseServerInfoStatusPayload(payload);
  },
  parseAgentCreatedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "agent_created" &&
      typeof payload.agentId === "string" &&
      typeof payload.requestId === "string" &&
      Object.keys(payload).length === 4
    ) {
      const agent = tryParseAgentSnapshot(payload.agent);
      if (agent) {
        return {
          status: "agent_created",
          agentId: payload.agentId,
          requestId: payload.requestId,
          agent,
        };
      }
    }
    const parsed = AgentCreatedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseAgentCreateFailedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "agent_create_failed" &&
      typeof payload.requestId === "string" &&
      typeof payload.error === "string"
    ) {
      const hasErrorCode = "errorCode" in payload;
      const errorCode = hasErrorCode ? payload.errorCode : undefined;
      if (
        (errorCode === undefined || typeof errorCode === "string") &&
        Object.keys(payload).length === (hasErrorCode ? 4 : 3)
      ) {
        return errorCode !== undefined
          ? {
              status: "agent_create_failed",
              requestId: payload.requestId,
              error: payload.error,
              errorCode,
            }
          : {
              status: "agent_create_failed",
              requestId: payload.requestId,
              error: payload.error,
            };
      }
    }
    const parsed = AgentCreateFailedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseAgentResumedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "agent_resumed" &&
      typeof payload.agentId === "string" &&
      typeof payload.requestId === "string"
    ) {
      const hasTimelineSize = "timelineSize" in payload;
      const timelineSize = hasTimelineSize ? payload.timelineSize : undefined;
      if (
        (timelineSize === undefined ||
          (typeof timelineSize === "number" && Number.isFinite(timelineSize))) &&
        Object.keys(payload).length === (hasTimelineSize ? 5 : 4)
      ) {
        const agent = tryParseAgentSnapshot(payload.agent);
        if (agent) {
          return timelineSize !== undefined
            ? {
                status: "agent_resumed",
                agentId: payload.agentId,
                requestId: payload.requestId,
                timelineSize,
                agent,
              }
            : {
                status: "agent_resumed",
                agentId: payload.agentId,
                requestId: payload.requestId,
                agent,
              };
        }
      }
    }
    const parsed = AgentResumedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseAgentRefreshedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "agent_refreshed" &&
      typeof payload.agentId === "string" &&
      typeof payload.requestId === "string"
    ) {
      const hasTimelineSize = "timelineSize" in payload;
      const hasHistoryDiverged = "historyDiverged" in payload;
      const timelineSize = hasTimelineSize ? payload.timelineSize : undefined;
      const historyDiverged = hasHistoryDiverged ? payload.historyDiverged : undefined;
      const expected = 3 + Number(hasTimelineSize) + Number(hasHistoryDiverged);
      if (
        (timelineSize === undefined ||
          (typeof timelineSize === "number" && Number.isFinite(timelineSize))) &&
        (historyDiverged === undefined || typeof historyDiverged === "boolean") &&
        Object.keys(payload).length === expected
      ) {
        return {
          status: "agent_refreshed",
          agentId: payload.agentId,
          requestId: payload.requestId,
          ...(timelineSize !== undefined ? { timelineSize } : {}),
          ...(historyDiverged !== undefined ? { historyDiverged } : {}),
        };
      }
    }
    const parsed = AgentRefreshedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseRestartRequestedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "restart_requested" &&
      typeof payload.clientId === "string" &&
      typeof payload.requestId === "string"
    ) {
      const hasReason = "reason" in payload;
      const reason = hasReason ? payload.reason : undefined;
      if (
        (reason === undefined || typeof reason === "string") &&
        Object.keys(payload).length === (hasReason ? 4 : 3)
      ) {
        return reason !== undefined
          ? {
              status: "restart_requested",
              clientId: payload.clientId,
              requestId: payload.requestId,
              reason,
            }
          : {
              status: "restart_requested",
              clientId: payload.clientId,
              requestId: payload.requestId,
            };
      }
    }
    const parsed = RestartRequestedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseShutdownRequestedStatus(payload) {
    if (
      isPlainRecord(payload) &&
      payload.status === "shutdown_requested" &&
      typeof payload.clientId === "string" &&
      typeof payload.requestId === "string" &&
      Object.keys(payload).length === 3
    ) {
      return {
        status: "shutdown_requested",
        clientId: payload.clientId,
        requestId: payload.requestId,
      };
    }
    const parsed = ShutdownRequestedStatusPayloadSchema.safeParse(payload);
    return parsed.success ? parsed.data : null;
  },
  parseDaemonUpdateResponse(message) {
    if (
      isPlainRecord(message) &&
      message.type === "daemon.update.response" &&
      Object.keys(message).length === 2
    ) {
      const p = message.payload;
      if (
        isPlainRecord(p) &&
        typeof p.requestId === "string" &&
        typeof p.success === "boolean" &&
        (p.error === null || typeof p.error === "string") &&
        (p.previousVersion === null || typeof p.previousVersion === "string") &&
        (p.newVersion === null || typeof p.newVersion === "string") &&
        Object.keys(p).length === 5
      ) {
        return message as DaemonUpdateResponse;
      }
    }
    const parsed = DaemonUpdateResponseSchema.safeParse(message);
    return parsed.success ? parsed.data : null;
  },
  parseAgentSnapshot(value) {
    const fast = tryParseAgentSnapshot(value);
    if (fast) return fast;
    return AgentSnapshotPayloadSchema.parse(value);
  },
  matchesBrowserRegistration(advertised, request) {
    const host = BrowserAutomationHostCapabilitySchema.safeParse(advertised);
    if (!host.success) return false;
    if (host.data.hostKind !== request.hostKind) return false;
    for (const command of (request.supportedCommands as string[]) ?? []) {
      if (!host.data.supportedCommands.some((supported) => supported === command)) return false;
    }
    return true;
  },
};
