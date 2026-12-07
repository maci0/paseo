import { replaceEqualDeep } from "@tanstack/react-query";
import { diffEntryHeaders, type CheckoutDiffSnapshot, type DiffFileHeader } from "./diff-snapshot";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";

type DiffPayload = CheckoutDiffSnapshot;

/** File identity owns text-model reuse. Never reconstruct the hunk/token graph. */
export function retainDiffFiles(
  previous: ParsedDiffFile[],
  incoming: ParsedDiffFile[],
): ParsedDiffFile[] {
  if (previous === incoming) return previous;
  let byPath: Map<string, ParsedDiffFile> | undefined;
  let files: ParsedDiffFile[] | undefined;
  for (let index = 0; index < incoming.length; index++) {
    const file = incoming[index]!;
    const previousFile = previous[index];
    let old: ParsedDiffFile | undefined = previousFile;
    if (previousFile?.path !== file.path && previous.length > 0) {
      if (!byPath) {
        byPath = new Map();
        for (const candidate of previous) byPath.set(candidate.path, candidate);
      }
      old = byPath.get(file.path);
    }
    const retained = old && equalFile(old, file) ? old : file;
    if (!files && retained !== previousFile) files = previous.slice(0, index);
    files?.push(retained);
  }
  return (
    files ?? (previous.length === incoming.length ? previous : previous.slice(0, incoming.length))
  );
}

export function shareCheckoutDiff(previous: unknown, incoming: unknown): DiffPayload {
  const next = incoming as DiffPayload;
  const old = previous as DiffPayload | undefined;
  if (old === next) return next;
  // A new subscription announces its entries before the bodies arrive. That is
  // progress on the first load only: once a diff has settled it stays on screen
  // until the next revision commits, so an unchanged diff never repaints.
  if (old && isLoadingSnapshot(next) && !isLoadingSnapshot(old)) return old;
  const files = old ? retainDiffFiles(old.files, next.files) : next.files;
  const error = old ? replaceEqualDeep(old.error, next.error) : next.error;
  return old &&
    old.treeFiles &&
    files === old.files &&
    error === old.error &&
    old.cwd === next.cwd &&
    old.requestId === next.requestId &&
    old.entries === next.entries &&
    old.diffTooLarge === next.diffTooLarge
    ? old
    : { ...next, files, treeFiles: shareTreeHeaders(old, next, files), error };
}

function isLoadingSnapshot(payload: DiffPayload): boolean {
  return payload.entries !== undefined;
}

export function shareCommitFileDiff(
  previous: unknown,
  incoming: unknown,
): { file: ParsedDiffFile | null } {
  const next = incoming as { file: ParsedDiffFile | null };
  const old = previous as typeof next | undefined;
  return old &&
    (old.file === next.file || (old.file && next.file && equalFile(old.file, next.file)))
    ? old
    : next;
}

function shareTreeHeaders(
  old: DiffPayload | undefined,
  next: DiffPayload,
  files: ParsedDiffFile[],
) {
  if (old?.treeFiles && files === old.files && next.entries === old.entries) return old.treeFiles;
  return retainTreeHeaders(
    old?.treeFiles ?? [],
    next.entries ? diffEntryHeaders(next.entries) : files,
  );
}

function retainTreeHeaders(
  previous: DiffFileHeader[],
  incoming: DiffFileHeader[],
): DiffFileHeader[] {
  let headers: DiffFileHeader[] | undefined;
  for (let index = 0; index < incoming.length; index++) {
    const file = incoming[index]!;
    const old = previous[index];
    if (old && equalHeader(old, file)) {
      headers?.push(old);
    } else {
      headers ??= previous.slice(0, index);
      // Keep the tree from retaining obsolete diff bodies.
      if ("hunks" in file) {
        const { hunks: _, ...header } = file;
        headers.push(header);
      } else {
        headers.push(file);
      }
    }
  }
  return (
    headers ?? (previous.length === incoming.length ? previous : previous.slice(0, incoming.length))
  );
}

function equalHeader(left: DiffFileHeader, right: DiffFileHeader): boolean {
  return (
    left.path === right.path &&
    left.oldPath === right.oldPath &&
    left.status === right.status &&
    left.isNew === right.isNew &&
    left.isDeleted === right.isDeleted &&
    left.additions === right.additions &&
    left.deletions === right.deletions
  );
}

function equalFile(left: ParsedDiffFile, right: ParsedDiffFile): boolean {
  if (left === right) return true;
  if (!equalHeader(left, right) || left.hunks.length !== right.hunks.length) return false;
  for (let h = 0; h < left.hunks.length; h++) {
    const a = left.hunks[h]!;
    const b = right.hunks[h]!;
    if (a === b) continue;
    if (
      a.oldStart !== b.oldStart ||
      a.oldCount !== b.oldCount ||
      a.newStart !== b.newStart ||
      a.newCount !== b.newCount ||
      a.lines.length !== b.lines.length
    )
      return false;
    if (!equalLines(a.lines, b.lines)) return false;
  }
  return true;
}

function equalLines(
  left: ParsedDiffFile["hunks"][number]["lines"],
  right: ParsedDiffFile["hunks"][number]["lines"],
): boolean {
  for (let l = 0; l < left.length; l++) {
    const x = left[l]!;
    const y = right[l]!;
    if (x === y) continue;
    if (x.type !== y.type || x.content !== y.content) return false;
    if (x.tokens === y.tokens) continue;
    if (!x.tokens || !y.tokens || x.tokens.length !== y.tokens.length) return false;
    for (let t = 0; t < x.tokens.length; t++) {
      const p = x.tokens[t]!;
      const q = y.tokens[t]!;
      if (p.text !== q.text || p.style !== q.style) return false;
    }
  }
  return true;
}
