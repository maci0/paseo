import { extractTextFromToolResult } from "../../tool-call-mapper.js";
import { outputFileFromToolResult } from "../child-session.js";
import { GOTGENES_CHILD_SESSION_MARKER, gotgenesRuntimeBridge } from "./runtime-bridge.js";
import type { PiExtension, PiExtensionToolCall } from "../contract.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalTrimmedNonEmpty(
  record: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  return readTrimmedNonEmpty(value) ?? null;
}

function parseSpawnArgs(
  value: unknown,
): { subagent_type: string; prompt: string; description?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const subagent_type = readTrimmedNonEmpty(value.subagent_type);
  if (subagent_type === undefined) return undefined;
  const prompt = readTrimmedNonEmpty(value.prompt);
  if (prompt === undefined) return undefined;
  const description = value.description;
  if (description !== undefined && typeof description !== "string") return undefined;
  return { subagent_type, prompt, description };
}

function parseFollowupArgs(value: unknown): { agent_id: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const agent_id = readTrimmedNonEmpty(value.agent_id);
  if (agent_id === undefined) return undefined;
  return { agent_id };
}

function parseDetails(value: unknown):
  | {
      agentId: string;
      status: string;
      displayName?: string;
      description?: string;
      transcriptPath?: string;
    }
  | undefined {
  if (!isPlainRecord(value)) return undefined;
  const agentId = readTrimmedNonEmpty(value.agentId);
  if (agentId === undefined) return undefined;
  const statusValue = value.status;
  if (typeof statusValue !== "string") return undefined;
  const displayName = value.displayName;
  if (displayName !== undefined && typeof displayName !== "string") return undefined;
  const description = value.description;
  if (description !== undefined && typeof description !== "string") return undefined;
  const transcriptPath = readOptionalTrimmedNonEmpty(value, "transcriptPath");
  if (transcriptPath === null) return undefined;
  return { agentId, status: statusValue, displayName, description, transcriptPath };
}

function parseNotification(
  value: unknown,
): { id: string; status?: string; description?: string; outputFile?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = readTrimmedNonEmpty(value.id);
  if (id === undefined) return undefined;
  const statusValue = value.status;
  if (statusValue !== undefined && typeof statusValue !== "string") return undefined;
  const description = value.description;
  if (description !== undefined && typeof description !== "string") return undefined;
  const outputFile = readOptionalTrimmedNonEmpty(value, "outputFile");
  if (outputFile === null) return undefined;
  return { id, status: statusValue, description, outputFile };
}

function parseLiveSession(value: unknown): { agentId: string; file: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const agentId = readTrimmedNonEmpty(value.agentId);
  if (agentId === undefined) return undefined;
  const file = readTrimmedNonEmpty(value.file);
  if (file === undefined) return undefined;
  return { agentId, file };
}

const status = (value: string): "running" | "completed" | "failed" | "canceled" => {
  if (value === "completed" || value === "steered") return "completed";
  if (value === "error") return "failed";
  if (value === "aborted" || value === "stopped") return "canceled";
  return "running";
};

export const gotgenesPiSubagents: PiExtension = {
  id: "@gotgenes/pi-subagents",
  runtimeBridge: gotgenesRuntimeBridge,
  createSession: () => {
    const callsByAgent = new Map<string, string>();
    const readSessions = new Set<string>();
    const pendingFilesByAgent = new Map<string, string>();
    const childSession = (id: string, file: string | undefined) => {
      if (!file || readSessions.has(file)) return [];
      readSessions.add(file);
      return [{ id, file }];
    };
    const mapSpawn = (call: PiExtensionToolCall) => {
      const args = parseSpawnArgs(call.args);
      if (!args) return undefined;
      const details = parseDetails(typeof call.result === "object" ? call.result?.details : null);
      const title = args.subagent_type;
      const description = args.description ?? args.prompt;
      const detail = {
        type: "sub_agent" as const,
        subAgentType: title,
        description,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      if (call.status === "running")
        return {
          detail,
          subagents: [
            {
              type: "upsert" as const,
              id: call.callId,
              title,
              description,
              toolCallId: call.callId,
              status: "running" as const,
            },
          ],
        };
      if (!details)
        return call.status === "failed"
          ? {
              detail,
              subagents: [{ type: "upsert" as const, id: call.callId, status: "failed" as const }],
            }
          : { detail, subagents: [{ type: "remove" as const, id: call.callId }] };
      callsByAgent.set(details.agentId, call.callId);
      const file =
        outputFileFromToolResult(call.result) ?? pendingFilesByAgent.get(details.agentId);
      pendingFilesByAgent.delete(details.agentId);
      const childSessions = childSession(call.callId, file);
      const childStatus = status(details.status);
      // Without a session file, as on replay, the child's answer is the tool result.
      const answer =
        !file && childStatus !== "running" ? extractTextFromToolResult(call.result)?.trim() : "";
      return {
        detail,
        subagents: [
          {
            type: "upsert" as const,
            id: call.callId,
            title,
            description,
            toolCallId: call.callId,
            status: childStatus,
          },
          ...(answer
            ? [
                {
                  type: "timeline" as const,
                  id: call.callId,
                  item: { type: "assistant_message" as const, text: answer },
                },
              ]
            : []),
        ],
        childSessions,
      };
    };
    const mapFollowup = (call: PiExtensionToolCall) => {
      const args = parseFollowupArgs(call.args);
      if (!args) return undefined;
      const id = callsByAgent.get(args.agent_id);
      if (!id) return undefined;
      const details = parseDetails(typeof call.result === "object" ? call.result?.details : null);
      const detail = {
        type: "sub_agent" as const,
        description: details ? details.description : undefined,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      if (call.status === "running" || !details) return { detail };
      const file = details.transcriptPath;
      const childSessions = childSession(id, file);
      return {
        detail,
        subagents: [{ type: "upsert" as const, id, status: status(details.status) }],
        childSessions,
      };
    };
    return {
      mapToolCall(call) {
        // This fork's result details resemble tintinweb's, but its spawn tool is `subagent` and its
        // follow-up result shape differs. Keep each parser at its own package boundary.
        if (call.toolName === "subagent") return mapSpawn(call);
        if (call.toolName === "get_subagent_result" || call.toolName === "steer_subagent")
          return mapFollowup(call);
        return undefined;
      },
      mapCustomMessage(message) {
        if (
          message.customType !== "subagent-notification" &&
          message.customType !== "subagent-update"
        )
          return undefined;
        const details = parseNotification(message.details);
        if (!details) return undefined;
        const id = callsByAgent.get(details.id);
        if (!id) return undefined;
        const file = details.outputFile;
        const childSessions = childSession(id, file);
        return {
          subagents: [
            {
              type: "upsert",
              id,
              description: details.description,
              status: details.status ? status(details.status) : "running",
            },
          ],
          childSessions,
        };
      },
      mapRuntimeNotification(message) {
        const prefix = `${GOTGENES_CHILD_SESSION_MARKER} `;
        if (!message.startsWith(prefix)) return undefined;
        let raw: unknown;
        try {
          raw = JSON.parse(message.slice(prefix.length));
        } catch {
          return { subagents: [] };
        }
        const parsed = parseLiveSession(raw);
        if (!parsed) return { subagents: [] };
        const { agentId, file } = parsed;
        const id = callsByAgent.get(agentId);
        if (!id) {
          pendingFilesByAgent.set(agentId, file);
          return { subagents: [] };
        }
        return {
          subagents: [{ type: "upsert", id, status: "running" }],
          childSessions: childSession(id, file),
        };
      },
    };
  },
};
