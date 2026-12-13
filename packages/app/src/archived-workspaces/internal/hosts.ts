import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";

export interface ArchivedWorkspaceAgent {
  id: string;
  title: string | null;
  provider: string;
}

export interface ArchivedWorkspace {
  /** `serverId:workspaceId` */
  key: string;
  serverId: string;
  workspaceId: string;
  name: string;
  projectName: string | null;
  /** The host's project ID. */
  projectKey: string | null;
  branch: string | null;
  archivedAt: Date;
  /** The chat used last comes first. Empty for a workspace that never had an agent. */
  agents: ArchivedWorkspaceAgent[];
}

/** One host's reply: its latest archives, cut at the limit asked for. */
export interface HostArchive {
  serverId: string;
  workspaces: readonly ArchivedWorkspacePayload[];
  hasMore: boolean;
}

const compareKeys = new Intl.Collator().compare;

function parse2Digits(value: string, offset: number): number {
  const d0 = (value.charCodeAt(offset) - 48) >>> 0;
  const d1 = (value.charCodeAt(offset + 1) - 48) >>> 0;
  if (d0 > 9 || d1 > 9) return -1;
  return d0 * 10 + d1;
}

function parse3Digits(value: string, offset: number): number {
  const d0 = (value.charCodeAt(offset) - 48) >>> 0;
  const d1 = (value.charCodeAt(offset + 1) - 48) >>> 0;
  const d2 = (value.charCodeAt(offset + 2) - 48) >>> 0;
  if (d0 > 9 || d1 > 9 || d2 > 9) return -1;
  return d0 * 100 + d1 * 10 + d2;
}

function parse4Digits(value: string, offset: number): number {
  const d0 = (value.charCodeAt(offset) - 48) >>> 0;
  const d1 = (value.charCodeAt(offset + 1) - 48) >>> 0;
  const d2 = (value.charCodeAt(offset + 2) - 48) >>> 0;
  const d3 = (value.charCodeAt(offset + 3) - 48) >>> 0;
  if (d0 > 9 || d1 > 9 || d2 > 9 || d3 > 9) return -1;
  return d0 * 1000 + d1 * 100 + d2 * 10 + d3;
}

function hasIsoUtcShape(value: string): boolean {
  return (
    value.length === 24 &&
    value.charCodeAt(4) === 45 &&
    value.charCodeAt(7) === 45 &&
    value.charCodeAt(10) === 84 &&
    value.charCodeAt(13) === 58 &&
    value.charCodeAt(16) === 58 &&
    value.charCodeAt(19) === 46 &&
    value.charCodeAt(23) === 90
  );
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year & 3) === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

/**
 * Fast exact parser for standard 24-char ISO-8601 UTC timestamps (`YYYY-MM-DDTHH:mm:ss.sssZ`),
 * falling back to `Date.parse` for any other format or out-of-range fields.
 */
function parseTimestampMs(value: string): number {
  if (!hasIsoUtcShape(value)) {
    return Date.parse(value);
  }
  const year = parse4Digits(value, 0);
  const month = parse2Digits(value, 5);
  const day = parse2Digits(value, 8);
  const hour = parse2Digits(value, 11);
  const minute = parse2Digits(value, 14);
  const second = parse2Digits(value, 17);
  const ms = parse3Digits(value, 20);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    ms < 0
  ) {
    return Date.parse(value);
  }
  const yr = month <= 2 ? year - 1 : year;
  const era = (yr / 400) | 0;
  const yoe = yr - era * 400;
  const doy = (((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) | 0) + day - 1;
  const doe = yoe * 365 + (yoe >> 2) - ((yoe / 100) | 0) + doy;
  const days = era * 146097 + doe - 719468;
  return days * 86_400_000 + ((hour * 60 + minute) * 60 + second) * 1000 + ms;
}

export function latestArchiveFirst(left: ArchivedWorkspace, right: ArchivedWorkspace): number {
  return right.archivedAt.getTime() - left.archivedAt.getTime() || compareKeys(left.key, right.key);
}

function fromPayload(serverId: string, payload: ArchivedWorkspacePayload): ArchivedWorkspace {
  return {
    key: `${serverId}:${payload.workspaceId}`,
    serverId,
    workspaceId: payload.workspaceId,
    name: payload.name,
    projectName: payload.projectName,
    projectKey: payload.projectId,
    branch: payload.branch,
    archivedAt: new Date(payload.archivedAt),
    agents: payload.agents,
  };
}

function fromPayloadWithParsed(
  serverId: string,
  payload: ArchivedWorkspacePayload,
  time: number,
  key: string | null,
): ArchivedWorkspace {
  return {
    key: key ?? `${serverId}:${payload.workspaceId}`,
    serverId,
    workspaceId: payload.workspaceId,
    name: payload.name,
    projectName: payload.projectName,
    projectKey: payload.projectId,
    branch: payload.branch,
    archivedAt: new Date(time),
    agents: payload.agents,
  };
}

interface HeapEntry {
  time: number;
  serverId: string;
  payload: ArchivedWorkspacePayload;
  key: string | null;
  seq: number;
}

function getEntryKey(entry: HeapEntry): string {
  if (entry.key === null) {
    entry.key = `${entry.serverId}:${entry.payload.workspaceId}`;
  }
  return entry.key;
}

/**
 * Total order matching `latestArchiveFirst` (with input-order stability on exact ties)
 * for entries with valid (non-NaN) timestamps.
 */
function compareEntries(left: HeapEntry, right: HeapEntry): number {
  const timeDiff = right.time - left.time;
  if (timeDiff !== 0) return timeDiff;
  const keyDiff = compareKeys(getEntryKey(left), getEntryKey(right));
  if (keyDiff !== 0) return keyDiff;
  return left.seq - right.seq;
}

/** Max-heap on `compareEntries` so `heap[0]` is the worst element among the top-K winners. */
function siftUp(heap: HeapEntry[], index: number): void {
  const entry = heap[index]!;
  let current = index;
  while (current > 0) {
    const parentIndex = (current - 1) >>> 1;
    const parent = heap[parentIndex]!;
    if (compareEntries(entry, parent) <= 0) break;
    heap[current] = parent;
    current = parentIndex;
  }
  heap[current] = entry;
}

function siftDown(heap: HeapEntry[], index: number): void {
  const length = heap.length;
  const entry = heap[index]!;
  let current = index;
  while (true) {
    const leftIndex = (current << 1) + 1;
    if (leftIndex >= length) break;
    const rightIndex = leftIndex + 1;
    let worstIndex = leftIndex;
    let worst = heap[leftIndex]!;
    if (rightIndex < length) {
      const right = heap[rightIndex]!;
      if (compareEntries(right, worst) > 0) {
        worstIndex = rightIndex;
        worst = right;
      }
    }
    if (compareEntries(worst, entry) <= 0) break;
    heap[current] = worst;
    current = worstIndex;
  }
  heap[current] = entry;
}

function mergeHostArchivesFallback(
  input: { hosts: readonly HostArchive[]; limit: number },
  total: number,
  hasMore: boolean,
): { workspaces: ArchivedWorkspace[]; hasMore: boolean } {
  const all: ArchivedWorkspace[] = [];
  for (let h = 0; h < input.hosts.length; h++) {
    const host = input.hosts[h]!;
    const serverId = host.serverId;
    const workspaces = host.workspaces;
    for (let i = 0; i < workspaces.length; i++) {
      all.push(fromPayload(serverId, workspaces[i]!));
    }
  }
  all.sort(latestArchiveFirst);
  return {
    workspaces: input.limit >= total ? all : all.slice(0, input.limit),
    hasMore,
  };
}

function mergeTopOne(
  input: { hosts: readonly HostArchive[]; limit: number },
  total: number,
  hasMore: boolean,
): { workspaces: ArchivedWorkspace[]; hasMore: boolean } {
  let hasBest = false;
  let bestTime = 0;
  let bestServerId = "";
  let bestPayload: ArchivedWorkspacePayload | undefined;
  let bestKey: string | null = null;

  for (let h = 0; h < input.hosts.length; h++) {
    const host = input.hosts[h]!;
    const serverId = host.serverId;
    const workspaces = host.workspaces;
    for (let i = 0; i < workspaces.length; i++) {
      const payload = workspaces[i]!;
      const time = parseTimestampMs(payload.archivedAt);
      if (Number.isNaN(time)) {
        return mergeHostArchivesFallback(input, total, hasMore);
      }
      if (!hasBest || time > bestTime) {
        hasBest = true;
        bestTime = time;
        bestServerId = serverId;
        bestPayload = payload;
        bestKey = null;
        continue;
      }
      if (time < bestTime) continue;
      const currentBestKey = bestKey ?? (bestKey = `${bestServerId}:${bestPayload!.workspaceId}`);
      const candidateKey = `${serverId}:${payload.workspaceId}`;
      if (compareKeys(candidateKey, currentBestKey) < 0) {
        bestServerId = serverId;
        bestPayload = payload;
        bestKey = candidateKey;
      }
    }
  }

  return {
    workspaces: [fromPayloadWithParsed(bestServerId, bestPayload!, bestTime, bestKey)],
    hasMore,
  };
}

function mergeTopK(
  input: { hosts: readonly HostArchive[]; limit: number },
  limit: number,
  total: number,
  hasMore: boolean,
): { workspaces: ArchivedWorkspace[]; hasMore: boolean } {
  const heap: HeapEntry[] = [];
  let seq = 0;
  for (let h = 0; h < input.hosts.length; h++) {
    const host = input.hosts[h]!;
    const serverId = host.serverId;
    const workspaces = host.workspaces;
    for (let i = 0; i < workspaces.length; i++) {
      const payload = workspaces[i]!;
      const time = parseTimestampMs(payload.archivedAt);
      if (Number.isNaN(time)) {
        return mergeHostArchivesFallback(input, total, hasMore);
      }
      const entrySeq = seq++;
      if (heap.length < limit) {
        heap.push({ time, serverId, payload, key: null, seq: entrySeq });
        siftUp(heap, heap.length - 1);
        continue;
      }
      const root = heap[0]!;
      if (time < root.time) continue;
      let candidateKey: string | null = null;
      if (time === root.time) {
        candidateKey = `${serverId}:${payload.workspaceId}`;
        if (compareKeys(candidateKey, getEntryKey(root)) >= 0) {
          continue;
        }
      }
      root.time = time;
      root.serverId = serverId;
      root.payload = payload;
      root.key = candidateKey;
      root.seq = entrySeq;
      siftDown(heap, 0);
    }
  }

  heap.sort(compareEntries);
  const result: ArchivedWorkspace[] = [];
  for (let i = 0; i < heap.length; i++) {
    const entry = heap[i]!;
    result.push(fromPayloadWithParsed(entry.serverId, entry.payload, entry.time, entry.key));
  }
  return { workspaces: result, hasMore };
}

export function mergeHostArchives(input: { hosts: readonly HostArchive[]; limit: number }): {
  workspaces: ArchivedWorkspace[];
  hasMore: boolean;
} {
  let total = 0;
  let anyHostHasMore = false;
  for (let i = 0; i < input.hosts.length; i++) {
    const host = input.hosts[i]!;
    total += host.workspaces.length;
    if (host.hasMore) anyHostHasMore = true;
  }

  const hasMore = total > input.limit || anyHostHasMore;
  if (total === 0 || input.limit === 0) {
    return { workspaces: [], hasMore };
  }
  if (input.limit < 0 || Number.isNaN(input.limit) || input.limit >= total) {
    return mergeHostArchivesFallback(input, total, hasMore);
  }

  const limit = Math.trunc(input.limit);
  if (limit === 0) {
    return { workspaces: [], hasMore };
  }
  if (limit === 1) {
    return mergeTopOne(input, total, hasMore);
  }
  return mergeTopK(input, limit, total, hasMore);
}
