import { constants as bufferConstants } from "node:buffer";
import { assignTaskNotificationReplayIds } from "./task-notification-tool-call.js";
import fs, { type FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import path from "node:path";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import {
  parseClaudeSubagentMeta,
  type ClaudeReplayEntry,
  type ClaudeSubagentMeta,
} from "./subagents/replay-source.js";
import {
  parseClaudeWorkflowRun,
  type ClaudeWorkflowRun,
} from "./subagents/workflow-replay-source.js";

const READ_CHUNK_BYTES = 1024 * 1024;
// Async iteration between reads uses microtasks, including work inside the consumer.
const REPLAY_SLICE_MS = 10;
const IS_SIDECHAIN_KEY = Buffer.from('"isSidechain"');

interface TranscriptEntry extends ClaudeReplayEntry {
  isSidechain?: unknown;
}

interface RecordLocation {
  file: string;
  offset: number;
  length: number;
}

interface WorkflowRecordLocation extends RecordLocation {
  timestampMs: number | null;
}

function isJsonWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function isSidechainTrueAt(buf: Buffer, keyIdx: number, limit: number): boolean {
  let pos = keyIdx + IS_SIDECHAIN_KEY.length;
  while (pos < limit && isJsonWhitespace(buf[pos]!)) pos++;
  if (pos >= limit || buf[pos] !== 0x3a /* ':' */) return false;
  pos++;
  while (pos < limit && isJsonWhitespace(buf[pos]!)) pos++;
  return (
    pos + 3 < limit &&
    buf[pos] === 0x74 /* 't' */ &&
    buf[pos + 1] === 0x72 /* 'r' */ &&
    buf[pos + 2] === 0x75 /* 'u' */ &&
    buf[pos + 3] === 0x65 /* 'e' */
  );
}

function pieceMayHaveSidechainTrue(piece: Buffer, keyLen: number): boolean {
  let idx = piece.indexOf(IS_SIDECHAIN_KEY);
  while (idx !== -1) {
    let pos = idx + keyLen;
    while (pos < piece.length && isJsonWhitespace(piece[pos]!)) pos++;
    if (pos >= piece.length) return true;
    if (piece[pos] === 0x3a /* ':' */) {
      pos++;
      while (pos < piece.length && isJsonWhitespace(piece[pos]!)) pos++;
      if (pos + 3 >= piece.length) return true;
      if (
        piece[pos] === 0x74 &&
        piece[pos + 1] === 0x72 &&
        piece[pos + 2] === 0x75 &&
        piece[pos + 3] === 0x65
      ) {
        return true;
      }
    }
    idx = piece.indexOf(IS_SIDECHAIN_KEY, idx + 1);
  }
  return false;
}

function seamHasSidechainKey(piece: Buffer, next: Buffer, keyLen: number): boolean {
  if (next.length < keyLen) return true;
  const seamLen = keyLen - 1;
  const seam = Buffer.allocUnsafe(seamLen * 2);
  piece.copy(seam, 0, piece.length - seamLen);
  next.copy(seam, seamLen, 0, seamLen);
  return seam.includes(IS_SIDECHAIN_KEY);
}

function piecesMayHaveSidechainTrue(pieces: readonly Buffer[]): boolean {
  const keyLen = IS_SIDECHAIN_KEY.length;
  if (pieces.length === 1) {
    const piece = pieces[0]!;
    let idx = piece.indexOf(IS_SIDECHAIN_KEY);
    while (idx !== -1) {
      if (isSidechainTrueAt(piece, idx, piece.length)) return true;
      idx = piece.indexOf(IS_SIDECHAIN_KEY, idx + 1);
    }
    return false;
  }
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (piece.length < keyLen) return true;
    if (pieceMayHaveSidechainTrue(piece, keyLen)) return true;
    if (i + 1 < pieces.length && seamHasSidechainKey(piece, pieces[i + 1]!, keyLen)) {
      return true;
    }
  }
  return false;
}

async function openAndStatFile(
  file: string,
  descriptors: Map<string, FileHandle>,
): Promise<{ fd: FileHandle; size: number }> {
  const fd = await fs.open(file, "r");
  descriptors.set(file, fd);
  const stat = await fd.stat();
  // Opening a directory succeeds on some platforms; it must never look like empty history.
  if (stat.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), {
      code: "EISDIR",
      syscall: "read",
      path: file,
    });
  }
  return { fd, size: stat.size };
}

function recordSidechainEntry(
  entry: TranscriptEntry | null,
  file: string,
  isHistoryPath: boolean,
  offset: number,
  length: number,
  parentLocations: RecordLocation[],
  locationsByAgentId: Map<string, RecordLocation[]>,
): void {
  if (!entry) return;
  if (isHistoryPath && entry.isSidechain !== true) {
    parentLocations.push({ file, offset, length });
  }
  if (entry.isSidechain !== true || typeof entry.agentId !== "string") return;
  let locations = locationsByAgentId.get(entry.agentId);
  if (!locations) {
    locations = [];
    locationsByAgentId.set(entry.agentId, locations);
  }
  locations.push({ file, offset, length });
}

function findNextSidechainKey(buffer: Buffer, from: number, count: number): number {
  const idx = buffer.indexOf(IS_SIDECHAIN_KEY, from);
  return idx >= count ? -1 : idx;
}

function scanRangeForSidechainTrue(
  buffer: Buffer,
  start: number,
  end: number,
  count: number,
  nextKeyIdx: number,
): { mayBeSidechain: boolean; nextKeyIdx: number } {
  let keyIdx = nextKeyIdx;
  if (keyIdx !== -1 && keyIdx < start) {
    keyIdx = findNextSidechainKey(buffer, start, count);
  }
  while (keyIdx !== -1 && keyIdx < end) {
    if (isSidechainTrueAt(buffer, keyIdx, end)) {
      return { mayBeSidechain: true, nextKeyIdx: keyIdx };
    }
    keyIdx = findNextSidechainKey(buffer, keyIdx + 1, count);
  }
  return { mayBeSidechain: false, nextKeyIdx: keyIdx };
}

function handleSidechainPieces(
  pieces: readonly Buffer[],
  length: number,
  file: string,
  isHistoryPath: boolean,
  offset: number,
  parentLocations: RecordLocation[],
  locationsByAgentId: Map<string, RecordLocation[]>,
): boolean {
  if (piecesMayHaveSidechainTrue(pieces)) {
    const entry = parseRecordBuffer({ pieces, length });
    recordSidechainEntry(
      entry,
      file,
      isHistoryPath,
      offset,
      length,
      parentLocations,
      locationsByAgentId,
    );
    return true;
  }
  if (isHistoryPath) {
    parentLocations.push({ file, offset, length });
  }
  return false;
}

function recordWorkflowEntry(
  entry: TranscriptEntry | null,
  file: string,
  offset: number,
  length: number,
  locations: WorkflowRecordLocation[],
): void {
  if (!entry || (entry.type === "user" && !isToolResult(entry))) return;
  const ts = normalizeProviderReplayTimestamp(entry.timestamp);
  locations.push({ file, offset, length, timestampMs: ts ? Date.parse(ts) : null });
}

function appendTrailingChunk(
  buffer: Buffer,
  start: number,
  count: number,
  state: { pieces: Buffer[]; length: number; oversized: boolean },
): void {
  if (start >= count) return;
  state.length += count - start;
  // A single JSONL line longer than V8's max string length can never be parsed; drop its
  // buffered slices immediately while tracking byte length so subsequent line offsets stay exact.
  if (state.oversized || state.length > bufferConstants.MAX_STRING_LENGTH) {
    state.oversized = true;
    state.pieces = [];
  } else {
    state.pieces.push(Buffer.from(buffer.subarray(start, count)));
  }
}

function handleSingleChunkSidechainLine(
  buffer: Buffer,
  start: number,
  end: number,
  count: number,
  nextKeyIdx: number,
  file: string,
  isHistoryPath: boolean,
  offset: number,
  parentLocations: RecordLocation[],
  locationsByAgentId: Map<string, RecordLocation[]>,
): { didParse: boolean; nextKeyIdx: number } {
  const lineLen = end - start;
  if (lineLen <= 0 || lineLen > bufferConstants.MAX_STRING_LENGTH) {
    return { didParse: false, nextKeyIdx };
  }
  const scan = scanRangeForSidechainTrue(buffer, start, end, count, nextKeyIdx);
  if (scan.mayBeSidechain) {
    const entry = parseRecord(buffer.toString("utf8", start, end));
    recordSidechainEntry(
      entry,
      file,
      isHistoryPath,
      offset,
      lineLen,
      parentLocations,
      locationsByAgentId,
    );
    return { didParse: true, nextKeyIdx: scan.nextKeyIdx };
  }
  if (isHistoryPath) {
    parentLocations.push({ file, offset, length: lineLen });
  }
  return { didParse: false, nextKeyIdx: scan.nextKeyIdx };
}

/** Chunk in bytes and pre-filter for `"isSidechain": true` so parent-only lines avoid
 * UTF-8 decoding, JSON.parse, and timestamp normalization during Pass 1 indexing. */
async function scanSidechainFile(
  file: string,
  fd: FileHandle,
  size: number,
  isHistoryPath: boolean,
  parentLocations: RecordLocation[],
  locationsByAgentId: Map<string, RecordLocation[]>,
): Promise<void> {
  let remaining = size;
  if (remaining === 0) return;
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
  let offset = 0;
  const pending = { pieces: [] as Buffer[], length: 0, oversized: false };
  let linesSinceYieldCheck = 0;
  while (remaining > 0) {
    const toRead = Math.min(buffer.length, remaining);
    const { bytesRead: count } = await fd.read(buffer, 0, toRead, null);
    if (count === 0) break;
    remaining -= count;
    let sliceStartedAt = performance.now();
    let nextKeyIdx = findNextSidechainKey(buffer, 0, count);
    let start = 0;
    let end: number;
    while ((end = buffer.indexOf(10, start)) !== -1 && end < count) {
      let didParse = false;
      if (pending.pieces.length === 0 && !pending.oversized) {
        const res = handleSingleChunkSidechainLine(
          buffer,
          start,
          end,
          count,
          nextKeyIdx,
          file,
          isHistoryPath,
          offset,
          parentLocations,
          locationsByAgentId,
        );
        didParse = res.didParse;
        nextKeyIdx = res.nextKeyIdx;
        offset += end - start + 1;
      } else {
        pending.length += end - start;
        if (
          !pending.oversized &&
          pending.length > 0 &&
          pending.length <= bufferConstants.MAX_STRING_LENGTH
        ) {
          pending.pieces.push(buffer.subarray(start, end));
          didParse = handleSidechainPieces(
            pending.pieces,
            pending.length,
            file,
            isHistoryPath,
            offset,
            parentLocations,
            locationsByAgentId,
          );
        }
        offset += pending.length + 1;
        pending.pieces = [];
        pending.length = 0;
        pending.oversized = false;
      }
      start = end + 1;
      if (
        (didParse || (++linesSinceYieldCheck & 63) === 0) &&
        performance.now() - sliceStartedAt >= REPLAY_SLICE_MS
      ) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
    }
    appendTrailingChunk(buffer, start, count, pending);
  }
  if (
    !pending.oversized &&
    pending.length > 0 &&
    pending.length <= bufferConstants.MAX_STRING_LENGTH
  ) {
    handleSidechainPieces(
      pending.pieces,
      pending.length,
      file,
      isHistoryPath,
      offset,
      parentLocations,
      locationsByAgentId,
    );
  }
}

async function scanWorkflowFile(
  file: string,
  fd: FileHandle,
  size: number,
  locations: WorkflowRecordLocation[],
): Promise<void> {
  let remaining = size;
  if (remaining === 0) return;
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
  let offset = 0;
  const pending = { pieces: [] as Buffer[], length: 0, oversized: false };
  while (remaining > 0) {
    const toRead = Math.min(buffer.length, remaining);
    const { bytesRead: count } = await fd.read(buffer, 0, toRead, null);
    if (count === 0) break;
    remaining -= count;
    let sliceStartedAt = performance.now();
    let start = 0;
    let end: number;
    while ((end = buffer.indexOf(10, start)) !== -1 && end < count) {
      if (performance.now() - sliceStartedAt >= REPLAY_SLICE_MS) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
      pending.length += end - start;
      if (
        !pending.oversized &&
        pending.length > 0 &&
        pending.length <= bufferConstants.MAX_STRING_LENGTH
      ) {
        const entry =
          pending.pieces.length === 0
            ? parseRecord(buffer.toString("utf8", start, end))
            : (pending.pieces.push(buffer.subarray(start, end)),
              parseRecordBuffer({ pieces: pending.pieces, length: pending.length }));
        recordWorkflowEntry(entry, file, offset, pending.length, locations);
      }
      offset += pending.length + 1;
      pending.pieces = [];
      pending.length = 0;
      pending.oversized = false;
      start = end + 1;
    }
    appendTrailingChunk(buffer, start, count, pending);
  }
  if (
    !pending.oversized &&
    pending.length > 0 &&
    pending.length <= bufferConstants.MAX_STRING_LENGTH
  ) {
    const entry = parseRecordBuffer({ pieces: pending.pieces, length: pending.length });
    recordWorkflowEntry(entry, file, offset, pending.length, locations);
  }
}

/** Indexed sources parse only their own records using descriptors owned by this replay. */
function indexedRecords(
  locations: readonly RecordLocation[],
  descriptors: ReadonlyMap<string, FileHandle>,
): AsyncIterable<TranscriptEntry> {
  return {
    [Symbol.asyncIterator]() {
      return assignTaskNotificationReplayIds(readEntries());
    },
  };
  async function* readEntries(): AsyncGenerator<TranscriptEntry> {
    if (locations.length === 0) return;
    let chunk: Buffer | undefined;
    let windowFile: string | undefined;
    let windowOffset = 0;
    let windowLength = 0;
    let windowBytes: Buffer | undefined;
    let sliceStartedAt = performance.now();
    for (const location of locations) {
      if (
        windowFile !== location.file ||
        location.offset < windowOffset ||
        location.offset + location.length > windowOffset + windowLength
      ) {
        const fd = descriptors.get(location.file)!;
        const buffer =
          location.length > READ_CHUNK_BYTES
            ? Buffer.allocUnsafe(location.length)
            : (chunk ??= Buffer.allocUnsafe(READ_CHUNK_BYTES));
        // Read ahead from the next indexed record. The index still owns selection and order,
        // including sparse sidechains and workflow records sorted across files.
        windowBytes = await readRecordWindow(fd, buffer, location);
        windowFile = location.file;
        windowOffset = location.offset;
        windowLength = windowBytes.length;
        sliceStartedAt = performance.now();
      }
      if (performance.now() - sliceStartedAt >= REPLAY_SLICE_MS) {
        await setImmediate();
        sliceStartedAt = performance.now();
      }
      const start = location.offset - windowOffset;
      const entry = parseRecord(windowBytes!.toString("utf8", start, start + location.length));
      if (entry) yield entry;
    }
  }
}

async function readRecordWindow(
  fd: FileHandle,
  buffer: Buffer,
  location: RecordLocation,
): Promise<Buffer> {
  let read = 0;
  while (read < location.length) {
    const { bytesRead } = await fd.read(buffer, read, buffer.length - read, location.offset + read);
    if (bytesRead === 0)
      throw new Error(`Claude transcript was truncated during replay: ${location.file}`);
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

function isToolResult(entry: TranscriptEntry): boolean {
  return (
    Array.isArray(entry.message?.content) &&
    entry.message.content.some((block) => block?.type === "tool_result")
  );
}

function parseRecordBuffer(input: {
  pieces: readonly Buffer[];
  length: number;
}): TranscriptEntry | null {
  try {
    const line =
      input.pieces.length === 1
        ? input.pieces[0]!.toString("utf8")
        : Buffer.concat(input.pieces, input.length).toString("utf8");
    return parseRecord(line);
  } catch {
    return null;
  }
}

function parseRecord(line: string): TranscriptEntry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as TranscriptEntry)
      : null;
  } catch {
    return null;
  }
}

async function readOptionalFile(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Discover sources without retaining transcript contents. Unrelated sidechains stay excluded
 * by the replay ownership resolver; workflow children retain their separate run ownership. */
export interface ClaudeReplayHistory {
  parentEntries: AsyncIterable<TranscriptEntry>;
  subagents: {
    agentId: string;
    meta: ClaudeSubagentMeta | null;
    entries: AsyncIterable<TranscriptEntry>;
  }[];
  workflows: ClaudeWorkflowRun[];
  workflowEntriesByRunId: Map<string, AsyncIterable<TranscriptEntry>>;
}

/** Own descriptors through every pass so unlink or rename cannot invalidate discovered history.
 * Sources must be consumed before the callback returns. No transcript copies are needed. */
export async function withClaudeReplayHistory<T>(
  historyPath: string,
  consume: (history: ClaudeReplayHistory) => Promise<T>,
): Promise<T> {
  const descriptors = new Map<string, FileHandle>();
  try {
    return await consume(await indexHistory(historyPath, descriptors));
  } finally {
    await closeReplaySources(descriptors.values());
  }
}

async function closeReplaySources(descriptors: Iterable<FileHandle>): Promise<void> {
  const results = await Promise.allSettled([...descriptors].map((fd) => fd.close()));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

const INDEX_CONCURRENCY = 8;

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

function recordDiscoveredFile(
  sidechainDirectory: string,
  file: string,
  name: string,
  sidechainFiles: string[],
  workflowFiles: Map<string, string[]>,
  metaFiles: { agentId: string; file: string }[],
): void {
  if (name.endsWith(".jsonl")) {
    const parts = path.relative(sidechainDirectory, file).split(path.sep);
    if (parts[0] === "workflows" && parts.length >= 3) {
      const runId = parts[1]!;
      const files = workflowFiles.get(runId) ?? [];
      files.push(file);
      workflowFiles.set(runId, files);
    } else {
      sidechainFiles.push(file);
    }
    return;
  }
  const agentId = /^agent-(.+)\.meta\.json$/.exec(name)?.[1];
  if (agentId) {
    metaFiles.push({ agentId, file });
  }
}

async function indexHistory(
  historyPath: string,
  descriptors: Map<string, FileHandle>,
): Promise<ClaudeReplayHistory> {
  const sessionDirectory = path.join(
    path.dirname(historyPath),
    path.basename(historyPath, ".jsonl"),
  );
  const sidechainDirectory = path.join(sessionDirectory, "subagents");
  const sidechainFiles = [historyPath];
  const workflowFiles = new Map<string, string[]>();
  const metaFiles: { agentId: string; file: string }[] = [];
  const metaByAgentId = new Map<string, ClaudeSubagentMeta>();
  const directories = [sidechainDirectory];
  while (directories.length) {
    const batch = directories.splice(0, directories.length);
    const listings = await runBounded(batch, INDEX_CONCURRENCY, (directory) =>
      optionalDirectory(directory).then((entries) => ({ directory, entries })),
    );
    for (const { directory, entries } of listings) {
      for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          directories.push(file);
          continue;
        }
        if (!entry.isFile()) continue;
        recordDiscoveredFile(
          sidechainDirectory,
          file,
          entry.name,
          sidechainFiles,
          workflowFiles,
          metaFiles,
        );
      }
    }
  }
  sidechainFiles.sort();
  for (const files of workflowFiles.values()) {
    files.sort();
  }
  const metaResults = await runBounded(metaFiles, INDEX_CONCURRENCY, async ({ agentId, file }) => {
    const contents = await readOptionalFile(file);
    return {
      agentId,
      meta: contents === null ? null : parseClaudeSubagentMeta(contents),
    };
  });
  for (const { agentId, meta } of metaResults) {
    if (meta) metaByAgentId.set(agentId, meta);
  }
  const parentLocations: RecordLocation[] = [];
  const locationsByAgentId = new Map<string, RecordLocation[]>();
  const sidechainResults = await runBounded(sidechainFiles, INDEX_CONCURRENCY, async (file) => {
    const fileParentLocations: RecordLocation[] = [];
    const fileAgentLocations = new Map<string, RecordLocation[]>();
    const { fd, size } = await openAndStatFile(file, descriptors);
    await scanSidechainFile(
      file,
      fd,
      size,
      file === historyPath,
      fileParentLocations,
      fileAgentLocations,
    );
    return { fileParentLocations, fileAgentLocations };
  });
  for (const { fileParentLocations, fileAgentLocations } of sidechainResults) {
    for (const loc of fileParentLocations) parentLocations.push(loc);
    for (const [agentId, locs] of fileAgentLocations) {
      let existing = locationsByAgentId.get(agentId);
      if (!existing) {
        existing = [];
        locationsByAgentId.set(agentId, existing);
      }
      for (const loc of locs) existing.push(loc);
    }
  }
  const workflowEntriesByRunId = new Map<string, AsyncIterable<TranscriptEntry>>();
  const workflowEntries = [...workflowFiles.entries()];
  const workflowsPromise = readWorkflows(sessionDirectory);
  await runBounded(workflowEntries, INDEX_CONCURRENCY, async ([runId, files]) => {
    const fileLocations = await runBounded(files, INDEX_CONCURRENCY, async (file) => {
      const locs: WorkflowRecordLocation[] = [];
      const { fd, size } = await openAndStatFile(file, descriptors);
      await scanWorkflowFile(file, fd, size, locs);
      return locs;
    });
    const locations: WorkflowRecordLocation[] = [];
    for (const locs of fileLocations) {
      for (const loc of locs) locations.push(loc);
    }
    locations.sort((a, b) => {
      if (a.timestampMs === null && b.timestampMs === null) return 0;
      if (a.timestampMs === null) return 1;
      if (b.timestampMs === null) return -1;
      return a.timestampMs - b.timestampMs;
    });
    workflowEntriesByRunId.set(runId, indexedRecords(locations, descriptors));
  });
  return {
    parentEntries: indexedRecords(parentLocations, descriptors),
    subagents: [...locationsByAgentId].map(([agentId, locations]) => ({
      agentId,
      meta: metaByAgentId.get(agentId) ?? null,
      entries: indexedRecords(locations, descriptors),
    })),
    workflows: await workflowsPromise,
    workflowEntriesByRunId,
  };
}

async function readWorkflows(sessionDirectory: string): Promise<ClaudeWorkflowRun[]> {
  const workflowDirectory = path.join(sessionDirectory, "workflows");
  const entries = (await optionalDirectory(workflowDirectory))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .sort((a, b) => a.name.localeCompare(b.name));
  const parsed = await runBounded(entries, INDEX_CONCURRENCY, async (entry) => {
    const contents = await readOptionalFile(path.join(workflowDirectory, entry.name));
    return contents === null ? null : parseClaudeWorkflowRun(contents);
  });
  const workflows: ClaudeWorkflowRun[] = [];
  for (const workflow of parsed) {
    if (workflow) workflows.push(workflow);
  }
  return workflows;
}

async function optionalDirectory(directory: string) {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
