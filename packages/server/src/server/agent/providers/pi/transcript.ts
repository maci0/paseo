import { open } from "node:fs/promises";
import { getUserMessageText, type PiCapturedUserMessageEntry } from "./history-mapper.js";
import type { PiAgentMessage } from "./rpc-types.js";

const READ_CHUNK_BYTES = 256 * 1024;

export interface PiTranscript {
  messages: PiAgentMessage[];
  userEntries: PiCapturedUserMessageEntry[];
}

interface PiRecord {
  type: string;
  id?: string;
  parentId?: string | null;
  message?: unknown;
  [key: string]: unknown;
}

interface PiTreeNode {
  id: string;
  parentId: string | null;
  type: string;
}

interface PiMessageTreeNode extends PiTreeNode {
  entry: PiRecord;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRecord(raw: unknown): PiRecord {
  if (!isPlainObject(raw)) throw new Error("Invalid Pi transcript record");
  if (typeof raw.type !== "string") throw new Error("Invalid Pi transcript record");
  if (raw.id !== undefined && typeof raw.id !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  if (raw.parentId !== undefined && raw.parentId !== null && typeof raw.parentId !== "string") {
    throw new Error("Invalid Pi transcript record");
  }
  return raw as PiRecord;
}

function isTextBlock(value: unknown): boolean {
  return isPlainObject(value) && value.type === "text" && typeof value.text === "string";
}

function isUserContent(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isPlainObject(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "image") {
      if (typeof block.data !== "string" || typeof block.mimeType !== "string") return false;
    } else {
      return false;
    }
  }
  return true;
}

function isAssistantContent(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const block = value[i];
    if (!isPlainObject(block)) return false;
    const type = block.type;
    if (type === "text") {
      if (typeof block.text !== "string") return false;
    } else if (type === "thinking") {
      if (typeof block.thinking !== "string") return false;
    } else if (type === "toolCall") {
      if (
        typeof block.id !== "string" ||
        typeof block.name !== "string" ||
        block.arguments === undefined
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isToolResultMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.toolCallId === "string" &&
    typeof raw.toolName === "string" &&
    raw.content !== undefined &&
    (raw.isError === undefined || typeof raw.isError === "boolean")
  );
}

function isCustomMessage(raw: Record<string, unknown>): boolean {
  return (
    isUserContent(raw.content) &&
    (raw.customType === undefined || typeof raw.customType === "string") &&
    (raw.display === undefined || typeof raw.display === "boolean")
  );
}

function isBashExecutionMessage(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.command === "string" &&
    (raw.output === undefined || typeof raw.output === "string") &&
    (raw.exitCode === undefined || raw.exitCode === null || typeof raw.exitCode === "number") &&
    (raw.cancelled === undefined || typeof raw.cancelled === "boolean") &&
    typeof raw.timestamp === "number"
  );
}

function isSystemContent(content: unknown): boolean {
  if (content === undefined || content === null || typeof content === "string") return true;
  if (!Array.isArray(content)) return false;
  for (let i = 0; i < content.length; i++) {
    if (!isTextBlock(content[i])) return false;
  }
  return true;
}

function parseMessage(raw: unknown): PiAgentMessage | null {
  if (!isPlainObject(raw)) throw new Error("Invalid Pi transcript message");
  switch (raw.role) {
    case "user":
      if (!isUserContent(raw.content)) throw new Error("Invalid Pi transcript user message");
      return raw as PiAgentMessage;
    case "assistant":
      if (!isAssistantContent(raw.content)) {
        throw new Error("Invalid Pi transcript assistant message");
      }
      return raw as PiAgentMessage;
    case "toolResult":
      if (!isToolResultMessage(raw)) throw new Error("Invalid Pi transcript toolResult message");
      return raw as PiAgentMessage;
    case "custom":
      if (!isCustomMessage(raw)) throw new Error("Invalid Pi transcript custom message");
      return raw as PiAgentMessage;
    case "bashExecution":
      if (!isBashExecutionMessage(raw)) {
        throw new Error("Invalid Pi transcript bashExecution message");
      }
      return raw as PiAgentMessage;
    case "system":
      if (!isSystemContent(raw.content)) throw new Error("Invalid Pi transcript system message");
      // Native context messages have no display mapping in get_messages replay.
      return null;
    case "branchSummary":
    case "compactionSummary":
      if (typeof raw.summary !== "string") {
        throw new Error("Invalid Pi transcript summary message");
      }
      // Native context messages have no display mapping in get_messages replay.
      return null;
    default:
      throw new Error("Invalid Pi transcript message role");
  }
}

function appendMessageEntry(entry: PiRecord, result: PiTranscript): void {
  let candidate: unknown;
  if (entry.type === "custom_message") {
    entry.role = "custom";
    candidate = entry;
  } else {
    candidate = entry.message;
  }
  const parsed = parseMessage(candidate);
  if (parsed === null) return;
  result.messages.push(parsed);
  if (parsed.role === "user" && entry.id) {
    result.userEntries.push({
      id: entry.id,
      text: getUserMessageText(parsed.content),
    });
  }
}

function collectActiveBranch(
  byId: Map<string, PiTreeNode | null>,
  tip: PiTreeNode | undefined,
): PiMessageTreeNode[] {
  const branch: PiMessageTreeNode[] = [];
  let entry: PiTreeNode | undefined = tip;
  while (entry) {
    byId.set(entry.id, null);
    if (entry.type === "message" || entry.type === "custom_message") {
      branch.push(entry as PiMessageTreeNode);
    }
    if (entry.parentId === null) break;
    const parent = byId.get(entry.parentId);
    if (parent === null) throw new Error("Cycle in Pi transcript ancestry");
    if (parent === undefined) throw new Error("Missing Pi transcript ancestor");
    entry = parent;
  }
  return branch;
}

class PiTranscriptAccumulator {
  private header: PiRecord | undefined;
  private isLegacy = false;
  private readonly legacyResult: PiTranscript = { messages: [], userEntries: [] };
  private readonly byId = new Map<string, PiTreeNode | null>();
  private tip: PiTreeNode | undefined;
  private prevWasIdlessTitle = false;

  pushLine(line: string): void {
    if (line.length === 0) return;
    if (line.charCodeAt(0) !== 123 && line.trim().length === 0) return;
    const row = parseRecord(JSON.parse(line));
    if (!this.header) {
      this.header = row;
      if (row.type !== "session") {
        throw new Error("Pi transcript is missing its session header");
      }
      this.isLegacy = row.version === 1;
      return;
    }
    if (this.isLegacy) {
      if (row.type === "message" || row.type === "custom_message") {
        appendMessageEntry(row, this.legacyResult);
      }
      return;
    }
    const id = row.id;
    // An automatic title without an ID has no position in the message tree.
    if (!id && row.type === "session_info") {
      this.prevWasIdlessTitle = true;
      return;
    }
    const parentId = row.parentId;
    if (
      !id ||
      this.byId.has(id) ||
      (parentId === undefined && row.type !== "model_change" && !this.prevWasIdlessTitle)
    ) {
      throw new Error("Invalid Pi transcript tree entry");
    }
    this.prevWasIdlessTitle = false;
    // After an ID-less title, Pi can append the next entry as a new root.
    const resolvedParentId = parentId === undefined ? null : parentId;
    let node: PiTreeNode;
    if (row.type === "message" || row.type === "custom_message") {
      row.parentId = resolvedParentId;
      node = { id, parentId: resolvedParentId, type: row.type, entry: row } as PiMessageTreeNode;
    } else {
      // Retain only lightweight structural fields for non-message tree nodes.
      node = { id, parentId: resolvedParentId, type: row.type };
    }
    this.tip = node;
    this.byId.set(id, node);
  }

  finish(): PiTranscript {
    if (!this.header || this.header.type !== "session") {
      throw new Error("Pi transcript is missing its session header");
    }
    if (this.isLegacy) {
      return this.legacyResult;
    }
    const branch = collectActiveBranch(this.byId, this.tip);
    const result: PiTranscript = { messages: [], userEntries: [] };
    for (let i = branch.length - 1; i >= 0; i--) {
      appendMessageEntry(branch[i]!.entry, result);
    }
    return result;
  }
}

/** Select the persisted active ancestry, retaining structural links across compaction. */
export function readPiTranscript(contents: string): PiTranscript {
  const accumulator = new PiTranscriptAccumulator();
  const len = contents.length;
  let pos = 0;
  while (pos < len) {
    let nl = contents.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const start = pos;
    pos = nl + 1;
    if (start === nl) continue;
    accumulator.pushLine(contents.slice(start, nl));
  }
  return accumulator.finish();
}

function joinPendingLine(pending: Buffer[], pendingLen: number): string {
  return pending.length === 1
    ? pending[0]!.toString("utf8")
    : Buffer.concat(pending, pendingLen).toString("utf8");
}

/** Stream a persisted Pi `.jsonl` transcript file in chunks without buffering the whole file. */
export async function readPiTranscriptFile(filePath: string): Promise<PiTranscript> {
  const accumulator = new PiTranscriptAccumulator();
  const handle = await open(filePath, "r");
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let pending: Buffer[] = [];
  let pendingLen = 0;
  const pushChunkLine = (start: number, nl: number): void => {
    if (pendingLen === 0) {
      if (nl > start) accumulator.pushLine(buffer.toString("utf8", start, nl));
      return;
    }
    if (nl > start) {
      pending.push(buffer.subarray(start, nl));
      pendingLen += nl - start;
    }
    const line = joinPendingLine(pending, pendingLen);
    pending = [];
    pendingLen = 0;
    accumulator.pushLine(line);
  };
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      let start = 0;
      let nl: number;
      while ((nl = buffer.indexOf(0x0a, start)) !== -1 && nl < bytesRead) {
        pushChunkLine(start, nl);
        start = nl + 1;
      }
      if (start < bytesRead) {
        const tailLen = bytesRead - start;
        const copy = Buffer.allocUnsafe(tailLen);
        buffer.copy(copy, 0, start, bytesRead);
        pending.push(copy);
        pendingLen += tailLen;
      }
    }
    if (pendingLen > 0) {
      accumulator.pushLine(joinPendingLine(pending, pendingLen));
    }
    return accumulator.finish();
  } finally {
    await handle.close();
  }
}
