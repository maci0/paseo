import { describe, expect, it } from "vitest";
import {
  areAllDiffFilesCollapsed,
  buildDiffTree,
  indexDiffFolderPaths,
  computeDirStats,
  compressSingleChildChains,
  flattenDiffTree,
  indexVisibleDiffRows,
  type DiffTreeRow,
} from "./diff-tree";
import type { ParsedDiffFile } from "@/git/use-diff-query";

function createFile(path: string, additions = 1, deletions = 0): ParsedDiffFile {
  return {
    path,
    isNew: false,
    isDeleted: false,
    additions,
    deletions,
    hunks: [],
  };
}

// The Changes tree is fed the already-path-sorted diff files; build against that.
function tree(paths: Array<string | ParsedDiffFile>) {
  return buildDiffTree(paths.map((p) => (typeof p === "string" ? createFile(p) : p)));
}

function compressed(paths: Array<string | ParsedDiffFile>) {
  return compressSingleChildChains(tree(paths));
}

function rowLabels(rows: DiffTreeRow[]): string[] {
  return rows.map((row) =>
    row.kind === "folder"
      ? `${"  ".repeat(row.depth)}[${row.displayName}]`
      : `${"  ".repeat(row.depth)}${row.file.path.split("/").pop()}`,
  );
}

describe("buildDiffTree", () => {
  it("returns an empty root for no files", () => {
    const root = tree([]);
    expect(root.dirPath).toBe("");
    expect(root.children).toEqual([]);
  });

  it("places root-level files directly under the root with no folder", () => {
    const root = tree(["README.md", "package.json"]);
    expect(root.children.every((c) => c.kind === "file")).toBe(true);
    expect(root.children.map((c) => (c.kind === "file" ? c.name : c.dirPath))).toEqual([
      "README.md",
      "package.json",
    ]);
  });

  it("nests files under their directory, keyed by full path", () => {
    const root = tree(["src/a.ts", "src/nested/b.ts"]);
    expect(root.children).toHaveLength(1);
    const src = root.children[0];
    expect(src.kind).toBe("dir");
    if (src.kind !== "dir") return;
    expect(src.dirPath).toBe("src");
    const nested = src.children.find((c) => c.kind === "dir");
    expect(nested?.kind === "dir" && nested.dirPath).toBe("src/nested");
  });

  it("orders directories before files within a level, each alphabetically", () => {
    // Input alpha-by-full-path puts the file 'src/a.ts' before dir 'src/z/...',
    // but rendering wants dirs first.
    const root = tree(["src/a.ts", "src/z/deep.ts", "src/m/mid.ts"]);
    const src = root.children[0];
    if (src.kind !== "dir") throw new Error("expected dir");
    expect(
      src.children.map((c) => (c.kind === "dir" ? `dir:${c.name}` : `file:${c.name}`)),
    ).toEqual(["dir:m", "dir:z", "file:a.ts"]);
  });
});

describe("compressSingleChildChains", () => {
  it("collapses a single-child chain into one row keyed by the deepest dir", () => {
    const rows = flattenDiffTree(compressed(["packages/app/src/git/diff-pane.tsx"]), new Set());
    expect(rowLabels(rows)).toEqual(["[packages/app/src/git]", "  diff-pane.tsx"]);
    const folder = rows[0];
    expect(folder.kind === "folder" && folder.dirPath).toBe("packages/app/src/git");
  });

  it("stops compressing where a directory has multiple children", () => {
    const rows = flattenDiffTree(
      compressed(["packages/app/a.ts", "packages/server/b.ts"]),
      new Set(),
    );
    // "packages" has two dir children, so it stays its own row.
    expect(rowLabels(rows)).toEqual([
      "[packages]",
      "  [app]",
      "    a.ts",
      "  [server]",
      "    b.ts",
    ]);
  });

  it("compresses a chain that ends in a file-bearing directory", () => {
    const rows = flattenDiffTree(compressed(["a/b/c/one.ts", "a/b/c/two.ts"]), new Set());
    expect(rowLabels(rows)).toEqual(["[a/b/c]", "  one.ts", "  two.ts"]);
  });

  it("does not merge the virtual root with a single top-level dir's siblings", () => {
    const rows = flattenDiffTree(compressed(["only/deep/file.ts"]), new Set());
    expect(rows[0].kind === "folder" && rows[0].displayName).toBe("only/deep");
  });
});

describe("flattenDiffTree", () => {
  it("expands everything when the collapsed set is empty", () => {
    const rows = flattenDiffTree(compressed(["src/a.ts", "src/b.ts"]), new Set());
    expect(rowLabels(rows)).toEqual(["[src]", "  a.ts", "  b.ts"]);
  });

  it("omits descendants of a collapsed directory but keeps the folder row", () => {
    const root = compressed(["src/a.ts", "src/b.ts"]);
    const rows = flattenDiffTree(root, new Set(["src"]));
    expect(rowLabels(rows)).toEqual(["[src]"]);
  });

  it("collapsing a parent hides nested folders and files", () => {
    const root = compressed(["src/deep/a.ts", "src/top.ts"]);
    const rows = flattenDiffTree(root, new Set(["src"]));
    expect(rowLabels(rows)).toEqual(["[src]"]);
  });

  it("sums descendant additions/deletions onto the folder row", () => {
    const root = compressed([createFile("src/a.ts", 3, 1), createFile("src/nested/b.ts", 5, 2)]);
    const rows = flattenDiffTree(root, new Set());
    const srcFolder = rows.find((r) => r.kind === "folder" && r.dirPath === "src");
    expect(srcFolder).toMatchObject({ additions: 8, deletions: 3 });
  });

  it("reports full aggregate stats even when the folder is collapsed", () => {
    const root = compressed([createFile("src/a.ts", 3, 1), createFile("src/b.ts", 4, 0)]);
    const rows = flattenDiffTree(root, new Set(["src"]));
    expect(rows[0]).toMatchObject({ kind: "folder", additions: 7, deletions: 1 });
  });

  it("keeps each file's original index when tree ordering differs from diff ordering", () => {
    const rows = flattenDiffTree(compressed(["src/a.ts", "src/nested/b.ts"]), new Set());
    const fileRows = rows.filter((row) => row.kind === "file");

    expect(fileRows.map((row) => [row.file.path, row.fileIndex])).toEqual([
      ["src/nested/b.ts", 1],
      ["src/a.ts", 0],
    ]);
  });
});

it("finds compressed folder subtrees without including similarly named siblings", () => {
  const root = compressed([
    "packages/app/a.ts",
    "packages/app/first/deep/b.ts",
    "packages/application/c.ts",
    "packages/server/d.ts",
  ]);
  const folderPaths = indexDiffFolderPaths(root);
  expect(folderPaths("packages/app")).toEqual(["packages/app", "packages/app/first/deep"]);
  expect(folderPaths("packages/application")).toEqual(["packages/application"]);
  expect(folderPaths("packages/app/first")).toEqual([]);
  expect(folderPaths("packages")).toEqual([
    "packages",
    "packages/app",
    "packages/app/first/deep",
    "packages/application",
    "packages/server",
  ]);
});

it("requires the current file paths to be collapsed even with stale entries", () => {
  const files = [createFile("a"), createFile("b")];
  expect(areAllDiffFilesCollapsed(files, new Set(["a", "old"]))).toBe(false);
  expect(areAllDiffFilesCollapsed(files, new Set(["a", "b", "old"]))).toBe(true);
  expect(areAllDiffFilesCollapsed([], new Set(["old"]))).toBe(false);
});

it("reuses full directory stats across collapse states", () => {
  const root = compressed([createFile("src/a", 5), createFile("src/b", 2, 1)]);
  const stats = computeDirStats(root);
  expect(flattenDiffTree(root, new Set(["src"]), stats)).toMatchObject([
    { kind: "folder", dirPath: "src", additions: 7, deletions: 1 },
  ]);
  expect(flattenDiffTree(root, new Set(), stats)).toHaveLength(3);
});

it("ranks the same rows as the flat list through nested collapse and expansion", () => {
  const root = compressed([
    "a.ts",
    "z.ts",
    "src/a.ts",
    "src/sub/b.ts",
    "src/sub/c.ts",
    "lib/deep/a.ts",
  ]);
  const stats = computeDirStats(root);
  for (const paths of [[], ["src"], ["src/sub"], ["src", "src/sub"], ["lib/deep", "stale"]]) {
    const collapsed = new Set(paths);
    const rows = indexVisibleDiffRows(root, collapsed, stats);
    expect(Array.from({ length: rows.length }, (_, index) => rows.at(index))).toEqual(
      flattenDiffTree(root, collapsed, stats),
    );
  }
});
