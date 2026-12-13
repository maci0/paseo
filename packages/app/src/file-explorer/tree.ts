import type { ExplorerDirectory, ExplorerEntry } from "@/stores/session-store";
import type { SortOption } from "@/stores/panel-store/state";
import { DIRECTORY_LISTING_INVALIDATED, type DirectoryListingResult } from "./directory-listings";
import { filterVisibleExplorerEntries, isHiddenExplorerPath } from "./visibility";
import { parentExplorerPath } from "@/utils/explorer-paths";

export const MAX_AUTO_EXPANDED_DIRECTORY_DEPTH = 5;
const EXPLORER_NAME_COLLATOR = new Intl.Collator();
export const EXPLORER_NAME_SORT_LOCALE = EXPLORER_NAME_COLLATOR.resolvedOptions().locale;
const compareCollatedNames = EXPLORER_NAME_COLLATOR.compare;
const RESOLVED_NAME_COLLATION = EXPLORER_NAME_COLLATOR.resolvedOptions();
const CAN_USE_ASCII_NAME_FAST_PATH =
  (RESOLVED_NAME_COLLATION.locale === "en" ||
    RESOLVED_NAME_COLLATION.locale.startsWith("en-") ||
    RESOLVED_NAME_COLLATION.locale === "und") &&
  RESOLVED_NAME_COLLATION.usage === "sort" &&
  RESOLVED_NAME_COLLATION.sensitivity === "variant" &&
  !RESOLVED_NAME_COLLATION.ignorePunctuation &&
  !RESOLVED_NAME_COLLATION.numeric &&
  RESOLVED_NAME_COLLATION.collation === "default";
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/;
const ASCII_PRIMARY = new Uint8Array(128);
const ASCII_TERTIARY = new Uint8Array(128);
let ASCII_RADIX_BUCKETS = 1;

if (CAN_USE_ASCII_NAME_FAST_PATH) {
  const printableAscii: string[] = [];
  for (let code = 32; code <= 126; code++) {
    printableAscii.push(String.fromCharCode(code));
  }
  printableAscii.sort(compareCollatedNames);
  let primary = 1;
  let tertiary = 1;
  for (let index = 0; index < printableAscii.length; index++) {
    const ch = printableAscii[index]!;
    if (index > 0) {
      const prev = printableAscii[index - 1]!;
      // Two ASCII characters share a primary weight iff appending a larger/smaller suffix flips their order.
      if (compareCollatedNames(`${prev}z`, `${ch}a`) > 0) {
        tertiary++;
      } else {
        primary++;
        tertiary = 1;
      }
    }
    const code = ch.charCodeAt(0);
    ASCII_PRIMARY[code] = primary;
    ASCII_TERTIARY[code] = tertiary;
  }
  ASCII_RADIX_BUCKETS = primary + 1;
}

function compareExplorerNames(left: string, right: string): number {
  if (left === right) return 0;
  if (CAN_USE_ASCII_NAME_FAST_PATH) {
    const leftCode = left.charCodeAt(0);
    const rightCode = right.charCodeAt(0);
    if (leftCode !== rightCode && leftCode < 128 && rightCode < 128) {
      const leftPrimary = ASCII_PRIMARY[leftCode]!;
      const rightPrimary = ASCII_PRIMARY[rightCode]!;
      if (leftPrimary !== 0 && rightPrimary !== 0 && leftPrimary !== rightPrimary) {
        return leftPrimary - rightPrimary;
      }
    }
  }
  return compareCollatedNames(left, right);
}

function compareAsciiNames(left: string, right: string, startDepth: number): number {
  const leftLen = left.length;
  const rightLen = right.length;
  const minLen = leftLen < rightLen ? leftLen : rightLen;
  for (let i = startDepth; i < minLen; i++) {
    const leftPrimary = ASCII_PRIMARY[left.charCodeAt(i)]!;
    const rightPrimary = ASCII_PRIMARY[right.charCodeAt(i)]!;
    if (leftPrimary !== rightPrimary) return leftPrimary - rightPrimary;
  }
  if (leftLen !== rightLen) return leftLen - rightLen;
  for (let i = 0; i < leftLen; i++) {
    const leftTertiary = ASCII_TERTIARY[left.charCodeAt(i)]!;
    const rightTertiary = ASCII_TERTIARY[right.charCodeAt(i)]!;
    if (leftTertiary !== rightTertiary) return leftTertiary - rightTertiary;
  }
  return 0;
}

function compareAsciiTertiary(left: ExplorerEntry, right: ExplorerEntry): number {
  const leftName = left.name;
  const rightName = right.name;
  const length = leftName.length;
  for (let i = 0; i < length; i++) {
    const leftTertiary = ASCII_TERTIARY[leftName.charCodeAt(i)]!;
    const rightTertiary = ASCII_TERTIARY[rightName.charCodeAt(i)]!;
    if (leftTertiary !== rightTertiary) return leftTertiary - rightTertiary;
  }
  return 0;
}

const MAX_CACHED_DIRECTORY_ROWS = 2048;

export interface ExplorerTreeRow {
  entry: ExplorerEntry;
  depth: number;
}

const directoryRows = new WeakMap<
  ExplorerEntry[],
  { depth: number; sortOption: SortOption; showHiddenFiles: boolean; rows: DirectoryRows }
>();

interface DirectoryRows {
  entries: ExplorerEntry[];
  at(index: number): ExplorerTreeRow;
}

interface IndexExplorerTreeInput {
  directories: ReadonlyMap<string, ExplorerDirectory>;
  expandedPaths: ReadonlySet<string>;
  sortOption: SortOption;
  showHiddenFiles: boolean;
}

type RestoredExpandedPaths = string[] | typeof DIRECTORY_LISTING_INVALIDATED;

interface RestoreExpandedDirectoriesInput {
  rootDirectory: ExplorerDirectory;
  persistedExpandedPaths: ReadonlySet<string>;
  showHiddenFiles: boolean;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
}

interface ShowHiddenFilesAndRestoreExpandedDirectoriesInput extends Omit<
  RestoreExpandedDirectoriesInput,
  "showHiddenFiles"
> {
  showHiddenFiles: () => void;
}

interface ReconcileRestoredExpandedPathsInput {
  persistedExpandedPaths: ReadonlySet<string>;
  currentExpandedPaths: ReadonlySet<string>;
  restoredExpandedPaths: RestoredExpandedPaths;
}

interface SetExpandedDirectoryPathInput {
  currentExpandedPaths: readonly string[];
  directoryPath: string;
  expanded: boolean;
}

export interface IndexedExplorerRows {
  length: number;
  at(index: number): ExplorerTreeRow;
  indexOfPath(path: string): number;
}

interface RowRange {
  rows: DirectoryRows;
  start: number;
  end: number;
  offset: number;
}

function rowRangeAt(ranges: readonly RowRange[], index: number, key: "start" | "offset"): RowRange {
  let low = 0;
  let high = ranges.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]![key] <= index) low = middle;
    else high = middle;
  }
  return ranges[low]!;
}

function findNameOrderedEntryByKind(
  entries: readonly ExplorerEntry[],
  path: string,
  name: string,
  start: number,
  end: number,
  expectedKind: ExplorerEntry["kind"],
): number {
  let low = start;
  let high = end;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const entry = entries[middle]!;
    let order = entry.kind === "directory" ? -1 : 1;
    if (entry.kind === expectedKind) order = compareExplorerNames(entry.name, name);
    if (order < 0) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < end; index++) {
    const entry = entries[index]!;
    if (entry.kind !== expectedKind) break;
    if (entry.name !== name && compareExplorerNames(entry.name, name) !== 0) break;
    if (entry.path === path) return index;
  }
  return -1;
}

function findNameOrderedEntry(
  entries: readonly ExplorerEntry[],
  path: string,
  start: number,
  end: number,
  kind?: ExplorerEntry["kind"],
): number {
  if (start >= end) return -1;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (kind) {
    if (kind === "directory" && entries[start]!.kind !== "directory") return -1;
    if (kind === "file" && entries[end - 1]!.kind !== "file") return -1;
    return findNameOrderedEntryByKind(entries, path, name, start, end, kind);
  }
  if (entries[start]!.kind === "directory") {
    const found = findNameOrderedEntryByKind(entries, path, name, start, end, "directory");
    if (found >= 0) return found;
  }
  if (entries[end - 1]!.kind === "file") {
    return findNameOrderedEntryByKind(entries, path, name, start, end, "file");
  }
  return -1;
}

function directoryHasEntry(
  directory: ExplorerDirectory,
  path: string,
  kind?: ExplorerEntry["kind"],
): boolean {
  const { entries, sort } = directory;
  if (
    sort?.by === "name" &&
    sort.locale === EXPLORER_NAME_SORT_LOCALE &&
    findNameOrderedEntry(entries, path, 0, entries.length, kind) >= 0
  )
    return true;
  return entries.some((entry) => entry.path === path && (!kind || entry.kind === kind));
}

function findSparseFolderPositions(
  entries: readonly ExplorerEntry[],
  paths: ReadonlySet<string>,
  restored?: ReadonlySet<string>,
): number[] | null {
  if (paths.size > 16) return null;
  const positions: number[] = [];
  for (const path of paths) {
    if (path === "." || restored?.has(path)) continue;
    const index = findNameOrderedEntry(entries, path, 0, entries.length, "directory");
    // Fall back when a legacy path differs from the name used as its sort key.
    if (index < 0) return null;
    positions.push(index);
  }
  return positions.sort((left, right) => left - right);
}

const folderPositions = new WeakMap<DirectoryRows, ReadonlyMap<string, number>>();

function expandedChildPositions(
  rows: DirectoryRows,
  expandedPaths: ReadonlySet<string>,
  nameOrdered: boolean,
): number[] {
  if (
    rows.entries.length === 0 ||
    expandedPaths.size === 0 ||
    (expandedPaths.size === 1 && expandedPaths.has("."))
  )
    return [];
  let positions = folderPositions.get(rows);
  if (!positions && nameOrdered) {
    const found = findSparseFolderPositions(rows.entries, expandedPaths);
    if (found) return found;
  }
  if (!positions) {
    const folders = new Map<string, number>();
    const entries = rows.entries;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      if (entry.kind !== "directory") break;
      folders.set(entry.path, index);
    }
    folderPositions.set(rows, folders);
    positions = folders;
  }
  const expanded: number[] = [];
  if (positions.size <= expandedPaths.size) {
    for (const [path, position] of positions) {
      if (expandedPaths.has(path)) expanded.push(position);
    }
  } else {
    for (const path of expandedPaths) {
      const position = positions.get(path);
      if (position !== undefined) expanded.push(position);
    }
    expanded.sort((left, right) => left - right);
  }
  return expanded;
}

export function indexExplorerTree({
  directories,
  expandedPaths,
  sortOption,
  showHiddenFiles,
}: IndexExplorerTreeInput): IndexedExplorerRows {
  const ranges: RowRange[] = [];
  const rangesByDirectory = new Map<string, RowRange[]>();
  let length = 0;
  const root = directories.get(".");
  const pending = root ? [frame(root, 0)] : [];
  while (pending.length > 0) {
    const current = pending[pending.length - 1]!;
    const position = current.expanded[current.cursor++];
    const end = position === undefined ? current.rows.entries.length : position + 1;
    if (current.start < end) {
      const range = {
        rows: current.rows,
        start: current.start,
        end,
        offset: length,
      };
      ranges.push(range);
      current.directoryRanges.push(range);
      length += end - current.start;
    }
    current.start = end;
    if (position === undefined) {
      pending.pop();
      continue;
    }
    const child = directories.get(current.rows.entries[position]!.path);
    if (child) pending.push(frame(child, current.depth + 1));
  }

  return {
    length,
    at(index) {
      const range = rowRangeAt(ranges, index, "offset");
      return range.rows.at(range.start + index - range.offset);
    },
    indexOfPath(path) {
      const hits = rangesByDirectory.get(parentExplorerPath(path));
      const entries = hits?.[0]?.rows.entries;
      if (entries && hits) {
        const index =
          sortOption === "name"
            ? findNameOrderedEntry(entries, path, 0, entries.length)
            : entries.findIndex((entry) => entry.path === path);
        if (index >= 0) {
          const range = rowRangeAt(hits, index, "start");
          return range.offset + index - range.start;
        }
      }
      for (const range of ranges) {
        for (let index = range.start; index < range.end; index++) {
          if (range.rows.entries[index]!.path === path) return range.offset + index - range.start;
        }
      }
      return -1;
    },
  };

  function frame(directory: ExplorerDirectory, depth: number) {
    const rows = rowsForDirectory(directory, depth, sortOption, showHiddenFiles);
    const directoryRanges: RowRange[] = [];
    if (!rangesByDirectory.has(directory.path))
      rangesByDirectory.set(directory.path, directoryRanges);
    return {
      rows,
      directoryRanges,
      depth,
      expanded: expandedChildPositions(rows, expandedPaths, sortOption === "name"),
      cursor: 0,
      start: 0,
    };
  }
}

function restoreCandidates(
  directory: ExplorerDirectory,
  persisted: ReadonlySet<string>,
  restored: ReadonlySet<string>,
): readonly ExplorerEntry[] {
  const { entries, sort } = directory;
  if (sort?.by !== "name" || sort.locale !== EXPLORER_NAME_SORT_LOCALE) return entries;
  const positions = findSparseFolderPositions(entries, persisted, restored);
  return positions?.map((index) => entries[index]!) ?? entries;
}

export async function restoreExpandedDirectories({
  rootDirectory,
  persistedExpandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
}: RestoreExpandedDirectoriesInput): Promise<RestoredExpandedPaths> {
  const restoredPaths = ["."];
  let remaining = persistedExpandedPaths.size - Number(persistedExpandedPaths.has("."));
  if (remaining === 0) return restoredPaths;
  const restoredPathSet = new Set(restoredPaths);
  let parentDirectories = [rootDirectory];

  for (let depth = 1; remaining > 0 && depth <= MAX_AUTO_EXPANDED_DIRECTORY_DEPTH; depth += 1) {
    const pathsToRequest: string[] = [];
    scanParents: for (const directory of parentDirectories) {
      for (const entry of restoreCandidates(directory, persistedExpandedPaths, restoredPathSet)) {
        const isPersistedExpandedDirectory =
          entry.kind === "directory" &&
          persistedExpandedPaths.has(entry.path) &&
          (showHiddenFiles || !entry.name.startsWith("."));
        if (!isPersistedExpandedDirectory || restoredPathSet.has(entry.path)) continue;
        pathsToRequest.push(entry.path);
        restoredPathSet.add(entry.path);
        remaining -= 1;
        if (remaining === 0) break scanParents;
      }
    }
    if (pathsToRequest.length === 0) {
      break;
    }

    const requestedDirectories = await Promise.all(
      pathsToRequest.map((path) => requestDirectoryListing(path)),
    );
    if (requestedDirectories.includes(DIRECTORY_LISTING_INVALIDATED))
      return DIRECTORY_LISTING_INVALIDATED;
    parentDirectories = [];
    for (const directory of requestedDirectories) {
      if (!directory || directory === DIRECTORY_LISTING_INVALIDATED) {
        continue;
      }
      restoredPaths.push(directory.path);
      parentDirectories.push(directory);
    }
  }

  return restoredPaths;
}

export function showHiddenFilesAndRestoreExpandedDirectories({
  rootDirectory,
  persistedExpandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
}: ShowHiddenFilesAndRestoreExpandedDirectoriesInput): Promise<RestoredExpandedPaths> {
  showHiddenFiles();
  return restoreExpandedDirectories({
    rootDirectory,
    persistedExpandedPaths,
    showHiddenFiles: true,
    requestDirectoryListing,
  });
}

export function reconcileRestoredExpandedPaths({
  persistedExpandedPaths,
  currentExpandedPaths,
  restoredExpandedPaths,
}: ReconcileRestoredExpandedPathsInput): string[] {
  if (restoredExpandedPaths === DIRECTORY_LISTING_INVALIDATED)
    return Array.from(currentExpandedPaths);
  const reconciledPaths = new Set(restoredExpandedPaths);

  for (const path of persistedExpandedPaths) {
    if (!currentExpandedPaths.has(path)) {
      reconciledPaths.delete(path);
    }
  }
  for (const path of currentExpandedPaths) {
    if (!persistedExpandedPaths.has(path)) {
      reconciledPaths.add(path);
    }
  }

  return Array.from(reconciledPaths);
}

export function setExpandedDirectoryPath({
  currentExpandedPaths,
  directoryPath,
  expanded,
}: SetExpandedDirectoryPathInput): string[] {
  const nextPaths = new Set(currentExpandedPaths);
  if (expanded) {
    nextPaths.add(directoryPath);
  } else {
    nextPaths.delete(directoryPath);
  }
  return Array.from(nextPaths);
}

function rowsForDirectory(
  directory: ExplorerDirectory,
  depth: number,
  sortOption: SortOption,
  showHiddenFiles: boolean,
): DirectoryRows {
  const cached = directoryRows.get(directory.entries);
  if (
    cached?.depth === depth &&
    cached.sortOption === sortOption &&
    cached.showHiddenFiles === showHiddenFiles
  ) {
    return cached.rows;
  }
  const visibleEntries =
    directory.hasHiddenEntries === false
      ? directory.entries
      : filterVisibleExplorerEntries(directory.entries, showHiddenFiles);
  const matchesServerOrder =
    directory.sort?.by === sortOption &&
    (sortOption !== "name" || directory.sort.locale === EXPLORER_NAME_SORT_LOCALE);
  const sortableEntries =
    !matchesServerOrder &&
    visibleEntries === directory.entries &&
    (sortOption !== "modified" || directory.sort !== undefined)
      ? visibleEntries.slice()
      : visibleEntries;
  const entries = matchesServerOrder
    ? visibleEntries
    : sortExplorerEntries(sortableEntries, sortOption, directory.sort !== undefined);
  const visibleRows = new Map<number, ExplorerTreeRow>();
  const rows: DirectoryRows = {
    entries,
    at(index) {
      let row = visibleRows.get(index);
      if (!row) {
        row = { entry: entries[index]!, depth };
        if (visibleRows.size === MAX_CACHED_DIRECTORY_ROWS) {
          visibleRows.delete(visibleRows.keys().next().value!);
        }
        visibleRows.set(index, row);
      }
      return row;
    },
  };
  directoryRows.set(directory.entries, { depth, sortOption, showHiddenFiles, rows });
  return rows;
}

function compareEntriesByName(left: ExplorerEntry, right: ExplorerEntry): number {
  if (left.kind !== right.kind) {
    return left.kind === "directory" ? -1 : 1;
  }
  return compareExplorerNames(left.name, right.name);
}

function compareEntriesBySize(left: ExplorerEntry, right: ExplorerEntry): number {
  if (left.kind !== right.kind) {
    return left.kind === "directory" ? -1 : 1;
  }
  return right.size - left.size;
}

function insertionSortAsciiEntries(
  entries: ExplorerEntry[],
  lo: number,
  hi: number,
  depth: number,
): void {
  for (let i = lo + 1; i < hi; i++) {
    const item = entries[i]!;
    const itemName = item.name;
    let j = i - 1;
    while (j >= lo && compareAsciiNames(entries[j]!.name, itemName, depth) > 0) {
      entries[j + 1] = entries[j]!;
      j--;
    }
    entries[j + 1] = item;
  }
}

function sortPrimaryTiedAsciiEntries(entries: ExplorerEntry[], lo: number, hi: number): void {
  const tied = entries.slice(lo, hi);
  tied.sort(compareAsciiTertiary);
  for (let i = 0; i < tied.length; i++) {
    entries[lo + i] = tied[i]!;
  }
}

function msdRadixSortAsciiEntries(
  entries: ExplorerEntry[],
  lo: number,
  hi: number,
  depth: number,
  aux: ExplorerEntry[],
  buckets: Uint8Array,
  countsStack: Int32Array,
  level: number,
): void {
  while (true) {
    const length = hi - lo;
    if (length <= 1) return;
    if (length <= 32) {
      insertionSortAsciiEntries(entries, lo, hi, depth);
      return;
    }

    const base = level * ASCII_RADIX_BUCKETS;
    if (base + ASCII_RADIX_BUCKETS * 2 > countsStack.length) {
      const grown = new Int32Array(countsStack.length * 2);
      grown.set(countsStack);
      countsStack = grown;
    }
    const countsEnd = base + ASCII_RADIX_BUCKETS;
    countsStack.fill(0, base, countsEnd);

    const firstName = entries[lo]!.name;
    const firstBucket = depth < firstName.length ? ASCII_PRIMARY[firstName.charCodeAt(depth)]! : 0;
    for (let i = lo; i < hi; i++) {
      const name = entries[i]!.name;
      const bucket = depth < name.length ? ASCII_PRIMARY[name.charCodeAt(depth)]! : 0;
      buckets[i - lo] = bucket;
      countsStack[base + bucket]!++;
    }

    if (countsStack[base + firstBucket] === length) {
      if (firstBucket === 0) {
        sortPrimaryTiedAsciiEntries(entries, lo, hi);
        return;
      }
      depth++;
      continue;
    }

    const offBase = countsEnd;
    let sum = 0;
    for (let b = 0; b < ASCII_RADIX_BUCKETS; b++) {
      countsStack[offBase + b] = sum;
      sum += countsStack[base + b]!;
    }

    for (let i = 0; i < length; i++) {
      aux[countsStack[offBase + buckets[i]!]!++] = entries[lo + i]!;
    }

    for (let i = 0; i < length; i++) {
      entries[lo + i] = aux[i]!;
    }

    let start = lo;
    for (let b = 0; b < ASCII_RADIX_BUCKETS; b++) {
      const count = countsStack[base + b]!;
      if (count > 1) {
        if (b === 0) {
          sortPrimaryTiedAsciiEntries(entries, start, start + count);
        } else {
          msdRadixSortAsciiEntries(
            entries,
            start,
            start + count,
            depth + 1,
            aux,
            buckets,
            countsStack,
            level + 2,
          );
        }
      }
      start += count;
    }
    return;
  }
}

function compareMaybeAsciiNames(left: string, right: string): number {
  if (left === right) return 0;
  const leftLen = left.length;
  const rightLen = right.length;
  const minLen = leftLen < rightLen ? leftLen : rightLen;
  let firstTertiaryDiff = 0;
  for (let i = 0; i < minLen; i++) {
    const lc = left.charCodeAt(i);
    const rc = right.charCodeAt(i);
    if (lc === rc) {
      if (lc < 32 || lc > 126) return compareCollatedNames(left, right);
      continue;
    }
    if (lc < 32 || lc > 126 || rc < 32 || rc > 126) return compareCollatedNames(left, right);
    const lp = ASCII_PRIMARY[lc]!;
    const rp = ASCII_PRIMARY[rc]!;
    if (lp !== rp) return lp - rp;
    if (firstTertiaryDiff === 0) {
      firstTertiaryDiff = ASCII_TERTIARY[lc]! - ASCII_TERTIARY[rc]!;
    }
  }
  if (leftLen !== rightLen) {
    const nextCode = leftLen < rightLen ? right.charCodeAt(minLen) : left.charCodeAt(minLen);
    if (nextCode < 32 || nextCode > 126) return compareCollatedNames(left, right);
    return leftLen - rightLen;
  }
  return firstTertiaryDiff;
}

function isAlreadySortedByName(entries: readonly ExplorerEntry[]): boolean {
  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1]!;
    const curr = entries[i]!;
    if (prev.kind !== curr.kind) {
      if (prev.kind === "file") return false;
      continue;
    }
    if (compareMaybeAsciiNames(prev.name, curr.name) > 0) {
      return false;
    }
  }
  return true;
}

function sortAsciiPartition(
  entries: ExplorerEntry[],
  lo: number,
  hi: number,
  aux: ExplorerEntry[],
  buckets: Uint8Array,
  countsStack: Int32Array,
): void {
  if (hi - lo > 1) {
    msdRadixSortAsciiEntries(entries, lo, hi, 0, aux, buckets, countsStack, 0);
  }
}

function mergeSortedByName(
  ascii: readonly ExplorerEntry[],
  unicode: readonly ExplorerEntry[],
): ExplorerEntry[] | null {
  const merged: ExplorerEntry[] = [];
  let ai = 0;
  let ui = 0;
  while (ai < ascii.length && ui < unicode.length) {
    const a = ascii[ai]!;
    const u = unicode[ui]!;
    const cmp = compareEntriesByName(a, u);
    // Bail out on exact collation ties (e.g. invisible ignorable characters) to preserve ES2019 stability.
    if (cmp === 0) return null;
    if (cmp < 0) {
      merged.push(a);
      ai++;
    } else {
      merged.push(u);
      ui++;
    }
  }
  while (ai < ascii.length) merged.push(ascii[ai++]!);
  while (ui < unicode.length) merged.push(unicode[ui++]!);
  return merged;
}

function sortEntriesByName(entries: ExplorerEntry[]): ExplorerEntry[] {
  const length = entries.length;
  if (length <= 1) return entries;
  if (!CAN_USE_ASCII_NAME_FAST_PATH || length < 64) {
    return entries.sort(compareEntriesByName);
  }

  if (isAlreadySortedByName(entries)) {
    return entries;
  }

  const unicodeEntries: ExplorerEntry[] = [];
  let asciiDirCount = 0;
  let sawAsciiFile = false;
  let asciiKindsPartitioned = true;
  const maxSparseUnicode = length >>> 2;

  for (let i = 0; i < length; i++) {
    const entry = entries[i]!;
    if (NON_PRINTABLE_ASCII.test(entry.name)) {
      unicodeEntries.push(entry);
      if (unicodeEntries.length > maxSparseUnicode) {
        return entries.sort(compareEntriesByName);
      }
      continue;
    }
    if (entry.kind === "directory") {
      asciiDirCount++;
      if (sawAsciiFile) asciiKindsPartitioned = false;
    } else {
      sawAsciiFile = true;
    }
  }

  if (unicodeEntries.length === 0) {
    const aux = entries.slice();
    if (!asciiKindsPartitioned) {
      let dirIdx = 0;
      let fileIdx = asciiDirCount;
      for (let i = 0; i < length; i++) {
        const entry = aux[i]!;
        if (entry.kind === "directory") entries[dirIdx++] = entry;
        else entries[fileIdx++] = entry;
      }
    }
    const fileCount = length - asciiDirCount;
    const buckets = new Uint8Array(asciiDirCount > fileCount ? asciiDirCount : fileCount);
    const countsStack = new Int32Array(ASCII_RADIX_BUCKETS * 32);
    sortAsciiPartition(entries, 0, asciiDirCount, aux, buckets, countsStack);
    sortAsciiPartition(entries, asciiDirCount, length, aux, buckets, countsStack);
    return entries;
  }

  const asciiCount = length - unicodeEntries.length;
  const asciiEntries = entries.slice(0, asciiCount);
  let dirIdx = 0;
  let fileIdx = asciiDirCount;
  for (let i = 0; i < length; i++) {
    const entry = entries[i]!;
    if (NON_PRINTABLE_ASCII.test(entry.name)) continue;
    if (entry.kind === "directory") asciiEntries[dirIdx++] = entry;
    else asciiEntries[fileIdx++] = entry;
  }

  const asciiFileCount = asciiCount - asciiDirCount;
  const aux = asciiEntries.slice();
  const buckets = new Uint8Array(asciiDirCount > asciiFileCount ? asciiDirCount : asciiFileCount);
  const countsStack = new Int32Array(ASCII_RADIX_BUCKETS * 32);
  sortAsciiPartition(asciiEntries, 0, asciiDirCount, aux, buckets, countsStack);
  sortAsciiPartition(asciiEntries, asciiDirCount, asciiCount, aux, buckets, countsStack);
  unicodeEntries.sort(compareEntriesByName);

  return mergeSortedByName(asciiEntries, unicodeEntries) ?? entries.sort(compareEntriesByName);
}

function sortExplorerEntries(
  entries: ExplorerEntry[],
  sortOption: SortOption,
  serverOrdered: boolean,
): ExplorerEntry[] {
  if (sortOption === "name") {
    return sortEntriesByName(entries);
  }
  if (sortOption === "size") {
    return entries.sort(compareEntriesBySize);
  }
  if (serverOrdered) {
    // Sort metadata comes from the daemon that serializes timestamps with toISOString().
    return entries.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
      if (
        left.modifiedAt.length !== 24 ||
        right.modifiedAt.length !== 24 ||
        !left.modifiedAt.endsWith("Z") ||
        !right.modifiedAt.endsWith("Z")
      ) {
        return Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt);
      }
      if (left.modifiedAt === right.modifiedAt) return 0;
      return left.modifiedAt < right.modifiedAt ? 1 : -1;
    });
  }
  const dated = entries.map((entry) => ({ entry, modifiedAt: Date.parse(entry.modifiedAt) }));
  dated.sort((left, right) => {
    if (left.entry.kind !== right.entry.kind) {
      return left.entry.kind === "directory" ? -1 : 1;
    }
    return right.modifiedAt - left.modifiedAt;
  });
  return dated.map(({ entry }) => entry);
}

/**
 * Load and expand the path to a directory selected outside the tree, the directory included.
 * Resolves false when one of those listings cannot be loaded.
 */
export async function revealExplorerDirectory(input: {
  directoryPath: string;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
  getCachedDirectory?: (path: string) => ExplorerDirectory | undefined;
  expandPaths: (paths: string[]) => void;
  showHiddenFiles: () => void;
}): Promise<boolean> {
  if (isHiddenExplorerPath(input.directoryPath)) input.showHiddenFiles();
  const paths = ["."];
  if (input.directoryPath !== ".") {
    const segments = input.directoryPath.split("/").filter(Boolean);
    for (let length = 1; length <= segments.length; length += 1) {
      paths.push(segments.slice(0, length).join("/"));
    }
  }
  for (let index = 0; index < paths.length; index++) {
    const path = paths[index]!;
    const childPath = paths[index + 1];
    const cached = childPath ? input.getCachedDirectory?.(path) : undefined;
    if (cached && childPath && directoryHasEntry(cached, childPath, "directory")) {
      continue;
    }
    const directory = await input.requestDirectoryListing(path);
    if (!directory || directory === DIRECTORY_LISTING_INVALIDATED) return false;
  }
  input.expandPaths(paths);
  return true;
}

/**
 * Load and expand the ancestors of an entry selected outside the tree. Resolves false when the
 * entry is not in its parent's listing.
 */
export async function revealExplorerEntry({
  entryPath,
  requestDirectoryListing,
  getCachedDirectory,
  expandPaths,
  showHiddenFiles,
}: {
  entryPath: string;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
  getCachedDirectory?: (path: string) => ExplorerDirectory | undefined;
  expandPaths: (paths: string[]) => void;
  showHiddenFiles: () => void;
}): Promise<boolean> {
  if (isHiddenExplorerPath(entryPath)) showHiddenFiles();
  const parentPath = parentExplorerPath(entryPath);
  let found = false;
  await revealExplorerDirectory({
    directoryPath: parentPath,
    expandPaths,
    getCachedDirectory,
    showHiddenFiles,
    requestDirectoryListing: async (path) => {
      const directory = await requestDirectoryListing(path);
      if (path === parentPath && directory && directory !== DIRECTORY_LISTING_INVALIDATED) {
        found = directoryHasEntry(directory, entryPath);
      }
      return directory;
    },
  });
  return found;
}

/**
 * Files Refresh: re-lists the expanded directories (and the root), and drops the cached
 * listing of every other directory. Expanding a directory only fetches when it has no
 * cached listing, so keeping a collapsed directory's old listing would show it as it was
 * before the refresh.
 */
export async function refreshExplorerDirectories({
  hasWorkspaceScope,
  expandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
  reloadDirectoryBatch,
  invalidateDirectoryListings,
}: {
  hasWorkspaceScope: boolean;
  expandedPaths: Set<string>;
  showHiddenFiles: boolean;
  requestDirectoryListing: (
    path: string,
    opts?: { recordHistory?: boolean; setCurrentPath?: boolean },
  ) => Promise<DirectoryListingResult>;
  reloadDirectoryBatch: (paths: readonly string[]) => Promise<void>;
  invalidateDirectoryListings: (retainedPaths: readonly string[]) => void;
}): Promise<null> {
  if (!hasWorkspaceScope) {
    return null;
  }
  const directoryPaths = Array.from(expandedPaths).filter(
    (path) => showHiddenFiles || !isHiddenExplorerPath(path),
  );
  if (!directoryPaths.includes(".")) {
    directoryPaths.unshift(".");
  }
  invalidateDirectoryListings(directoryPaths);
  await Promise.all([
    requestDirectoryListing(".", { recordHistory: false, setCurrentPath: false }),
    reloadDirectoryBatch(directoryPaths.filter((path) => path !== ".")),
  ]);
  return null;
}
