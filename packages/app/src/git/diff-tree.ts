import type { DiffFileHeader } from "@/git/diff-snapshot";

// Builds a directory hierarchy from the `DiffFileHeader[]` the Changes view
// renders. The tree renders on every form factor, consistent with the Files
// explorer.
//
// `sortTree` below is the single ordering authority for the Changes view. The
// flat scrolling diff does not sort for itself — `orderCheckoutDiffFiles`
// (diff-order.ts) builds this tree and reads its file sequence back out — so
// changing `sortTree` reorders both surfaces together, by construction.
//
// Directory nodes are keyed by their FULL uncompressed path (e.g. "packages/app/src").
// That path is the stable identity used to persist folder-collapse state, so the
// state survives path-compression changes as the diff mutates: if a compressed
// row later splits because a sibling appears, the logical directories keep the
// same keys.

export interface DiffTreeFileNode {
  kind: "file";
  file: DiffFileHeader;
  fileIndex: number;
  /** basename, e.g. "diff-pane.tsx" */
  name: string;
}

export interface DiffTreeDirNode {
  kind: "dir";
  /** full uncompressed directory path, e.g. "packages/app/src"; "" for the virtual root */
  dirPath: string;
  /** display label; a compressed chain joins segments, e.g. "packages/app/src" */
  name: string;
  children: DiffTreeNode[];
}

export type DiffTreeNode = DiffTreeFileNode | DiffTreeDirNode;

export interface DiffTreeFolderRow {
  kind: "folder";
  /** full uncompressed path of the DEEPEST directory this row represents */
  dirPath: string;
  /** compressed display label, e.g. "packages/app/src" */
  displayName: string;
  depth: number;
  additions: number;
  deletions: number;
}

export interface DiffTreeFileRow {
  kind: "file";
  file: DiffFileHeader;
  fileIndex: number;
  depth: number;
}

export type DiffTreeRow = DiffTreeFolderRow | DiffTreeFileRow;

function compareTreeChildren(a: DiffTreeNode, b: DiffTreeNode): number {
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  // Keep the order independent of the device locale.
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

function sortTree(node: DiffTreeDirNode): void {
  const { children } = node;
  for (let index = 1; index < children.length; index++) {
    if (compareTreeChildren(children[index - 1]!, children[index]!) > 0) {
      children.sort(compareTreeChildren);
      break;
    }
  }
  for (const child of children) {
    if (child.kind === "file") break;
    sortTree(child);
  }
}

/** Build the (uncompressed) directory tree. Returns the virtual root (dirPath ""). */
export function buildDiffTree(files: DiffFileHeader[]): DiffTreeDirNode {
  const root: DiffTreeDirNode = { kind: "dir", dirPath: "", name: "", children: [] };
  const dirByPath = new Map<string, DiffTreeDirNode>([["", root]]);

  function ensureDir(dirPath: string): DiffTreeDirNode {
    const existing = dirByPath.get(dirPath);
    if (existing) {
      return existing;
    }
    const separator = dirPath.lastIndexOf("/");
    const name = dirPath.slice(separator + 1);
    const parentPath = separator < 0 ? "" : dirPath.slice(0, separator);
    const parent = ensureDir(parentPath);
    const node: DiffTreeDirNode = { kind: "dir", dirPath, name, children: [] };
    parent.children.push(node);
    dirByPath.set(dirPath, node);
    return node;
  }

  let directory = root;
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const file = files[fileIndex]!;
    const separator = file.path.lastIndexOf("/");
    const name = file.path.slice(separator + 1);
    const dirPath = separator < 0 ? "" : file.path.slice(0, separator);
    if (dirPath !== directory.dirPath) directory = ensureDir(dirPath);
    directory.children.push({ kind: "file", file, fileIndex, name });
  }

  sortTree(root);
  return root;
}

// Collapse runs of single-child directories into one row, like VS Code / GitHub:
// a directory whose only child is another directory absorbs it. The merged row
// displays the joined segments ("packages/app/src") but keeps the DEEPEST
// directory's full path as its identity.
function compressNode(node: DiffTreeDirNode): DiffTreeDirNode {
  let name = node.name;
  let dirPath = node.dirPath;
  let children = node.children;
  while (children.length === 1 && children[0].kind === "dir") {
    const only = children[0];
    name = name ? `${name}/${only.name}` : only.name;
    dirPath = only.dirPath;
    children = only.children;
  }
  const compressed = compressChildren(children);
  return children === node.children && compressed === children
    ? node
    : { kind: "dir", dirPath, name, children: compressed };
}

function compressChildren(children: DiffTreeNode[]): DiffTreeNode[] {
  let result: DiffTreeNode[] | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.kind === "file") continue;
    const compressed = compressNode(child);
    if (compressed === child) continue;
    result ??= children.slice();
    result[index] = compressed;
  }
  return result ?? children;
}

/**
 * Compress single-child directory chains. The virtual root is never merged
 * (it isn't rendered); only its subtrees are compressed.
 */
export function compressSingleChildChains(root: DiffTreeDirNode): DiffTreeDirNode {
  const children = compressChildren(root.children);
  return children === root.children ? root : { ...root, children };
}

interface DirStats {
  additions: number;
  deletions: number;
}

const EMPTY_DIR_STATS: DirStats = { additions: 0, deletions: 0 };

// Single post-order pass computing every directory node's aggregate stats from
// its already-summed children — O(n), vs. re-walking each subtree per folder row.
export function computeDirStats(root: DiffTreeDirNode): Map<DiffTreeDirNode, DirStats> {
  const statsByNode = new Map<DiffTreeDirNode, DirStats>();
  function visit(node: DiffTreeDirNode): DirStats {
    const stats: DirStats = { additions: 0, deletions: 0 };
    for (const child of node.children) {
      if (child.kind === "file") {
        stats.additions += child.file.additions;
        stats.deletions += child.file.deletions;
      } else {
        const childStats = visit(child);
        stats.additions += childStats.additions;
        stats.deletions += childStats.deletions;
      }
    }
    statsByNode.set(node, stats);
    return stats;
  }
  visit(root);
  return statsByNode;
}

/**
 * Flatten the (compressed) tree into depth-tagged rows for the list. Descendants
 * of any directory whose `dirPath` is in `collapsed` are omitted; folder rows
 * always carry the FULL aggregate stats of their subtree, collapsed or not.
 */
export function flattenDiffTree(
  root: DiffTreeDirNode,
  collapsed: ReadonlySet<string>,
  statsByNode: ReadonlyMap<DiffTreeDirNode, DirStats> = computeDirStats(root),
): DiffTreeRow[] {
  const rows: DiffTreeRow[] = [];

  function walk(node: DiffTreeDirNode, depth: number): void {
    for (const child of node.children) {
      if (child.kind === "file") {
        rows.push({ kind: "file", file: child.file, fileIndex: child.fileIndex, depth });
        continue;
      }
      const stats = statsByNode.get(child) ?? EMPTY_DIR_STATS;
      rows.push({
        kind: "folder",
        dirPath: child.dirPath,
        displayName: child.name,
        depth,
        additions: stats.additions,
        deletions: stats.deletions,
      });
      if (!collapsed.has(child.dirPath)) {
        walk(child, depth + 1);
      }
    }
  }

  walk(root, 0);
  return rows;
}

export interface DiffTreeRows {
  length: number;
  at(index: number): DiffTreeRow;
}

/** Rank visible rows using one span per directory and one span per run of files. */
export function indexVisibleDiffRows(
  root: DiffTreeDirNode,
  collapsed: ReadonlySet<string>,
  statsByNode: ReadonlyMap<DiffTreeDirNode, DirStats>,
): DiffTreeRows {
  const spans: Array<
    | { start: number; depth: number; row: DiffTreeFolderRow }
    | { start: number; depth: number; children: DiffTreeNode[]; firstFile: number }
  > = [];
  let length = 0;
  function visit(node: DiffTreeDirNode, depth: number): void {
    let index = 0;
    for (; index < node.children.length; index++) {
      const child = node.children[index]!;
      if (child.kind === "file") break;
      const stats = statsByNode.get(child) ?? EMPTY_DIR_STATS;
      spans.push({
        start: length++,
        depth,
        row: {
          kind: "folder",
          dirPath: child.dirPath,
          displayName: child.name,
          depth,
          ...stats,
        },
      });
      if (!collapsed.has(child.dirPath)) visit(child, depth + 1);
    }
    if (index < node.children.length) {
      spans.push({ start: length, depth, children: node.children, firstFile: index });
      length += node.children.length - index;
    }
  }
  visit(root, 0);
  return {
    length,
    at(index) {
      let low = 0;
      let high = spans.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (spans[middle]!.start <= index) low = middle + 1;
        else high = middle;
      }
      const span = spans[low - 1]!;
      if ("row" in span) return span.row;
      // buildDiffTree orders directories before files at every level.
      const file = span.children[span.firstFile + index - span.start] as DiffTreeFileNode;
      return { kind: "file", file: file.file, fileIndex: file.fileIndex, depth: span.depth };
    },
  };
}

/** Each compressed folder's descendants occupy a contiguous span in pre-order. */
export function indexDiffFolderPaths(root: DiffTreeDirNode) {
  const paths: string[] = [];
  const ranges = new Map<string, { start: number; end: number }>();

  function indexChildren(node: DiffTreeDirNode): void {
    for (const child of node.children) {
      if (child.kind !== "dir") continue;
      const start = paths.length;
      paths.push(child.dirPath);
      indexChildren(child);
      ranges.set(child.dirPath, { start, end: paths.length });
    }
  }
  indexChildren(root);

  return (folderPath: string): string[] => {
    const range = ranges.get(folderPath);
    return range ? paths.slice(range.start, range.end) : [];
  };
}

/** Stale collapse paths can outlive a diff refresh, so check current file paths. */
export function areAllDiffFilesCollapsed(
  files: readonly Pick<DiffFileHeader, "path">[],
  collapsed: ReadonlySet<string>,
): boolean {
  return collapsed.size > 0 && files.length > 0 && files.every((file) => collapsed.has(file.path));
}
