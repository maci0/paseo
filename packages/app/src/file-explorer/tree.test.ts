import { describe, expect, it, vi } from "vitest";
import type { ExplorerDirectory, ExplorerEntry } from "@/stores/session-store";
import {
  MAX_AUTO_EXPANDED_DIRECTORY_DEPTH,
  EXPLORER_NAME_SORT_LOCALE,
  indexExplorerTree,
  reconcileRestoredExpandedPaths,
  refreshExplorerDirectories,
  restoreExpandedDirectories,
  revealExplorerDirectory,
  revealExplorerEntry,
  setExpandedDirectoryPath,
  showHiddenFilesAndRestoreExpandedDirectories,
} from "./tree";

function flattenExplorerTree(input: Parameters<typeof indexExplorerTree>[0]) {
  const rows = indexExplorerTree(input);
  return Array.from({ length: rows.length }, (_, index) => rows.at(index));
}

function makeDirectoryEntry(name: string, path: string): ExplorerEntry {
  return {
    name,
    path,
    kind: "directory",
    size: 0,
    modifiedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("file explorer tree", () => {
  it("reuses an acknowledged sort but still applies a newly selected order", () => {
    const entries = [
      { ...makeDirectoryEntry("a", "a"), kind: "file" as const, size: 1 },
      { ...makeDirectoryEntry("b", "b"), kind: "file" as const, size: 2 },
    ];
    const slice = vi.spyOn(entries, "slice");
    const filter = vi.spyOn(entries, "filter");
    const input = {
      directories: new Map<string, ExplorerDirectory>([
        [
          ".",
          {
            path: ".",
            entries,
            hasHiddenEntries: false,
            sort: { by: "name", locale: EXPLORER_NAME_SORT_LOCALE },
          },
        ],
      ]),
      expandedPaths: new Set<string>(),
      showHiddenFiles: false,
    };
    expect(
      flattenExplorerTree({ ...input, sortOption: "name" }).map(({ entry }) => entry.name),
    ).toEqual(["a", "b"]);
    expect(slice).not.toHaveBeenCalled();
    expect(filter).not.toHaveBeenCalled();
    expect(
      flattenExplorerTree({ ...input, sortOption: "size" }).map(({ entry }) => entry.name),
    ).toEqual(["b", "a"]);
  });

  it("sorts visible rows without mutating the directory listing", () => {
    const entries = ["z", ".hidden", "a"].map((name) => makeDirectoryEntry(name, name));
    const input = {
      directories: new Map([[".", { path: ".", entries }]]),
      expandedPaths: new Set<string>(),
      sortOption: "name" as const,
    };
    expect(
      flattenExplorerTree({ ...input, showHiddenFiles: false }).map(({ entry }) => entry.name),
    ).toEqual(["a", "z"]);
    expect(
      flattenExplorerTree({ ...input, showHiddenFiles: true }).map(({ entry }) => entry.name),
    ).toEqual([".hidden", "a", "z"]);
    expect(entries.map(({ name }) => name)).toEqual(["z", ".hidden", "a"]);
  });

  it("sorts modified time within each entry kind and preserves ties", () => {
    const older = { ...makeDirectoryEntry("a", "a"), kind: "file" as const };
    const newer = { ...older, name: "z", path: "z", modifiedAt: "2026-06-01T10:00:00-02:00" };
    const tie = { ...newer, name: "y", path: "y", modifiedAt: "2026-06-01T12:00:00Z" };
    const folder = makeDirectoryEntry("src", "src");
    const input = {
      directories: new Map([[".", { path: ".", entries: [older, newer, tie, folder] }]]),
      expandedPaths: new Set<string>(),
      showHiddenFiles: true,
    };
    expect(
      flattenExplorerTree({ ...input, sortOption: "name" }).map(({ entry }) => entry.name),
    ).toEqual(["src", "a", "y", "z"]);
    expect(
      flattenExplorerTree({ ...input, sortOption: "modified" }).map(({ entry }) => entry.name),
    ).toEqual(["src", "z", "y", "a"]);
  });

  it("switches a name-sorted daemon listing to modified order without mutating it", () => {
    const older = { ...makeDirectoryEntry("a", "a"), kind: "file" as const };
    const newer = { ...older, name: "b", path: "b", modifiedAt: "2026-06-01T12:00:00.000Z" };
    const tie = { ...newer, name: "c", path: "c", modifiedAt: "2026-06-01T10:00:00-0200" };
    const folder = makeDirectoryEntry("src", "src");
    const entries = [folder, older, newer, tie];
    const rows = indexExplorerTree({
      directories: new Map([[".", { path: ".", entries, sort: { by: "name" } }]]),
      expandedPaths: new Set(),
      sortOption: "modified",
      showHiddenFiles: true,
    });

    expect(Array.from({ length: rows.length }, (_, index) => rows.at(index).entry.path)).toEqual([
      "src",
      "b",
      "c",
      "a",
    ]);
    expect(entries.map(({ path }) => path)).toEqual(["src", "a", "b", "c"]);
  });

  it("reuses unchanged rows when expanding a directory and updates them for new listings", () => {
    const directory = makeDirectoryEntry("src", "src");
    const listing = { path: ".", entries: [directory] };
    const childListing = { path: "src", entries: [makeDirectoryEntry("lib", "src/lib")] };
    const input = {
      directories: new Map([
        [".", listing],
        ["src", childListing],
      ]),
      sortOption: "name" as const,
      showHiddenFiles: true,
    };
    const collapsed = flattenExplorerTree({ ...input, expandedPaths: new Set() });
    const expanded = flattenExplorerTree({ ...input, expandedPaths: new Set(["src"]) });
    expect(expanded).toHaveLength(2);
    expect(expanded[0]).toBe(collapsed[0]);

    const refreshed = { path: ".", entries: [makeDirectoryEntry("test", "test")] };
    const rows = flattenExplorerTree({
      ...input,
      directories: new Map([[".", refreshed]]),
      expandedPaths: new Set(),
    });
    expect(rows[0]?.entry).toBe(refreshed.entries[0]);
  });

  it("finds rows at range boundaries after expanded descendants", () => {
    const rows = indexExplorerTree({
      directories: new Map([
        [".", { path: ".", entries: [makeDirectoryEntry("a", "a"), makeDirectoryEntry("b", "b")] }],
        ["a", { path: "a", entries: [makeDirectoryEntry("child", "a/child")] }],
        ["b", { path: "b", entries: [makeDirectoryEntry("child", "b/child")] }],
      ]),
      expandedPaths: new Set(["b", "a"]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    expect(rows.length).toBe(4);
    expect(rows.at(2).entry.path).toBe("b");
    expect(rows.indexOfPath("a/child")).toBe(1);
    expect(rows.indexOfPath("b/child")).toBe(3);
    expect(rows.indexOfPath("missing")).toBe(-1);
  });

  it.each(["size", "modified"] as const)(
    "reveals an entry after an unrelated expanded directory in %s order",
    (sortOption) => {
      const rows = indexExplorerTree({
        directories: new Map([
          [
            ".",
            { path: ".", entries: [makeDirectoryEntry("a", "a"), makeDirectoryEntry("b", "b")] },
          ],
          ["a", { path: "a", entries: [makeDirectoryEntry("first", "a/first")] }],
          ["b", { path: "b", entries: [makeDirectoryEntry("other", "b/other")] }],
        ]),
        expandedPaths: new Set(["a", "b"]),
        sortOption,
        showHiddenFiles: true,
      });

      expect(rows.indexOfPath("b/other")).toBe(3);
      expect(rows.indexOfPath("b/missing")).toBe(-1);
    },
  );

  it("matches exact paths among equivalent names and handles legacy spelling", () => {
    const names = ["e\u0301", "é", "trailing "];
    const entries = names.map((name) =>
      Object.assign(makeDirectoryEntry(name, name.trimEnd()), { kind: "file" as const }),
    );
    const rows = indexExplorerTree({
      directories: new Map([[".", { path: ".", entries }]]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });
    expect(rows.indexOfPath("é")).toBe(1);
    expect(rows.indexOfPath("e\u0301")).toBe(0);
    expect(rows.at(rows.indexOfPath("trailing")).entry.name).toBe("trailing ");
  });

  it("expands a directory when the path differs from its name sort key", () => {
    const rows = indexExplorerTree({
      directories: new Map([
        [".", { path: ".", entries: [makeDirectoryEntry("trailing ", "trailing")] }],
        [
          "trailing",
          { path: "trailing", entries: [makeDirectoryEntry("child", "trailing/child")] },
        ],
      ]),
      expandedPaths: new Set([".", "trailing"]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    expect(rows.length).toBe(2);
    expect(rows.at(1).entry.path).toBe("trailing/child");
  });

  it("flattens a deeply expanded tree without consuming the call stack", () => {
    const depth = 10_000;
    const directories = new Map<string, { path: string; entries: ExplorerEntry[] }>();
    const expandedPaths = new Set<string>(["."]);
    let parentPath = ".";

    for (let index = 1; index <= depth; index += 1) {
      const childPath = `directory-${index}`;
      directories.set(parentPath, {
        path: parentPath,
        entries: [makeDirectoryEntry(childPath, childPath)],
      });
      expandedPaths.add(childPath);
      parentPath = childPath;
    }
    directories.set(parentPath, { path: parentPath, entries: [] });

    const rows = flattenExplorerTree({
      directories,
      expandedPaths,
      sortOption: "name",
      showHiddenFiles: true,
    });

    expect(rows).toHaveLength(depth);
    expect(rows[0]).toEqual({
      entry: makeDirectoryEntry("directory-1", "directory-1"),
      depth: 0,
    });
    expect(rows.at(-1)).toEqual({
      entry: makeDirectoryEntry(`directory-${depth}`, `directory-${depth}`),
      depth: depth - 1,
    });
  });

  it("flattens a large expanded directory without spreading its rows into the parent", () => {
    const fileCount = 150_000;
    const files = Array.from(
      { length: fileCount },
      (_, index): ExplorerEntry => ({
        name: `file-${index.toString().padStart(6, "0")}`,
        path: `generated/file-${index}`,
        kind: "file",
        size: index,
        modifiedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const child = makeDirectoryEntry("generated", "generated");
    const directories = new Map([
      [".", { path: ".", entries: [child] }],
      ["generated", { path: "generated", entries: files }],
    ]);

    const rows = flattenExplorerTree({
      directories,
      expandedPaths: new Set([".", "generated"]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    expect(rows).toHaveLength(fileCount + 1);
    expect(rows[0]).toEqual({ entry: child, depth: 0 });
    expect(rows.at(-1)).toEqual({ entry: files[fileCount - 1], depth: 1 });
  });

  it("restores five rendered directory levels rather than counting path segments", async () => {
    const paths = [
      "generated/cache/level-1",
      "generated/cache/level-1/level-2",
      "generated/cache/level-1/level-2/level-3",
      "generated/cache/level-1/level-2/level-3/level-4",
      "generated/cache/level-1/level-2/level-3/level-4/level-5",
      "generated/cache/level-1/level-2/level-3/level-4/level-5/level-6",
    ];
    const directories = new Map<string, { path: string; entries: ExplorerEntry[] }>();
    const rootDirectory = {
      path: ".",
      entries: [makeDirectoryEntry("level-1", paths[0])],
    };
    directories.set(".", rootDirectory);
    for (let index = 0; index < paths.length - 1; index += 1) {
      directories.set(paths[index], {
        path: paths[index],
        entries: [makeDirectoryEntry(`level-${index + 2}`, paths[index + 1])],
      });
    }

    const requestedPaths: string[] = [];
    const expandedPaths = await restoreExpandedDirectories({
      rootDirectory,
      persistedExpandedPaths: new Set(paths),
      showHiddenFiles: true,
      requestDirectoryListing: async (path) => {
        requestedPaths.push(path);
        return directories.get(path) ?? null;
      },
    });

    expect(MAX_AUTO_EXPANDED_DIRECTORY_DEPTH).toBe(5);
    expect(requestedPaths).toEqual(paths.slice(0, 5));
    expect(expandedPaths).toEqual([".", ...paths.slice(0, 5)]);
  });

  it("restores sparse name-ordered folders in listing order and skips hidden ones", async () => {
    const requested: string[] = [];
    const restored = await restoreExpandedDirectories({
      rootDirectory: {
        path: ".",
        entries: [".internal", "a", "b"].map((name) => makeDirectoryEntry(name, name)),
        sort: { by: "name", locale: new Intl.Collator().resolvedOptions().locale },
      },
      persistedExpandedPaths: new Set(["b", ".internal", "a"]),
      showHiddenFiles: false,
      requestDirectoryListing: async (path) => {
        requested.push(path);
        return { path, entries: [] };
      },
    });
    expect(requested).toEqual(["a", "b"]);
    expect(restored).toEqual([".", "a", "b"]);
  });

  it("does not inspect the root listing if only the root is expanded", async () => {
    const rootDirectory = {
      path: ".",
      get entries(): ExplorerEntry[] {
        throw new Error("Root entries should not be read");
      },
    };

    await expect(
      restoreExpandedDirectories({
        rootDirectory,
        persistedExpandedPaths: new Set(["."]),
        showHiddenFiles: false,
        requestDirectoryListing: async () => null,
      }),
    ).resolves.toEqual(["."]);
  });

  it("does not restore persisted descendants beneath a collapsed rendered directory", async () => {
    const rootDirectory = {
      path: ".",
      entries: [makeDirectoryEntry("parent", "parent")],
    };
    const requestedPaths: string[] = [];

    const expandedPaths = await restoreExpandedDirectories({
      rootDirectory,
      persistedExpandedPaths: new Set(["parent/child", "parent/child/grandchild"]),
      showHiddenFiles: true,
      requestDirectoryListing: async (path) => {
        requestedPaths.push(path);
        return null;
      },
    });

    expect(requestedPaths).toEqual([]);
    expect(expandedPaths).toEqual(["."]);
  });

  it("preserves expansion changes made while persisted directories are restoring", () => {
    const paths = reconcileRestoredExpandedPaths({
      persistedExpandedPaths: new Set([".", "parent", "parent/child"]),
      currentExpandedPaths: new Set([".", "parent/child", "manual"]),
      restoredExpandedPaths: [".", "parent"],
    });

    expect(paths).toEqual([".", "manual"]);
  });

  it("applies a directory click to the latest restored expansion paths", () => {
    const expanded = setExpandedDirectoryPath({
      currentExpandedPaths: [".", "restored"],
      directoryPath: "manual",
      expanded: true,
    });
    const collapsed = setExpandedDirectoryPath({
      currentExpandedPaths: expanded,
      directoryPath: "manual",
      expanded: false,
    });

    expect(expanded).toEqual([".", "restored", "manual"]);
    expect(collapsed).toEqual([".", "restored"]);
  });

  it("shows hidden files before waiting for expanded directories to restore", async () => {
    const rootDirectory = {
      path: ".",
      entries: [makeDirectoryEntry(".hidden", ".hidden")],
    };
    let resolveDirectory!: (directory: { path: string; entries: ExplorerEntry[] }) => void;
    const directoryListing = new Promise<{ path: string; entries: ExplorerEntry[] }>((resolve) => {
      resolveDirectory = resolve;
    });
    let hiddenFilesAreShown = false;

    const restoration = showHiddenFilesAndRestoreExpandedDirectories({
      rootDirectory,
      persistedExpandedPaths: new Set([".hidden"]),
      showHiddenFiles: () => {
        hiddenFilesAreShown = true;
      },
      requestDirectoryListing: () => directoryListing,
    });

    expect(hiddenFilesAreShown).toBe(true);
    resolveDirectory({ path: ".hidden", entries: [] });
    await expect(restoration).resolves.toEqual([".", ".hidden"]);
  });
});

describe("refreshExplorerDirectories", () => {
  function makeListing(path: string, names: string[]): ExplorerDirectory {
    return {
      path,
      entries: names.map((name) => ({
        name,
        path: path === "." ? name : `${path}/${name}`,
        kind: "file" as const,
        size: 0,
        modifiedAt: "2026-01-01T00:00:00.000Z",
      })),
    };
  }

  function createExplorer(disk: Record<string, string[]>, cached: Record<string, string[]>) {
    const directories = new Map(
      Object.entries(cached).map(([path, names]) => [path, makeListing(path, names)]),
    );
    return {
      directories,
      reloadDirectoryBatch: async (paths: readonly string[]) => {
        for (const path of paths) directories.set(path, makeListing(path, disk[path] ?? []));
      },
      requestDirectoryListing: async (path: string) => {
        const listing = makeListing(path, disk[path] ?? []);
        directories.set(path, listing);
        return listing;
      },
      invalidateDirectoryListings: (retainedPaths: readonly string[]) => {
        const retained = new Set(retainedPaths);
        for (const path of directories.keys()) if (!retained.has(path)) directories.delete(path);
      },
    };
  }

  it("does not keep a stale listing for a collapsed folder", async () => {
    // docs/ was expanded and collapsed earlier, then NEW.md was created in it.
    const explorer = createExplorer(
      { ".": ["docs"], docs: ["README.md", "NEW.md"] },
      { ".": ["docs"], docs: ["README.md"] },
    );

    await refreshExplorerDirectories({
      hasWorkspaceScope: true,
      expandedPaths: new Set(["."]),
      showHiddenFiles: false,
      requestDirectoryListing: explorer.requestDirectoryListing,
      reloadDirectoryBatch: explorer.reloadDirectoryBatch,
      invalidateDirectoryListings: explorer.invalidateDirectoryListings,
    });

    // Expanding docs/ only fetches when it has no cached listing.
    expect(explorer.directories.has("docs")).toBe(false);
    expect(explorer.directories.get(".")?.entries.map((entry) => entry.name)).toEqual(["docs"]);
  });

  it("refreshes expanded folders and keeps their listings", async () => {
    const explorer = createExplorer(
      { ".": ["src"], src: ["a.ts", "b.ts"] },
      { ".": ["src"], src: ["a.ts"] },
    );

    await refreshExplorerDirectories({
      hasWorkspaceScope: true,
      expandedPaths: new Set([".", "src"]),
      showHiddenFiles: false,
      requestDirectoryListing: explorer.requestDirectoryListing,
      reloadDirectoryBatch: explorer.reloadDirectoryBatch,
      invalidateDirectoryListings: explorer.invalidateDirectoryListings,
    });

    expect(explorer.directories.get("src")?.entries.map((entry) => entry.name)).toEqual([
      "a.ts",
      "b.ts",
    ]);
  });
});

describe("revealing a file in the tree", () => {
  function createTree(listings: Record<string, string[]>, cached: Record<string, string[]> = {}) {
    const listed: string[] = [];
    const expanded: string[] = [];
    let hiddenFilesShown = false;
    const directory = (path: string, children: string[]) => ({
      path,
      entries: children.map((child) => makeDirectoryEntry(child.split("/").pop()!, child)),
    });
    const host = {
      requestDirectoryListing: async (path: string) => {
        listed.push(path);
        const children = listings[path];
        if (!children) return null;
        return directory(path, children);
      },
      getCachedDirectory: (path: string) =>
        cached[path] ? directory(path, cached[path]) : undefined,
      expandPaths: (paths: string[]) => expanded.push(...paths),
      showHiddenFiles: () => {
        hiddenFilesShown = true;
      },
    };
    return {
      listed,
      expanded,
      hiddenFilesShown: () => hiddenFilesShown,
      reveal: (entryPath: string) => revealExplorerEntry({ ...host, entryPath }),
      revealDirectory: (directoryPath: string) =>
        revealExplorerDirectory({ ...host, directoryPath }),
    };
  }

  it("loads and expands every ancestor of the file", async () => {
    const tree = createTree({
      ".": ["src"],
      src: ["src/data"],
      "src/data": ["src/data/report.csv"],
    });

    await expect(tree.reveal("src/data/report.csv")).resolves.toBe(true);

    expect(tree.listed).toEqual([".", "src", "src/data"]);
    expect(tree.expanded).toEqual([".", "src", "src/data"]);
    expect(tree.hiddenFilesShown()).toBe(false);
  });

  it("turns on hidden files to reveal a dotfile", async () => {
    const tree = createTree({ ".": [".env"] });

    await expect(tree.reveal(".env")).resolves.toBe(true);

    expect(tree.hiddenFilesShown()).toBe(true);
  });

  it("reuses an ancestor only when its cached listing connects to the next folder", async () => {
    const tree = createTree(
      { src: ["src/data"], "src/data": ["src/data/report.csv"] },
      { ".": ["src"], src: [], "src/data": ["src/data/old.csv"] },
    );

    await expect(tree.reveal("src/data/report.csv")).resolves.toBe(true);
    expect(tree.listed).toEqual(["src", "src/data"]);
    expect(tree.expanded).toEqual([".", "src", "src/data"]);
    await expect(tree.reveal("src/data/old.csv")).resolves.toBe(false);
  });

  it("lists a directory and its ancestors once each, and says whether it is there", async () => {
    const tree = createTree({
      ".": ["src"],
      src: ["src/data"],
      "src/data": ["src/data/report.csv"],
    });

    await expect(tree.revealDirectory("src/data")).resolves.toBe(true);

    expect(tree.listed).toEqual([".", "src", "src/data"]);
    expect(tree.expanded).toEqual([".", "src", "src/data"]);
    await expect(tree.revealDirectory("src/gone")).resolves.toBe(false);
  });

  it("reports a file that is no longer there", async () => {
    const tree = createTree({ ".": ["src"], src: [] });

    await expect(tree.reveal("src/gone.csv")).resolves.toBe(false);
    await expect(tree.reveal("missing/gone.csv")).resolves.toBe(false);
  });
});

describe("name sorting and binary search equivalence", () => {
  function baselineSortByName(entries: readonly ExplorerEntry[]): ExplorerEntry[] {
    return entries.slice().sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  function makeEntry(name: string, kind: ExplorerEntry["kind"], path = name): ExplorerEntry {
    return {
      name,
      path,
      kind,
      size: 0,
      modifiedAt: "2026-01-01T00:00:00.000Z",
    };
  }

  it("matches localeCompare exactly for large unsorted mixed ASCII directories and files", () => {
    const rawNames = [
      "README.md",
      "readme.md",
      "Readme.md",
      "App.tsx",
      "app.tsx",
      "APP.tsx",
      "index",
      "index.ts",
      "Index.ts",
      "index.test.ts",
      "file-1.ts",
      "file-10.ts",
      "file-2.ts",
      "_internal",
      "-dash",
      ".env",
      ".gitignore",
      "a b.txt",
      "a-b.txt",
      "a_b.txt",
      "a.b.txt",
      "z!@#.ts",
      "~tilde.ts",
    ];
    const entries: ExplorerEntry[] = [];
    for (let i = 0; i < 120; i++) {
      const base = rawNames[i % rawNames.length]!;
      const suffix = i < rawNames.length ? "" : `-${(i * 37) % 100}`;
      const name = `${base}${suffix}`;
      const kind: ExplorerEntry["kind"] = i % 4 === 0 ? "directory" : "file";
      entries.push(makeEntry(name, kind, `pkg/${name}`));
    }
    // Reverse and interleave to force full partition + radix sort.
    entries.reverse();

    const expected = baselineSortByName(entries);
    const rows = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([
        [".", { path: ".", entries: [makeDirectoryEntry("pkg", "pkg")] }],
        ["pkg", { path: "pkg", entries }],
      ]),
      expandedPaths: new Set([".", "pkg"]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    const actual = Array.from({ length: rows.length - 1 }, (_, i) => rows.at(i + 1).entry);
    expect(actual).toEqual(expected);
    for (let i = 0; i < expected.length; i++) {
      expect(rows.indexOfPath(expected[i]!.path)).toBe(i + 1);
    }
    expect(rows.indexOfPath("pkg/does-not-exist.ts")).toBe(-1);
  });

  it("breaks primary-weight ties by tertiary case order and preserves stability for >32 tied names", () => {
    // 64 permutations of "abcdef" differing only in case, plus duplicates with distinct paths.
    const entries: ExplorerEntry[] = [];
    for (let mask = 63; mask >= 0; mask--) {
      let name = "";
      for (let bit = 0; bit < 6; bit++) {
        const ch = String.fromCharCode(97 + bit);
        name += (mask & (1 << bit)) !== 0 ? ch.toUpperCase() : ch;
      }
      entries.push(makeEntry(name, "file", `${name}-first`));
      entries.push(makeEntry(name, "file", `${name}-second`));
    }

    const expected = baselineSortByName(entries);
    const rows = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([[".", { path: ".", entries }]]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    const actual = Array.from({ length: rows.length }, (_, i) => rows.at(i).entry);
    expect(actual).toEqual(expected);
  });

  it("matches localeCompare exactly for large listings containing Unicode, combining marks, and control chars", () => {
    const specialNames = [
      "e\u0301",
      "é",
      "E\u0301",
      "É",
      "e",
      "E",
      "a\u0301",
      "A\u0301",
      "a\u0301b",
      "Ab",
      "ac",
      "café",
      "cafe",
      "résumé.pdf",
      "resume.pdf",
      "=\u0338",
      "=",
      ">",
      "a\x00b",
      "a\tb",
      "ab",
      "日本語.txt",
      "🚀.md",
    ];
    const entries: ExplorerEntry[] = [];
    for (let i = 0; i < 80; i++) {
      const name = i < specialNames.length ? specialNames[i]! : `item-${(i * 53) % 97}.ts`;
      const kind: ExplorerEntry["kind"] = i % 5 === 0 ? "directory" : "file";
      entries.push(makeEntry(name, kind, `${name}#${i}`));
    }

    const expected = baselineSortByName(entries);
    const rows = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([[".", { path: ".", entries }]]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });

    const actual = Array.from({ length: rows.length }, (_, i) => rows.at(i).entry);
    expect(actual).toEqual(expected);
    for (let i = 0; i < expected.length; i++) {
      expect(rows.indexOfPath(expected[i]!.path)).toBe(i);
    }
  });

  it("handles directory-only, file-only, and empty listings in indexOfPath", () => {
    const dirOnly = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([
        [
          ".",
          {
            path: ".",
            entries: [makeDirectoryEntry("alpha", "alpha"), makeDirectoryEntry("beta", "beta")],
          },
        ],
      ]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });
    expect(dirOnly.indexOfPath("beta")).toBe(1);
    expect(dirOnly.indexOfPath("missing.ts")).toBe(-1);

    const fileOnly = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([
        [".", { path: ".", entries: [makeEntry("a.ts", "file"), makeEntry("b.ts", "file")] }],
      ]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });
    expect(fileOnly.indexOfPath("a.ts")).toBe(0);
    expect(fileOnly.indexOfPath("b.ts")).toBe(1);
    expect(fileOnly.indexOfPath("missing")).toBe(-1);

    const empty = indexExplorerTree({
      directories: new Map<string, ExplorerDirectory>([[".", { path: ".", entries: [] }]]),
      expandedPaths: new Set(["."]),
      sortOption: "name",
      showHiddenFiles: true,
    });
    expect(empty.indexOfPath("anything")).toBe(-1);
  });
});
