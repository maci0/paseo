import { extractTextFromToolResult } from "../../tool-call-mapper.js";
import { outputFileFromToolResult } from "../child-session.js";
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

function parseDetails(
  value: unknown,
): { agentId: string; status: string; displayName?: string; description?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const agentId = readTrimmedNonEmpty(value.agentId);
  if (agentId === undefined) return undefined;
  const statusValue = value.status;
  if (typeof statusValue !== "string") return undefined;
  const displayName = value.displayName;
  if (displayName !== undefined && typeof displayName !== "string") return undefined;
  const description = value.description;
  if (description !== undefined && typeof description !== "string") return undefined;
  return { agentId, status: statusValue, displayName, description };
}

interface ParsedNotificationEntry {
  id: string;
  status: string;
  description?: string;
  outputFile?: string;
}

function parseNotificationEntry(value: unknown): ParsedNotificationEntry | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = readTrimmedNonEmpty(value.id);
  if (id === undefined) return undefined;
  const statusValue = value.status;
  if (typeof statusValue !== "string") return undefined;
  const description = value.description;
  if (description !== undefined && typeof description !== "string") return undefined;
  const outputFile = readOptionalTrimmedNonEmpty(value, "outputFile");
  if (outputFile === null) return undefined;
  return { id, status: statusValue, description, outputFile };
}

// Completions that land close together arrive as one notification: the first
// agent at the top level and the rest in `others`.
function parseNotification(
  value: unknown,
): (ParsedNotificationEntry & { others?: ParsedNotificationEntry[] }) | undefined {
  const head = parseNotificationEntry(value);
  if (!head) return undefined;
  const rawOthers = (value as Record<string, unknown>).others;
  if (rawOthers === undefined) return head;
  if (!Array.isArray(rawOthers)) return undefined;
  const others: ParsedNotificationEntry[] = [];
  for (let i = 0; i < rawOthers.length; i++) {
    const entry = parseNotificationEntry(rawOthers[i]);
    if (!entry) return undefined;
    others.push(entry);
  }
  return { ...head, others };
}

// get_subagent_result returns only text, opening with this header, and cancels the completion
// notification. For a collected child it is the only record of the outcome.
const RESULT_HEADER = /^Agent: (\S+)\nType: .*?\| Status: (\w+)/;
// The `<status>` label of a `<task-notification>`, mapped back to the record status it reports.
const statusFromLabel = (label: string): string => {
  if (label === "Wrapped up (turn limit)") return "steered";
  if (label.startsWith("Error:")) return "error";
  if (label.startsWith("Aborted")) return "aborted";
  if (label === "Stopped") return "stopped";
  return "completed";
};
const unescapeXml = (value: string) =>
  value.includes("&")
    ? value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    : value;
const tag = (block: string, name: string) => {
  const openTag = `<${name}>`;
  const closeTag = `</${name}>`;
  const minLineLen = openTag.length + closeTag.length;
  const len = block.length;
  let lineStart = 0;
  while (lineStart <= len) {
    let lineEnd = len;
    for (let i = lineStart; i < len; i++) {
      const code = block.charCodeAt(i);
      if (code === 10 || code === 13 || code === 8232 || code === 8233) {
        lineEnd = i;
        break;
      }
    }
    if (
      lineEnd - lineStart >= minLineLen &&
      block.startsWith(openTag, lineStart) &&
      block.startsWith(closeTag, lineEnd - closeTag.length)
    ) {
      return unescapeXml(block.slice(lineStart + openTag.length, lineEnd - closeTag.length));
    }
    if (lineEnd === len) break;
    lineStart = lineEnd + 1;
  }
  return undefined;
};
interface TaskNotification {
  id: string;
  status: string;
  description?: string;
  toolUseId?: string;
  outputFile?: string;
}
// Each finished agent is one `<task-notification>` block in the message content; a grouped
// notification holds several. The block's `<tool-use-id>` names the spawn or resume call
// whose run finished. `details` never carries that id, and some messages have no `details`.
const parseTaskNotifications = (content: string): TaskNotification[] => {
  const startMarker = "<task-notification>\n";
  const endMarker = "\n</task-notification>";
  const notifications: TaskNotification[] = [];
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf(startMarker, cursor);
    if (start === -1) break;
    const blockStart = start + startMarker.length;
    const end = content.indexOf(endMarker, blockStart);
    if (end === -1) break;
    const block = content.slice(blockStart, end);
    const id = tag(block, "task-id");
    const label = tag(block, "status");
    if (id && label !== undefined) {
      notifications.push({
        id,
        status: statusFromLabel(label),
        toolUseId: tag(block, "tool-use-id"),
        outputFile: tag(block, "output-file"),
      });
    }
    cursor = end + endMarker.length;
  }
  return notifications;
};
const status = (value: string): "running" | "completed" | "failed" | "canceled" => {
  // A soft turn-limit wrap-up has finished; it is not an in-flight steering request.
  if (value === "completed" || value === "steered") return "completed";
  if (value === "error") return "failed";
  if (value === "aborted" || value === "stopped") return "canceled";
  return "running";
};

export const tintinwebPiSubagents: PiExtension = {
  id: "@tintinweb/pi-subagents",
  createSession: () => {
    // Map insertion order follows tool-call starts, including during history replay.
    const attempts = new Map<string, string | undefined>();
    // Per-agent index over `attempts` insertion positions, so `attempt` is a
    // binary search instead of a scan of every spawn in the session. A call
    // keeps its first-insertion position when its agent id lands later, so
    // updates insert into the per-agent list at that position, not at the end.
    const attemptPositionByCallId = new Map<string, number>();
    const attemptsByAgentId = new Map<string, { positions: number[]; callIds: string[] }>();
    const insertAttemptForAgent = (agentId: string, callId: string, position: number) => {
      let entry = attemptsByAgentId.get(agentId);
      if (!entry) {
        entry = { positions: [], callIds: [] };
        attemptsByAgentId.set(agentId, entry);
      }
      let low = 0;
      let high = entry.positions.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (entry.positions[middle]! < position) low = middle + 1;
        else high = middle;
      }
      entry.positions.splice(low, 0, position);
      entry.callIds.splice(low, 0, callId);
    };
    const removeAttemptForAgent = (agentId: string, position: number) => {
      const entry = attemptsByAgentId.get(agentId);
      if (!entry) return;
      const index = entry.positions.indexOf(position);
      if (index >= 0) {
        entry.positions.splice(index, 1);
        entry.callIds.splice(index, 1);
      }
      if (entry.positions.length === 0) attemptsByAgentId.delete(agentId);
    };
    const setAttempt = (callId: string, agentId: string | undefined) => {
      if (!attempts.has(callId)) {
        const position = attempts.size;
        attempts.set(callId, agentId);
        attemptPositionByCallId.set(callId, position);
        if (agentId !== undefined) insertAttemptForAgent(agentId, callId, position);
        return;
      }
      const previous = attempts.get(callId);
      if (previous === agentId) return;
      attempts.set(callId, agentId);
      const position = attemptPositionByCallId.get(callId)!;
      if (previous !== undefined) removeAttemptForAgent(previous, position);
      if (agentId !== undefined) insertAttemptForAgent(agentId, callId, position);
    };
    const followupStarts = new Map<string, number>();
    const attempt = (agentId: string, cutoff = Infinity) => {
      const entry = attemptsByAgentId.get(agentId);
      if (!entry) return undefined;
      let low = 0;
      let high = entry.positions.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (entry.positions[middle]! < cutoff) low = middle + 1;
        else high = middle;
      }
      return low === 0 ? undefined : entry.callIds[low - 1];
    };
    const readSessions = new Set<string>();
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
      if (call.status === "running") {
        if (!attempts.has(call.callId)) setAttempt(call.callId, undefined);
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
      }
      if (!details)
        return call.status === "failed"
          ? {
              detail,
              subagents: [{ type: "upsert" as const, id: call.callId, status: "failed" as const }],
            }
          : { detail };
      setAttempt(call.callId, details.agentId);
      const file = outputFileFromToolResult(call.result);
      const childSessions = file && !readSessions.has(file) ? [{ id: call.callId, file }] : [];
      if (file) readSessions.add(file);
      const childStatus = status(details.status);
      // A foreground child has no session file; its answer is the tool result.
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
      const details = parseDetails(typeof call.result === "object" ? call.result?.details : null);
      const text = extractTextFromToolResult(call.result)?.trim() ?? "";
      const header = call.toolName === "get_subagent_result" ? RESULT_HEADER.exec(text) : null;
      if (call.status === "running" && !followupStarts.has(call.callId))
        followupStarts.set(call.callId, attempts.size);
      // `agent_id` may be a handle such as the agent's name; the header names the real id.
      const id = attempt(header?.[1] ?? args.agent_id, followupStarts.get(call.callId));
      if (call.status !== "running") followupStarts.delete(call.callId);
      if (!id) return undefined;
      const detail = {
        type: "sub_agent" as const,
        description: details ? details.description : undefined,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      const reported = details ? details.status : header?.[2];
      if (call.status === "running" || !reported) return { detail };
      return {
        detail,
        subagents: [{ type: "upsert" as const, id, status: status(reported) }],
      };
    };
    return {
      mapToolCall(call) {
        if (call.toolName === "Agent") return mapSpawn(call);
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
        const content =
          typeof message.content === "string"
            ? message.content
            : (extractTextFromToolResult({ content: message.content }) ?? "");
        const blocks = parseTaskNotifications(content);
        const details = parseNotification(message.details);
        const entries = details ? [details, ...(details.others ?? [])] : blocks;
        const subagents = [];
        const childSessions = [];
        for (const entry of entries) {
          // A result built before a resume must not finish the resumed run.
          const toolUseId = blocks.find((block) => block.id === entry.id)?.toolUseId;
          const id =
            toolUseId && attempts.get(toolUseId) === entry.id ? toolUseId : attempt(entry.id);
          if (!id) continue;
          const file = entry.outputFile;
          if (file && !readSessions.has(file)) {
            readSessions.add(file);
            childSessions.push({ id, file });
          }
          subagents.push({
            type: "upsert" as const,
            id,
            description: entry.description,
            status: status(entry.status),
          });
        }
        if (subagents.length === 0) return undefined;
        return { subagents, childSessions };
      },
    };
  },
};
