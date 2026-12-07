import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { buildDiffTree, type DiffTreeDirNode } from "@/git/diff-tree";

// The Changes tree is the single ordering authority: `compareTreeChildren` (diff-tree.ts)
// ranks directories before files within a level, then compares names. Surfaces
// that render the flat file list — the scrolling diff — derive their order from
// the tree here instead of reimplementing the rule, so the two cannot disagree.
export function orderCheckoutDiffFiles(files: ParsedDiffFile[]): ParsedDiffFile[] {
  if (files.length < 2) {
    return files;
  }
  const ordered: ParsedDiffFile[] = [];
  function appendFiles(directory: DiffTreeDirNode): void {
    for (const child of directory.children) {
      if (child.kind === "dir") appendFiles(child);
      else ordered.push(files[child.fileIndex]!);
    }
  }
  appendFiles(buildDiffTree(files));
  return ordered;
}
