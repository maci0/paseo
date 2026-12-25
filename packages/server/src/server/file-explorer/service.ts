import { constants, promises as fs, type BigIntStats, type Dirent, type Stats } from "fs";
import type { FileHandle } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { setImmediate } from "node:timers/promises";
import { expandUserPath, resolvePathFromBase } from "../path-utils.js";
import { runGitCommand } from "../../utils/run-git-command.js";
import type {
  FileExplorerDirectoryPageRequest,
  FileExplorerPageCursor,
  FileExplorerSort,
} from "@getpaseo/protocol/messages";
import { DirectoryPage } from "./directory-page.js";

export type ExplorerEntryKind = "file" | "directory";
export type ExplorerFileKind = "text" | "image" | "binary";
export type ExplorerEncoding = "utf-8" | "base64" | "none";

export interface ListDirectoryParams {
  root: string;
  relativePath?: string;
  probeOnly?: boolean;
  sort?: FileExplorerSort;
  page?: FileExplorerDirectoryPageRequest;
  includeEntry?: (entry: FileExplorerEntry) => boolean;
}

export interface ReadFileParams {
  root: string;
  relativePath: string;
}

export interface WriteFileParams extends ReadFileParams {
  content: string;
  /** `base64` writes the decoded bytes, so binary files can be written too. */
  contentEncoding?: "utf-8" | "base64";
  expectedModifiedAt: string;
  expectedRevision?: string;
}

export type ExplorerFileVersion =
  | {
      status: "ready";
      cwd: string;
      path: string;
      size: number;
      modifiedAt: string;
      revision: string;
      kind?: ExplorerFileKind;
      mimeType?: string;
    }
  | { status: "missing"; cwd: string; path: string }
  | { status: "error"; cwd: string; path: string; error: string };

export type ExplorerFileWriteResult =
  | { status: "written"; modifiedAt: string; size: number; revision: string }
  | { status: "conflict"; version: ExplorerFileVersion }
  | { status: "error"; error: string };

export interface FileExplorerEntry {
  name: string;
  path: string;
  kind: ExplorerEntryKind;
  size: number;
  modifiedAt: string;
}

export interface FileExplorerDirectory {
  path: string;
  entries: FileExplorerEntry[];
  sort?: FileExplorerSort;
  hasHiddenEntries?: boolean;
  page?: { next: FileExplorerPageCursor | null };
}

export interface FileExplorerFile {
  path: string;
  kind: ExplorerFileKind;
  encoding: ExplorerEncoding;
  content?: string;
  mimeType?: string;
  size: number;
  modifiedAt: string;
  revision: string;
}

export interface FileExplorerFileBytes {
  path: string;
  kind: ExplorerFileKind;
  encoding: "utf-8" | "binary";
  bytes: Uint8Array;
  mimeType: string;
  size: number;
  modifiedAt: string;
  revision: string;
}

export interface FileExplorerFileStream {
  path: string;
  kind: ExplorerFileKind;
  encoding: "utf-8" | "binary";
  mimeType: string;
  size: number;
  modifiedAt: string;
  revision: string;
  chunks: AsyncIterable<Uint8Array>;
}

const TEXT_MIME_TYPES: Record<string, string> = {
  ".json": "application/json",
};

const BINARY_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
};

const DEFAULT_TEXT_MIME_TYPE = "text/plain";
const FILE_TYPE_SAMPLE_BYTES = 8192;
const DIRECTORY_ENTRY_BATCH_SIZE = 64;
const DIRECTORY_SORT_BATCH_SIZE = 8_192;
export const FILE_EXPLORER_STREAM_CHUNK_BYTES = 256 * 1024;
export const MAX_EDITABLE_FILE_BYTES = 1024 * 1024;
const READ_FILE_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
const ACCESS_OUTSIDE_WORKSPACE_MESSAGE = "Access outside of workspace is not allowed";

function fileRevision(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;
}

function matchesExpectedRevision(
  stats: BigIntStats,
  expectedModifiedAt: string,
  expectedRevision?: string,
): boolean {
  return expectedRevision
    ? fileRevision(stats) === expectedRevision
    : stats.mtime.toISOString() === expectedModifiedAt;
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

interface ScopedPathParams {
  root: string;
  relativePath?: string;
}

interface ScopedPath {
  requestedPath: string;
  resolvedPath: string;
  canonicalRoot: string;
}

export async function listDirectoryEntries({
  root,
  relativePath = ".",
  probeOnly,
  sort,
  page,
  includeEntry,
}: ListDirectoryParams): Promise<FileExplorerDirectory> {
  const directoryPath = await resolveScopedPath({ root, relativePath });
  const stats = await fs.stat(directoryPath.resolvedPath);

  if (!stats.isDirectory()) {
    throw new Error("Requested path is not a directory");
  }

  const listedPath = normalizeRelativePath({ root, targetPath: directoryPath.requestedPath });
  if (probeOnly) {
    await (await fs.opendir(directoryPath.resolvedPath)).close();
    return { path: listedPath, entries: [] };
  }

  const relativeParent = path.relative(expandUserPath(root), directoryPath.requestedPath);
  const listedPrefix = relativeParent ? relativeParent + "/" : "";
  const canonicalPrefix = directoryPath.canonicalRoot.endsWith(path.sep)
    ? directoryPath.canonicalRoot
    : directoryPath.canonicalRoot + path.sep;
  const order = sort ? resolveDirectoryOrder(sort) : undefined;
  const compare = order?.compare ?? compareDirectoryEntries;
  const pageSelection = page ? new DirectoryPage(page, compare) : undefined;
  const entries: FileExplorerEntry[] = [];
  let hasHiddenEntries = false;
  const batch: Dirent[] = [];
  const appendBatch = async () => {
    const results = await Promise.all(
      batch.map(async (dirent) => {
        try {
          let entryStats: Stats;
          if (dirent.isFile() || dirent.isDirectory()) {
            const directPath = path.join(directoryPath.resolvedPath, dirent.name);
            const directStats = await fs.lstat(directPath);
            if (!directStats.isSymbolicLink()) {
              entryStats = directStats;
            } else {
              const targetPath = path.join(directoryPath.requestedPath, dirent.name);
              const resolvedPath = await fs.realpath(targetPath);
              if (!resolvedPath.startsWith(canonicalPrefix)) {
                assertWithinWorkspace(directoryPath.canonicalRoot, resolvedPath);
              }
              entryStats = await fs.stat(resolvedPath);
            }
          } else {
            const targetPath = path.join(directoryPath.requestedPath, dirent.name);
            const resolvedPath = await fs.realpath(targetPath);
            if (!resolvedPath.startsWith(canonicalPrefix)) {
              assertWithinWorkspace(directoryPath.canonicalRoot, resolvedPath);
            }
            entryStats = await fs.stat(resolvedPath);
          }
          const kind: ExplorerEntryKind = entryStats.isDirectory() ? "directory" : "file";
          return {
            name: dirent.name,
            // The legacy path normalizer trims the end of the absolute path.
            path:
              path.sep === "/" && dirent.name.trimEnd() === dirent.name
                ? listedPrefix + dirent.name
                : normalizeRelativePath({
                    root,
                    targetPath: path.join(directoryPath.requestedPath, dirent.name),
                  }),
            kind,
            size: entryStats.size,
            modifiedAt: entryStats.mtime.toISOString(),
          };
        } catch (error) {
          // Directories can contain dangling links (e.g. AGENTS.md -> CLAUDE.md).
          // Skip entries whose targets disappeared instead of failing the whole listing.
          if (
            isMissingEntryError(error) ||
            isEntryPermissionError(error) ||
            isOutsideWorkspaceError(error)
          ) {
            return null;
          }
          throw error;
        }
      }),
    );
    for (const entry of results) {
      if (entry === null || (includeEntry && !includeEntry(entry))) continue;
      if (pageSelection) {
        pageSelection.add(entry);
        continue;
      }
      entries.push(entry);
      hasHiddenEntries ||= entry.name.startsWith(".");
    }
    batch.length = 0;
  };
  const directory = await fs.opendir(directoryPath.resolvedPath, {
    bufferSize: DIRECTORY_ENTRY_BATCH_SIZE,
  });
  for await (const dirent of directory) {
    batch.push(dirent);
    if (batch.length === DIRECTORY_ENTRY_BATCH_SIZE) await appendBatch();
  }
  if (batch.length > 0) await appendBatch();

  if (pageSelection) {
    const result = pageSelection.finish();
    return {
      path: listedPath,
      entries: result.entries,
      page: { next: result.next },
      ...(order
        ? {
            sort: order.sort,
            hasHiddenEntries: result.entries.some((entry) => entry.name.startsWith(".")),
          }
        : {}),
    };
  }
  return {
    path: listedPath,
    entries: await sortDirectoryEntries(entries, compare),
    ...(order ? { sort: order.sort, hasHiddenEntries } : {}),
  };
}

const DEFAULT_DIRECTORY_COLLATOR = new Intl.Collator();
const DEFAULT_DIRECTORY_COLLATOR_OPTIONS = DEFAULT_DIRECTORY_COLLATOR.resolvedOptions();
const DEFAULT_DIRECTORY_SORT_LOCALE = DEFAULT_DIRECTORY_COLLATOR_OPTIONS.locale;
const canUseSimpleAsciiDefaultSort =
  (DEFAULT_DIRECTORY_SORT_LOCALE === "en" ||
    DEFAULT_DIRECTORY_SORT_LOCALE.startsWith("en-") ||
    DEFAULT_DIRECTORY_SORT_LOCALE === "und") &&
  DEFAULT_DIRECTORY_COLLATOR_OPTIONS.usage === "sort" &&
  DEFAULT_DIRECTORY_COLLATOR_OPTIONS.sensitivity === "variant" &&
  !DEFAULT_DIRECTORY_COLLATOR_OPTIONS.ignorePunctuation &&
  !DEFAULT_DIRECTORY_COLLATOR_OPTIONS.numeric &&
  DEFAULT_DIRECTORY_COLLATOR_OPTIONS.collation === "default";
const NON_SIMPLE_ASCII = /[^-./0-9a-z]/;

interface ResolvedDirectoryOrder {
  sort: FileExplorerSort;
  compare: typeof compareDirectoryEntries;
}

const DIRECTORY_COLLATOR_CACHE = new Map<string, ResolvedDirectoryOrder>();
const MAX_CACHED_DIRECTORY_COLLATORS = 64;

export function compareDirectoryEntries(
  left: FileExplorerPageCursor,
  right: FileExplorerPageCursor,
): number {
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  return left.name === right.name ? 0 : DEFAULT_DIRECTORY_COLLATOR.compare(left.name, right.name);
}

function compareDirectoryEntriesSimpleAscii(
  left: FileExplorerPageCursor,
  right: FileExplorerPageCursor,
): number {
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

function compareByDefaultName(left: FileExplorerPageCursor, right: FileExplorerPageCursor): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.name !== right.name) {
    const nameOrder = DEFAULT_DIRECTORY_COLLATOR.compare(left.name, right.name);
    if (nameOrder !== 0) return nameOrder;
  }
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  return 0;
}

function compareByDefaultNameSimpleAscii(
  left: FileExplorerPageCursor,
  right: FileExplorerPageCursor,
): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  return 0;
}

function compareBySize(left: FileExplorerPageCursor, right: FileExplorerPageCursor): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.size !== right.size) return right.size - left.size;
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  return left.name === right.name ? 0 : DEFAULT_DIRECTORY_COLLATOR.compare(left.name, right.name);
}

function compareBySizeSimpleAscii(
  left: FileExplorerPageCursor,
  right: FileExplorerPageCursor,
): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.size !== right.size) return right.size - left.size;
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

function compareByModified(left: FileExplorerPageCursor, right: FileExplorerPageCursor): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  return left.name === right.name ? 0 : DEFAULT_DIRECTORY_COLLATOR.compare(left.name, right.name);
}

function compareByModifiedSimpleAscii(
  left: FileExplorerPageCursor,
  right: FileExplorerPageCursor,
): number {
  if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
  if (left.modifiedAt !== right.modifiedAt) {
    if (left.modifiedAt.length !== 24 || right.modifiedAt.length !== 24) {
      return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
    }
    return left.modifiedAt < right.modifiedAt ? 1 : -1;
  }
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

const SIMPLE_ASCII_COMPARATOR_MAP = new WeakMap<
  typeof compareDirectoryEntries,
  typeof compareDirectoryEntries
>([
  [compareDirectoryEntries, compareDirectoryEntriesSimpleAscii],
  [compareByDefaultName, compareByDefaultNameSimpleAscii],
  [compareBySize, compareBySizeSimpleAscii],
  [compareByModified, compareByModifiedSimpleAscii],
]);

const DEFAULT_NAME_ORDER: ResolvedDirectoryOrder = {
  sort: { by: "name", locale: DEFAULT_DIRECTORY_SORT_LOCALE },
  compare: compareByDefaultName,
};

const SIZE_ORDER: ResolvedDirectoryOrder = {
  sort: { by: "size" },
  compare: compareBySize,
};

const MODIFIED_ORDER: ResolvedDirectoryOrder = {
  sort: { by: "modified" },
  compare: compareByModified,
};

function getDirectoryNameOrder(localeInput: string | undefined): ResolvedDirectoryOrder {
  if (localeInput === undefined) {
    return DEFAULT_NAME_ORDER;
  }
  const cached = DIRECTORY_COLLATOR_CACHE.get(localeInput);
  if (cached) return cached;
  const collator = new Intl.Collator(localeInput);
  const resolvedLocale = collator.resolvedOptions().locale;
  const entry: ResolvedDirectoryOrder =
    resolvedLocale === DEFAULT_DIRECTORY_SORT_LOCALE
      ? DEFAULT_NAME_ORDER
      : {
          sort: { by: "name", locale: resolvedLocale },
          compare(left, right) {
            if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
            return collator.compare(left.name, right.name) || compareDirectoryEntries(left, right);
          },
        };
  if (DIRECTORY_COLLATOR_CACHE.size >= MAX_CACHED_DIRECTORY_COLLATORS) {
    const oldestKey = DIRECTORY_COLLATOR_CACHE.keys().next().value;
    if (oldestKey !== undefined) DIRECTORY_COLLATOR_CACHE.delete(oldestKey);
  }
  DIRECTORY_COLLATOR_CACHE.set(localeInput, entry);
  return entry;
}

export function resolveDirectoryOrder(sort: FileExplorerSort): ResolvedDirectoryOrder {
  if (sort.by === "name") return getDirectoryNameOrder(sort.locale);
  if (sort.by === "size") return SIZE_ORDER;
  if (sort.by === "modified") return MODIFIED_ORDER;
  return {
    sort: { by: sort.by },
    compare: compareByModified,
  };
}

function selectDirectorySortComparator(
  entries: readonly FileExplorerEntry[],
  compare: typeof compareDirectoryEntries,
): typeof compareDirectoryEntries {
  if (!canUseSimpleAsciiDefaultSort) return compare;
  const simpleAsciiCompare = SIMPLE_ASCII_COMPARATOR_MAP.get(compare);
  if (!simpleAsciiCompare) return compare;
  for (let i = 0; i < entries.length; i += 1) {
    if (NON_SIMPLE_ASCII.test(entries[i]!.name)) return compare;
  }
  return simpleAsciiCompare;
}

async function mergeDirectoryRunPair(
  source: readonly FileExplorerEntry[],
  target: FileExplorerEntry[],
  start: number,
  middle: number,
  end: number,
  compare: typeof compareDirectoryEntries,
  nextYield: number,
): Promise<number> {
  if (middle >= end || compare(source[middle - 1]!, source[middle]!) <= 0) {
    for (let index = start; index < end; index++) {
      target[index] = source[index]!;
    }
    if (end >= nextYield) {
      await setImmediate();
      return Math.floor(end / DIRECTORY_SORT_BATCH_SIZE + 1) * DIRECTORY_SORT_BATCH_SIZE;
    }
    return nextYield;
  }
  let left = start;
  let right = middle;
  let index = start;
  while (left < middle && right < end) {
    // Equal entries retain enumeration order, as in the small stable Array.sort path.
    target[index] =
      compare(source[left]!, source[right]!) <= 0 ? source[left++]! : source[right++]!;
    index += 1;
    if (index === nextYield) {
      nextYield += DIRECTORY_SORT_BATCH_SIZE;
      await setImmediate();
    }
  }
  while (left < middle) {
    target[index] = source[left++]!;
    index += 1;
    if (index === nextYield) {
      nextYield += DIRECTORY_SORT_BATCH_SIZE;
      await setImmediate();
    }
  }
  while (right < end) {
    target[index] = source[right++]!;
    index += 1;
    if (index === nextYield) {
      nextYield += DIRECTORY_SORT_BATCH_SIZE;
      await setImmediate();
    }
  }
  return nextYield;
}

export async function sortDirectoryEntries(
  entries: FileExplorerEntry[],
  compare: typeof compareDirectoryEntries,
): Promise<FileExplorerEntry[]> {
  const length = entries.length;
  if (length <= 1) return entries;

  const activeCompare = selectDirectorySortComparator(entries, compare);
  if (length <= DIRECTORY_SORT_BATCH_SIZE) return entries.sort(activeCompare);

  for (let start = 0; start < length; start += DIRECTORY_SORT_BATCH_SIZE) {
    const end = Math.min(start + DIRECTORY_SORT_BATCH_SIZE, length);
    const run = entries.slice(start, end).sort(activeCompare);
    for (let index = 0; index < run.length; index++) entries[start + index] = run[index]!;
    await setImmediate();
  }

  let source = entries;
  const targetBuffer: FileExplorerEntry[] = [];
  targetBuffer.length = length;
  let target = targetBuffer;
  for (let size = DIRECTORY_SORT_BATCH_SIZE; size < length; size *= 2) {
    let nextYield = DIRECTORY_SORT_BATCH_SIZE;
    for (let start = 0; start < length; start += size * 2) {
      const middle = Math.min(start + size, length);
      const end = Math.min(start + size * 2, length);
      nextYield = await mergeDirectoryRunPair(
        source,
        target,
        start,
        middle,
        end,
        activeCompare,
        nextYield,
      );
    }
    [source, target] = [target, source];
  }
  return source;
}

export async function readExplorerFile({
  root,
  relativePath,
}: ReadFileParams): Promise<FileExplorerFile> {
  const file = await readExplorerFileBytes({ root, relativePath });

  if (file.kind === "image") {
    return {
      path: file.path,
      kind: file.kind,
      encoding: "base64",
      content: Buffer.from(file.bytes).toString("base64"),
      mimeType: file.mimeType,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
    };
  }

  if (file.kind === "binary") {
    return {
      path: file.path,
      kind: file.kind,
      encoding: "none",
      mimeType: file.mimeType,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
    };
  }

  return {
    path: file.path,
    kind: file.kind,
    encoding: "utf-8",
    content: Buffer.from(file.bytes).toString("utf-8"),
    mimeType: file.mimeType,
    size: file.size,
    modifiedAt: file.modifiedAt,
    revision: file.revision,
  };
}

export async function readExplorerFileBytes({
  root,
  relativePath,
}: ReadFileParams): Promise<FileExplorerFileBytes> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat({ bigint: true });

    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }

    const ext = path.extname(filePath.resolvedPath).toLowerCase();
    const basePayload = {
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      size: Number(stats.size),
      modifiedAt: stats.mtime.toISOString(),
      revision: fileRevision(stats),
    };

    const buffer = await handle.readFile();
    if (ext in IMAGE_MIME_TYPES) {
      return {
        ...basePayload,
        kind: "image",
        encoding: "binary",
        bytes: buffer,
        mimeType: IMAGE_MIME_TYPES[ext],
      };
    }

    if (ext in BINARY_MIME_TYPES || isLikelyBinary(buffer) || !isValidUtf8(buffer)) {
      return {
        ...basePayload,
        kind: "binary",
        encoding: "binary",
        bytes: buffer,
        mimeType: BINARY_MIME_TYPES[ext] ?? "application/octet-stream",
      };
    }

    return {
      ...basePayload,
      kind: "text",
      encoding: "utf-8",
      bytes: buffer,
      mimeType: textMimeTypeForExtension(ext),
    };
  } finally {
    await handle.close();
  }
}

const MAX_INLINE_PREFETCH_BYTES = 4 * 1024 * 1024;

export async function streamExplorerFile(
  { root, relativePath }: ReadFileParams,
  consume: (file: FileExplorerFileStream) => Promise<void>,
): Promise<void> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }

    const advertisedSize = Number(stats.size);
    const advertisedRevision = fileRevision(stats);
    const ext = path.extname(filePath.resolvedPath).toLowerCase();
    const isImage = ext in IMAGE_MIME_TYPES;
    const knownBinary = isImage || ext in BINARY_MIME_TYPES;
    const classification = knownBinary
      ? { isBinary: true, prefetchedChunks: [] as Uint8Array[], nextPosition: 0 }
      : await classifyAndPrefetchFileHandle(handle, advertisedSize);
    const isBinary = classification.isBinary;
    let kind: ExplorerFileKind = "text";
    let mimeType = textMimeTypeForExtension(ext);
    if (isImage) {
      kind = "image";
      mimeType = IMAGE_MIME_TYPES[ext];
    } else if (isBinary) {
      kind = "binary";
      mimeType = BINARY_MIME_TYPES[ext] ?? "application/octet-stream";
    }

    await consume({
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      kind,
      encoding: isBinary ? "binary" : "utf-8",
      mimeType,
      size: advertisedSize,
      modifiedAt: stats.mtime.toISOString(),
      revision: advertisedRevision,
      chunks: readFileHandleChunks(
        handle,
        advertisedSize,
        advertisedRevision,
        classification.prefetchedChunks,
        classification.nextPosition,
      ),
    });
  } finally {
    await handle.close();
  }
}

function classificationResult(
  isBinary: boolean,
  cacheEnabled: boolean,
  prefetchedChunks: Uint8Array[],
  position: number,
): { isBinary: boolean; prefetchedChunks: Uint8Array[]; nextPosition: number } {
  return {
    isBinary,
    prefetchedChunks: cacheEnabled ? prefetchedChunks : [],
    nextPosition: cacheEnabled ? position : 0,
  };
}

async function classifyAndPrefetchFileHandle(
  handle: FileHandle,
  advertisedSize: number,
): Promise<{ isBinary: boolean; prefetchedChunks: Uint8Array[]; nextPosition: number }> {
  if (advertisedSize === 0) {
    return classificationResult(false, false, [], 0);
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cacheEnabled = advertisedSize <= MAX_INLINE_PREFETCH_BYTES;
  const prefetchedChunks: Uint8Array[] = [];
  let position = 0;
  let suspiciousBytes = 0;
  while (position < advertisedSize) {
    const block = Buffer.allocUnsafe(
      Math.min(FILE_EXPLORER_STREAM_CHUNK_BYTES, advertisedSize - position),
    );
    const { bytesRead } = await handle.read(block, 0, block.byteLength, position);
    if (bytesRead === 0) {
      throw new Error("File changed during transfer");
    }
    const bytes = block.subarray(0, bytesRead);
    if (cacheEnabled) prefetchedChunks.push(bytes);
    position += bytesRead;
    for (const byte of bytes) {
      if (byte === 0) {
        return classificationResult(true, cacheEnabled, prefetchedChunks, position);
      }
      const isControl = byte < 32 && byte !== 9 && byte !== 10 && byte !== 13;
      if (isControl || byte === 127) suspiciousBytes += 1;
    }
    try {
      decoder.decode(bytes, { stream: true });
    } catch {
      return classificationResult(true, cacheEnabled, prefetchedChunks, position);
    }
  }

  try {
    decoder.decode();
  } catch {
    return classificationResult(true, cacheEnabled, prefetchedChunks, position);
  }
  return classificationResult(
    suspiciousBytes / advertisedSize > 0.3,
    cacheEnabled,
    prefetchedChunks,
    position,
  );
}

async function* readFileHandleChunks(
  handle: FileHandle,
  advertisedSize: number,
  advertisedRevision: string,
  prefetchedChunks: readonly Uint8Array[],
  startPosition: number,
): AsyncIterable<Uint8Array> {
  for (let i = 0; i < prefetchedChunks.length; i += 1) {
    yield prefetchedChunks[i]!;
  }
  let position = startPosition;
  while (position < advertisedSize) {
    const chunk = Buffer.allocUnsafe(
      Math.min(FILE_EXPLORER_STREAM_CHUNK_BYTES, advertisedSize - position),
    );
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) {
      throw new Error("File changed during transfer");
    }
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }

  const finalStats = await handle.stat({ bigint: true });
  if (fileRevision(finalStats) !== advertisedRevision) {
    throw new Error("File changed during transfer");
  }
}

export async function getExplorerFileVersion({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerFileVersion> {
  const cwd = expandUserPath(root);
  try {
    const filePath = await resolveScopedPath({ root, relativePath });
    const handle = await openFileForRead(filePath.resolvedPath);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        return { status: "error", cwd, path: relativePath, error: "Requested path is not a file" };
      }
      const type = await sniffFileType(handle, path.extname(filePath.resolvedPath).toLowerCase());
      return {
        status: "ready",
        cwd,
        path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
        size: Number(stats.size),
        modifiedAt: stats.mtime.toISOString(),
        revision: fileRevision(stats),
        kind: type.kind,
        mimeType: type.mimeType,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "missing", cwd, path: relativePath };
    }
    return {
      status: "error",
      cwd,
      path: relativePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resolveExplorerFilePath({
  root,
  relativePath,
}: ReadFileParams): Promise<string> {
  return (await resolveScopedPath({ root, relativePath })).resolvedPath;
}

export async function writeExplorerFile({
  root,
  relativePath,
  content,
  contentEncoding = "utf-8",
  expectedModifiedAt,
  expectedRevision,
}: WriteFileParams): Promise<ExplorerFileWriteResult> {
  const encoded = Buffer.from(content, contentEncoding === "base64" ? "base64" : "utf8");
  if (encoded.byteLength > MAX_EDITABLE_FILE_BYTES) {
    return { status: "error", error: "File is too large to edit" };
  }

  let filePath: ScopedPath;
  let currentMode = 0o600;
  try {
    filePath = await resolveScopedPath({ root, relativePath });
    const handle = await openFileForRead(filePath.resolvedPath);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        return { status: "error", error: "Requested path is not a file" };
      }
      if (stats.size > BigInt(MAX_EDITABLE_FILE_BYTES)) {
        return { status: "error", error: "File is too large to edit" };
      }
      if (contentEncoding === "utf-8") {
        const current = await handle.readFile();
        if (isLikelyBinary(current) || !isValidUtf8(current)) {
          return { status: "error", error: "Binary files cannot be edited" };
        }
      }
      currentMode = Number(stats.mode);
      const modifiedAt = stats.mtime.toISOString();
      if (!matchesExpectedRevision(stats, expectedModifiedAt, expectedRevision)) {
        return {
          status: "conflict",
          version: {
            status: "ready",
            cwd: expandUserPath(root),
            path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
            size: Number(stats.size),
            modifiedAt,
            revision: fileRevision(stats),
          },
        };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingEntryError(error)) {
      return {
        status: "conflict",
        version: { status: "missing", cwd: expandUserPath(root), path: relativePath },
      };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }

  const temporaryPath = path.join(
    path.dirname(filePath.resolvedPath),
    `.paseo-${randomUUID()}.tmp`,
  );
  let temporaryHandle: FileHandle | null = null;
  try {
    temporaryHandle = await fs.open(temporaryPath, "wx", currentMode);
    if (process.platform !== "win32") {
      await temporaryHandle.chmod(currentMode & 0o7777);
    }
    await temporaryHandle.writeFile(encoded);
    await temporaryHandle.sync();
    await temporaryHandle.close();
    temporaryHandle = null;
    const latestStats = await fs.stat(filePath.resolvedPath, { bigint: true });
    if (!matchesExpectedRevision(latestStats, expectedModifiedAt, expectedRevision)) {
      return {
        status: "conflict",
        version: {
          status: "ready",
          cwd: expandUserPath(root),
          path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
          size: Number(latestStats.size),
          modifiedAt: latestStats.mtime.toISOString(),
          revision: fileRevision(latestStats),
        },
      };
    }
    await fs.rename(temporaryPath, filePath.resolvedPath);
    const stats = await fs.stat(filePath.resolvedPath, { bigint: true });
    return {
      status: "written",
      modifiedAt: stats.mtime.toISOString(),
      size: Number(stats.size),
      revision: fileRevision(stats),
    };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    await temporaryHandle?.close().catch(() => undefined);
    await fs.unlink(temporaryPath).catch(() => undefined);
  }
}

export async function getDownloadableFileInfo({ root, relativePath }: ReadFileParams): Promise<{
  path: string;
  absolutePath: string;
  fileName: string;
  mimeType: string;
  size: number;
}> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat();

    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }

    const { mimeType } = await sniffFileType(
      handle,
      path.extname(filePath.resolvedPath).toLowerCase(),
    );

    return {
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      absolutePath: filePath.resolvedPath,
      fileName: path.basename(filePath.requestedPath),
      mimeType,
      size: stats.size,
    };
  } finally {
    await handle.close();
  }
}

export interface ExplorerCreateEntryParams {
  root: string;
  parentPath: string;
  name: string;
  kind: ExplorerEntryKind;
}

export interface ExplorerRenameEntryParams {
  root: string;
  relativePath: string;
  name: string;
}

export type ExplorerEntryMutationResult =
  | { status: "ok"; path: string }
  | { status: "error"; error: string };

export async function createExplorerEntry({
  root,
  parentPath,
  name,
  kind,
}: ExplorerCreateEntryParams): Promise<ExplorerEntryMutationResult> {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName === "." || trimmedName === "..") {
    return { status: "error", error: "Invalid name" };
  }
  if (trimmedName.includes("/") || trimmedName.includes("\\")) {
    return { status: "error", error: "Name cannot contain path separators" };
  }

  try {
    const parent = await resolveScopedPath({ root, relativePath: parentPath });
    const parentStats = await fs.stat(parent.resolvedPath);
    if (!parentStats.isDirectory()) {
      return { status: "error", error: "Parent path is not a directory" };
    }
    const targetPath = path.join(parent.resolvedPath, trimmedName);
    if (kind === "directory") {
      await fs.mkdir(targetPath);
    } else {
      const handle = await fs.open(targetPath, "wx", 0o644);
      await handle.close();
    }
    return {
      status: "ok",
      path: normalizeRelativePath({
        root,
        targetPath: path.join(parent.requestedPath, trimmedName),
      }),
    };
  } catch (error) {
    if (isEntryExistsError(error)) {
      return { status: "error", error: `"${trimmedName}" already exists` };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function duplicateExplorerEntry({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerEntryMutationResult> {
  try {
    const source = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (source.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot duplicate the workspace root" };
    }

    const stats = await fs.lstat(source.requestedPath);
    const sourceName = path.basename(source.requestedPath);
    const extension = stats.isDirectory() ? "" : path.extname(sourceName);
    const baseName = extension ? sourceName.slice(0, -extension.length) : sourceName;
    let targetPath = "";
    for (let copyNumber = 1; ; copyNumber += 1) {
      const suffix = copyNumber === 1 ? " copy" : ` copy ${copyNumber}`;
      targetPath = path.join(
        path.dirname(source.requestedPath),
        `${baseName}${suffix}${extension}`,
      );
      try {
        await fs.lstat(targetPath);
      } catch (error) {
        if (isMissingEntryError(error)) {
          break;
        }
        throw error;
      }
    }

    await fs.cp(source.requestedPath, targetPath, {
      recursive: stats.isDirectory(),
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    return { status: "ok", path: normalizeRelativePath({ root, targetPath }) };
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function renameExplorerEntry({
  root,
  relativePath,
  name,
}: ExplorerRenameEntryParams): Promise<ExplorerEntryMutationResult> {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName === "." || trimmedName === "..") {
    return { status: "error", error: "Invalid name" };
  }
  if (trimmedName.includes("/") || trimmedName.includes("\\")) {
    return { status: "error", error: "Name cannot contain path separators" };
  }

  try {
    const source = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (source.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot rename the workspace root" };
    }

    const targetPath = path.join(path.dirname(source.requestedPath), trimmedName);
    const sourceStats = await fs.lstat(source.requestedPath);
    const targetStats = await fs.lstat(targetPath).catch((error: unknown) => {
      if (isMissingEntryError(error)) {
        return null;
      }
      throw error;
    });
    if (targetStats) {
      if (!(await isCaseOnlyRename(source, targetPath, sourceStats, targetStats))) {
        return { status: "error", error: `"${trimmedName}" already exists` };
      }
    }

    const sourcePath = normalizeRelativePath({ root, targetPath: source.requestedPath });
    const renamedPath = normalizeRelativePath({ root, targetPath });
    if (sourcePath === renamedPath) {
      return { status: "ok", path: renamedPath };
    }
    const repository = await runGitCommand(["rev-parse", "--is-inside-work-tree"], {
      cwd: realRoot,
      acceptExitCodes: [0, 128],
    });
    const tracked =
      repository.exitCode === 0
        ? await runGitCommand(["ls-files", "-z", "--", `:(literal)${sourcePath}`], {
            cwd: realRoot,
            // Inherited literal mode disables the :(literal) pathspec magic.
            envOverlay: { GIT_LITERAL_PATHSPECS: undefined },
          })
        : null;
    if (tracked?.stdout) {
      await runGitCommand(["mv", "--", sourcePath, renamedPath], { cwd: realRoot });
    } else {
      await fs.rename(source.requestedPath, targetPath);
    }
    return { status: "ok", path: renamedPath };
  } catch (error) {
    if (isEntryExistsError(error)) {
      return { status: "error", error: `"${trimmedName}" already exists` };
    }
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function deleteExplorerEntry({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerEntryMutationResult> {
  try {
    const scoped = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (scoped.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot delete the workspace root" };
    }
    // Remove the requested path, not the realpath: deleting a symlink must
    // remove the link, never its target. lstat keeps the same guarantee.
    const stats = await fs.lstat(scoped.requestedPath);
    await fs.rm(scoped.requestedPath, {
      recursive: stats.isDirectory(),
      force: false,
    });
    return {
      status: "ok",
      path: normalizeRelativePath({ root, targetPath: scoped.requestedPath }),
    };
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

function isEntryExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EEXIST"
  );
}

async function isCaseOnlyRename(
  source: ScopedPath,
  targetPath: string,
  sourceStats: Stats,
  targetStats: Stats,
): Promise<boolean> {
  const hasStableFileIds =
    sourceStats.dev !== 0 ||
    sourceStats.ino !== 0 ||
    targetStats.dev !== 0 ||
    targetStats.ino !== 0;
  const isSameEntry = hasStableFileIds
    ? targetStats.dev === sourceStats.dev && targetStats.ino === sourceStats.ino
    : !sourceStats.isSymbolicLink() &&
      !targetStats.isSymbolicLink() &&
      (await fs.realpath(targetPath)) === source.resolvedPath;
  return isSameEntry && source.requestedPath.toLowerCase() === targetPath.toLowerCase();
}

async function resolveScopedPath({
  root,
  relativePath = ".",
}: ScopedPathParams): Promise<ScopedPath> {
  const workspacePath = expandUserPath(root);
  const requestedPath = resolvePathFromBase(workspacePath, relativePath);
  assertWithinWorkspace(workspacePath, requestedPath);
  const [canonicalRoot, requestedResult] = await Promise.all([
    fs.realpath(workspacePath),
    fs.realpath(requestedPath).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ]);
  if (!requestedResult.ok) {
    if (isMissingEntryError(requestedResult.error)) {
      return { requestedPath, resolvedPath: requestedPath, canonicalRoot };
    }
    throw requestedResult.error;
  }
  assertWithinWorkspace(canonicalRoot, requestedResult.value);
  return { requestedPath, resolvedPath: requestedResult.value, canonicalRoot };
}

function assertWithinWorkspace(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  const isOutsideWorkspace =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (isOutsideWorkspace) throw new Error(ACCESS_OUTSIDE_WORKSPACE_MESSAGE);
}

async function openFileForRead(filePath: string): Promise<FileHandle> {
  return fs.open(filePath, READ_FILE_OPEN_FLAGS);
}

function isMissingEntryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function isEntryPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

function isOutsideWorkspaceError(error: unknown): boolean {
  return error instanceof Error && error.message === ACCESS_OUTSIDE_WORKSPACE_MESSAGE;
}

function normalizeRelativePath({ root, targetPath }: { root: string; targetPath: string }): string {
  const normalizedRoot = expandUserPath(root);
  const normalizedTarget = expandUserPath(targetPath);
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

function textMimeTypeForExtension(ext: string): string {
  return TEXT_MIME_TYPES[ext] ?? DEFAULT_TEXT_MIME_TYPE;
}

function isLikelyBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return false;
  }

  let suspicious = 0;
  for (let idx = 0; idx < buffer.length; idx += 1) {
    const byte = buffer[idx];
    if (byte === 0) {
      return true;
    }

    const isControl =
      byte < 32 &&
      byte !== 9 && // tab
      byte !== 10 && // newline
      byte !== 13; // carriage return

    if (isControl || byte === 127) {
      suspicious += 1;
    }
  }

  return suspicious / buffer.length > 0.3;
}

/** Classifies a file from its extension and first bytes, without reading the rest of it. */
async function sniffFileType(
  handle: FileHandle,
  ext: string,
): Promise<{ kind: ExplorerFileKind; mimeType: string }> {
  if (ext in IMAGE_MIME_TYPES) return { kind: "image", mimeType: IMAGE_MIME_TYPES[ext] };
  const binary = {
    kind: "binary" as const,
    mimeType: BINARY_MIME_TYPES[ext] ?? "application/octet-stream",
  };
  if (ext in BINARY_MIME_TYPES) return binary;
  const sample = Buffer.alloc(FILE_TYPE_SAMPLE_BYTES);
  const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
  const chunk = sample.subarray(0, bytesRead);
  if (isLikelyBinary(chunk) || !isValidUtf8Prefix(chunk)) return binary;
  return { kind: "text", mimeType: textMimeTypeForExtension(ext) };
}

/** A sample can end inside a multi-byte character, so only a complete invalid sequence fails. */
function isValidUtf8Prefix(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer, { stream: true });
    return true;
  } catch {
    return false;
  }
}

function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}
