import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile, lstat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import {
  listCommitPathComparison,
  listComparison,
  partitionWorktreeInputs,
  sortComparisonFiles,
  type Comparison,
  type WorktreeInput,
} from "./git.js";

test("working tree comparisons preserve staged deletions whose file remains on disk", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-comparison-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "x.ts"), "const value = 1;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    git("rm", "--cached", "x.ts");
    await writeFile(join(cwd, "x.ts"), "const value = 2;\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: false,
    });
    expect(comparison.files.map((file) => file.entry)).toEqual([
      {
        path: "x.ts",
        oldPath: null,
        change: "modified",
        content: "text",
        additions: 1,
        deletions: 1,
        body: true,
      },
    ]);
    const body = await readBody(comparison);
    expect(body.body.hunks[0].lines).toEqual([
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "remove", content: "const value = 1;" },
      { type: "add", content: "const value = 2;" },
    ]);
    expect(comparison.metrics.highlightCalls).toBe(0);
    await comparison.close();
    expect(git("diff", "--cached", "--name-status")).toBe("D\tx.ts");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("supports empty trees, unborn HEAD, staged and unstaged comparisons", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-endpoints-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "x.ts"), "const value = 1;\n");
    const unborn = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
    });
    expect(unborn.files.map((file) => file.entry.path)).toEqual(["x.ts"]);
    await unborn.close();
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const empty = await listComparison({
      cwd,
      base: { kind: "empty" },
      head: { kind: "rev", rev: "HEAD" },
    });
    expect(empty.files[0].entry.change).toBe("added");
    await empty.close();
    await writeFile(join(cwd, "x.ts"), "const value = 2;\n");
    git("add", ".");
    const indexPath = join(cwd, ".git", "index");
    const originalIndex = await readFile(indexPath);
    const originalMtime = (await lstat(indexPath, { bigint: true })).mtimeNs;
    const staged = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "index" },
      highlight: false,
    });
    expect(await readFile(indexPath)).toEqual(originalIndex);
    expect((await lstat(indexPath, { bigint: true })).mtimeNs).toBe(originalMtime);
    const stagedSha = staged.headSha;
    expect(staged.files[0].entry).toMatchObject({ additions: 1, deletions: 1 });
    await staged.close();
    await writeFile(join(cwd, "x.ts"), "const value = 3;\n");
    const unstaged = await listComparison({
      cwd,
      base: { kind: "index" },
      head: { kind: "worktree" },
      highlight: false,
    });
    expect(unstaged.baseSha).toBe(stagedSha);
    const record = await readBody(unstaged);
    expect(record.body.hunks[0].lines).toContainEqual({
      type: "remove",
      content: "const value = 2;",
    });
    await unstaged.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each([
  { name: "index to working tree", base: { kind: "index" } as const },
  {
    name: "commit to working tree with a file removed from the index",
    base: { kind: "rev", rev: "HEAD" } as const,
  },
])("$name sees a same-size edit saved in the timestamp tick it was staged", async ({ base }) => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-racy-index-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const file = join(cwd, "x.ts");
  const indexPath = join(cwd, ".git", "index");
  const tick = new Date("2026-01-01T00:00:00Z");
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    // Only mtime, size, and inode tell this edit apart; ctime always moves.
    git("config", "core.trustctime", "false");
    await writeFile(file, "const value = 1;\n");
    await writeFile(join(cwd, "y.ts"), "const kept = 1;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    await writeFile(file, "const value = 2;\n");
    await utimes(file, tick, tick);
    git("add", "x.ts");
    if (base.kind === "rev") {
      git("-c", "commit.gpgsign=false", "commit", "-m", "staged");
      // A file on disk and in the base commit but absent from the index
      // selects the private index for commit to working tree comparisons.
      git("rm", "--cached", "y.ts");
    }
    // The index is written in the tick the file was staged, and the file is
    // saved again with the same size within that tick.
    await utimes(indexPath, tick, tick);
    await writeFile(file, "const value = 3;\n");
    await utimes(file, tick, tick);
    expect(git("diff", "--name-only")).toBe("x.ts");
    const originalIndex = await readFile(indexPath);
    const originalMtime = (await lstat(indexPath, { bigint: true })).mtimeNs;

    const comparison = await listComparison({
      cwd,
      base,
      head: { kind: "worktree" },
      highlight: false,
    });
    expect(comparison.files.map((entry) => entry.entry.path)).toEqual(["x.ts"]);
    const record = await readBody(comparison);
    expect(record.body.hunks[0].lines).toEqual([
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "remove", content: "const value = 2;" },
      { type: "add", content: "const value = 3;" },
    ]);
    await comparison.close();
    expect(await readFile(indexPath)).toEqual(originalIndex);
    expect((await lstat(indexPath, { bigint: true })).mtimeNs).toBe(originalMtime);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("lists oversized untracked files without treating their truncated contents as additions", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-large-file-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "README"), "base\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    await writeFile(join(cwd, "huge.ts"), Buffer.alloc(2 * 1024 * 1024, 120));
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
    });
    expect(comparison.files[0].entry).toMatchObject({
      path: "huge.ts",
      additions: 0,
      deletions: 0,
      content: "text",
    });
    expect(await comparison.read(comparison.files[0])).toEqual({ kind: "too_large" });
    await comparison.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("preserves highlighting context outside the emitted hunks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-highlight-context-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    const lines = [
      "/*",
      ...Array.from({ length: 30 }, (_, index) => `comment ${index}`),
      "*/",
      "export const value = 1;",
    ];
    await writeFile(join(cwd, "x.ts"), lines.join("\n") + "\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    lines[15] = "new comment";
    await writeFile(join(cwd, "x.ts"), lines.join("\n") + "\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
    });
    const record = await readBody(comparison);
    expect(record.body.hunks[0].lines.find((line) => line.type === "add")).toMatchObject({
      content: "new comment",
      runs: [{ style: "comment", length: 11 }],
    });
    await comparison.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("reads patches independently of repository color and prefix presentation settings", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-presentation-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "x.ts"), "before\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    git("config", "color.ui", "always");
    git("config", "diff.noprefix", "true");
    await writeFile(join(cwd, "x.ts"), "after\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: false,
    });
    const record = await readBody(comparison);
    expect(record.body.hunks).toHaveLength(1);
    expect(record.body.hunks[0].lines).toContainEqual({ type: "add", content: "after" });
    await comparison.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("preserves blank context lines and highlighting when diff.suppressBlankEmpty is true", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-suppress-blank-empty-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "app.ts"), "const a = 1;\n\nconst b = 2;\nconst c = 3;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    git("config", "diff.suppressBlankEmpty", "true");
    await writeFile(join(cwd, "app.ts"), "const a = 1;\n\nconst b = 99;\nconst c = 3;\n");

    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: true,
    });
    const record = await readBody(comparison);
    expect(record.body.hunks).toHaveLength(1);
    expect(record.body.hunks[0].lines.map(({ type, content }) => ({ type, content }))).toEqual([
      { type: "header", content: "@@ -1,4 +1,4 @@" },
      { type: "context", content: "const a = 1;" },
      { type: "context", content: "" },
      { type: "remove", content: "const b = 2;" },
      { type: "add", content: "const b = 99;" },
      { type: "context", content: "const c = 3;" },
    ]);
    const addedLine = record.body.hunks[0].lines.find(
      (line) => line.type === "add" && line.content === "const b = 99;",
    );
    expect(addedLine?.runs?.length).toBeGreaterThan(0);
    await comparison.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("merge-base index comparisons resolve against HEAD while reporting both endpoint SHAs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-index-merge-base-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "README"), "base\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const common = git("rev-parse", "HEAD");
    git("checkout", "-b", "side");
    await writeFile(join(cwd, "side.txt"), "side\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "side");
    const side = git("rev-parse", "HEAD");
    git("checkout", "main");
    await writeFile(join(cwd, "main.txt"), "main\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "main");
    await writeFile(join(cwd, "staged.txt"), "staged\n");
    git("add", "staged.txt");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "side" },
      head: { kind: "index" },
      mergeBase: true,
    });
    expect(comparison.baseSha).toBe(side);
    expect(comparison.mergeBaseSha).toBe(common);
    expect(comparison.files.map((file) => file.entry.path)).toEqual(["main.txt", "staged.txt"]);
    await comparison.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

async function readBody(comparison: Comparison) {
  const record = await comparison.read(comparison.files[0]);
  if (record.kind !== "ready") throw new Error("Expected a readable file body");
  return record;
}

test.each(["worktree", "index", "rev"] as const)(
  "%s whitespace filtering omits spacing-only edits and retains meaningful edits",
  async (headKind) => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-whitespace-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await writeFile(join(cwd, "a.ts"), "const x = 1;\n");
      await writeFile(join(cwd, "b.txt"), "before\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();
      await writeFile(join(cwd, "a.ts"), "const  x = 1;\n");
      await writeFile(join(cwd, "b.txt"), "after\n");
      if (headKind !== "worktree") git("add", ".");
      if (headKind === "rev") git("-c", "commit.gpgsign=false", "commit", "-m", "edit");
      const head = headKind === "rev" ? { kind: "rev" as const, rev: "HEAD" } : { kind: headKind };
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: base },
        head,
        ignoreWhitespace: true,
        highlight: false,
      });
      expect(comparison.files.map((file) => file.entry.path)).toEqual(["b.txt"]);
      await comparison.close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "comparison roots preserve trailing folder spaces",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "diff-space-"));
    const cwd = join(root, "repo ");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cwd);
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd });
      const { worktreeRoot } = await import("./git.js");
      expect(await worktreeRoot(cwd)).toBe(cwd);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["worktree", "index", "rev"] as const)(
  "%s rename reads select the destination when the old path becomes a directory",
  async (headKind) => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-rename-directory-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const { mkdir } = await import("node:fs/promises");
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      await writeFile(join(cwd, "a.txt"), "original line\n".repeat(16));
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      git("mv", "a.txt", "z.txt");
      await writeFile(join(cwd, "z.txt"), "original line\n".repeat(16) + "renamed line\n");
      await mkdir(join(cwd, "a.txt"));
      await writeFile(join(cwd, "a.txt", "child.txt"), "replacement line\n");
      const binaryPath = ":binary\tfile\n.bin";
      await writeFile(join(cwd, binaryPath), Buffer.from([0, 42]));
      git("add", ".");
      if (headKind === "rev") git("-c", "commit.gpgsign=false", "commit", "-m", "rename");
      const head = headKind === "rev" ? { kind: "rev" as const, rev: "HEAD" } : { kind: headKind };
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: base },
        head,
        highlight: false,
      });
      try {
        const file = comparison.files.find((candidate) => candidate.entry.path === "z.txt");
        if (!file) throw new Error("Missing rename");
        expect(
          comparison.files.find(({ entry }) => entry.path === binaryPath)?.entry,
        ).toMatchObject({
          content: "binary",
          additions: 0,
          deletions: 0,
          body: false,
        });
        expect(file.entry.additions).toBe(1);
        expect(file.entry.oldPath).toBe("a.txt");
        const record = await comparison.read(file);
        if (record.kind !== "ready") throw new Error("Expected readable rename");
        const lines = record.body.hunks.flatMap((hunk) => hunk.lines.map((line) => line.content));
        expect(lines).toContain("renamed line");
        expect(lines).not.toContain("replacement line");
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a dangling untracked symlink exposes its target text alongside tracked changes",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-dangling-link-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const { symlink } = await import("node:fs/promises");
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      await writeFile(join(cwd, "a.txt"), "before\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      await writeFile(join(cwd, "a.txt"), "after\n");
      await symlink("not-created-yet", join(cwd, "link"));
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: "HEAD" },
        head: { kind: "worktree" },
        highlight: false,
      });
      try {
        expect(comparison.files.map((file) => file.entry.path)).toEqual(["a.txt", "link"]);
        const record = await comparison.read(comparison.files[1]);
        if (record.kind !== "ready") throw new Error("Expected link body");
        expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual({
          type: "add",
          content: "not-created-yet",
        });
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("lists full line counts for short and long untracked text and omits binary bodies", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-untracked-text-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "-b", "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    await writeFile(join(cwd, "short.txt"), "é\nlast");
    await writeFile(join(cwd, "long.txt"), "line\n".repeat(5000));
    await writeFile(join(cwd, "binary.bin"), Buffer.from([12, 0, 42]));
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: false,
    });
    try {
      expect(
        comparison.files.map(({ entry }) => [entry.path, entry.additions, entry.body]),
      ).toEqual([
        ["binary.bin", 0, false],
        ["long.txt", 5000, true],
        ["short.txt", 2, true],
      ]);
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("untracked nested repositories do not hide tracked edits", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-nested-repository-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const { mkdir } = await import("node:fs/promises");
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(cwd, "a.txt"), "before\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    await writeFile(join(cwd, "a.txt"), "after\n");
    await mkdir(join(cwd, "nested"));
    git("-C", "nested", "init");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: false,
    });
    try {
      expect(comparison.files.map((file) => file.entry.path)).toEqual(["a.txt"]);
      const record = await readBody(comparison);
      expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual({
        type: "add",
        content: "after",
      });
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each(["worktree", "index", "rev"] as const)(
  "%s preserves hunks for paths containing a patch prefix delimiter",
  async (headKind) => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-path-delimiter-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const { mkdir } = await import("node:fs/promises");
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      await mkdir(join(cwd, "dir b"));
      await writeFile(join(cwd, "dir b", "file.txt"), "before\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      await writeFile(join(cwd, "dir b", "file.txt"), "after\n");
      if (headKind !== "worktree") git("add", ".");
      if (headKind === "rev") git("-c", "commit.gpgsign=false", "commit", "-m", "edit");
      const head = headKind === "rev" ? { kind: "rev" as const, rev: "HEAD" } : { kind: headKind };
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: base },
        head,
        highlight: false,
      });
      try {
        expect(comparison.files[0].entry.path).toBe("dir b/file.txt");
        const record = await readBody(comparison);
        expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual({
          type: "add",
          content: "after",
        });
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("highlighted BOM source content survives the production frame codec", async () => {
  const { encodeDiffFrame, decodeDiffFrame } =
    await import("@getpaseo/protocol/binary-frames/index");
  const cwd = await mkdtemp(join(tmpdir(), "diff-bom-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "-b", "main");
    await writeFile(join(cwd, "bom.ts"), "\uFEFFexport const value = 1;\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "empty" },
      head: { kind: "worktree" },
    });
    try {
      const record = await readBody(comparison);
      const frame = { opcode: 0x41 as const, slot: 0, revision: 1, files: [record.body] };
      expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
      expect(
        record.body.hunks
          .flatMap((hunk) => hunk.lines)
          .some((line) => line.content.startsWith("\uFEFF")),
      ).toBe(true);
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "symlink replacement retains both patch sections",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-type-change-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const { symlink, unlink } = await import("node:fs/promises");
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      await symlink("old-target", join(cwd, "file.txt"));
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      await unlink(join(cwd, "file.txt"));
      await writeFile(join(cwd, "file.txt"), "replacement contents\n");
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: "HEAD" },
        head: { kind: "worktree" },
        highlight: false,
      });
      try {
        expect(comparison.files[0].entry).toMatchObject({ additions: 1, deletions: 1 });
        const record = await readBody(comparison);
        expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toEqual(
          expect.arrayContaining([
            { type: "remove", content: "old-target" },
            { type: "add", content: "replacement contents" },
          ]),
        );
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "highlighted symlink replacements use stored link text instead of target contents",
  async () => {
    const { encodeDiffFrame, decodeDiffFrame } =
      await import("@getpaseo/protocol/binary-frames/index");
    const cwd = await mkdtemp(join(tmpdir(), "diff-highlighted-link-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
    const { symlink, unlink } = await import("node:fs/promises");
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      await writeFile(join(cwd, "file.ts"), "export const old = 1;\n");
      await writeFile(join(cwd, "target.ts"), "export const entirelyDifferentLength = 2;\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      await unlink(join(cwd, "file.ts"));
      await symlink("target.ts", join(cwd, "file.ts"));
      const comparison = await listComparison({
        cwd,
        base: { kind: "rev", rev: "HEAD" },
        head: { kind: "worktree" },
      });
      try {
        const record = await readBody(comparison);
        expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual(
          expect.objectContaining({ type: "add", content: "target.ts" }),
        );
        const frame = { opcode: 0x41 as const, slot: 0, revision: 1, files: [record.body] };
        expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("files removed between listing and highlighting retain their deletion patch", async () => {
  const { encodeDiffFrame, decodeDiffFrame } =
    await import("@getpaseo/protocol/binary-frames/index");
  const cwd = await mkdtemp(join(tmpdir(), "diff-source-disappeared-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(cwd, "a.ts"), "export const old = 1;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    await writeFile(join(cwd, "a.ts"), "export const old = 2;\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
    });
    try {
      expect(comparison.files[0].entry.change).toBe("modified");
      await rm(join(cwd, "a.ts"));
      const record = await readBody(comparison);
      expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual(
        expect.objectContaining({ type: "remove", content: "export const old = 1;" }),
      );
      const frame = { opcode: 0x41 as const, slot: 0, revision: 1, files: [record.body] };
      expect(decodeDiffFrame(encodeDiffFrame(frame))).toEqual(frame);
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a batched oversized tracked patch does not hide its small sibling", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-batch-budget-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(cwd, "a.txt"), "before\n");
    await writeFile(join(cwd, "b.txt"), "before\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    await writeFile(join(cwd, "a.txt"), "oversized\n".repeat(1024 * 1024));
    await writeFile(join(cwd, "b.txt"), "after\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      highlight: false,
    });
    try {
      expect(await comparison.read(comparison.files[0])).toEqual({ kind: "too_large" });
      const sibling = await comparison.read(comparison.files[1]);
      if (sibling.kind !== "ready") throw new Error("Expected readable sibling");
      expect(sibling.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual({
        type: "add",
        content: "after",
      });
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("replacing a submodule with a regular file preserves its replacement body", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-gitlink-replacement-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const { mkdir } = await import("node:fs/promises");
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await mkdir(join(cwd, "sub"));
    git("-C", "sub", "init", "-b", "main");
    git("-C", "sub", "config", "user.name", "Test");
    git("-C", "sub", "config", "user.email", "test@example.com");
    await writeFile(join(cwd, "sub", "a.txt"), "base\n");
    git("-C", "sub", "add", ".");
    git("-C", "sub", "-c", "commit.gpgsign=false", "commit", "-m", "base");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "record submodule");
    await rm(join(cwd, "sub"), { recursive: true, force: true });
    await writeFile(join(cwd, "sub"), "replacement contents\n");
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
    });
    try {
      const record = await readBody(comparison);
      expect(record.body.hunks.flatMap((hunk) => hunk.lines)).toContainEqual(
        expect.objectContaining({ type: "add", content: "replacement contents" }),
      );
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each([
  { ignoreWhitespace: false, after: "export const value = 2;\n", files: ["a.ts"] },
  { ignoreWhitespace: true, after: "export  const value = 1;\n", files: [] },
])(
  "interpretation checks ignore content edits but detect new binary attributes, whitespace=$ignoreWhitespace",
  async ({ ignoreWhitespace, after, files }) => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-interpretation-check-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-b", "main");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      git("config", "core.autocrlf", "false");
      await writeFile(join(cwd, "a.ts"), "export const value = 1;\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const base = git("rev-parse", "HEAD");
      await writeFile(join(cwd, "a.ts"), after);
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "edit");
      const compare = {
        cwd,
        base: { kind: "rev" as const, rev: base },
        head: { kind: "rev" as const, rev: git("rev-parse", "HEAD") },
        ignoreWhitespace,
        highlight: false,
      };
      const comparison = await listComparison(compare);
      try {
        expect(comparison.files.map((file) => file.entry.path)).toEqual(files);
        expect(await comparison.hasInterpretationChanged()).toBe(false);
        await writeFile(join(cwd, "a.ts"), "uncommitted content\n");
        expect(await comparison.hasInterpretationChanged()).toBe(false);
        await writeFile(join(cwd, ".gitattributes"), "a.ts -diff\n");
        expect(await comparison.hasInterpretationChanged()).toBe(true);
        const fresh = await listComparison(compare);
        try {
          expect(fresh.files.map((file) => file.entry)).toEqual([
            expect.objectContaining({ path: "a.ts", content: "binary" }),
          ]);
        } finally {
          await fresh.close();
        }
      } finally {
        await comparison.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("an uninitialized submodule below a bare repository layout does not fail the comparison", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-uninitialized-submodule-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const { mkdir } = await import("node:fs/promises");
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(cwd, "README.md"), "base\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("update-index", "--add", "--cacheinfo", `160000,${base},vendor/sub`);
    git("-c", "commit.gpgsign=false", "commit", "-m", "record submodule");
    // `vendor/` holds files shaped like a bare repository; git discovery from the
    // uninitialized `vendor/sub` would stop there before reaching the superproject.
    git("init", "--bare", "-q", "vendor");
    await mkdir(join(cwd, "vendor", "sub"));
    const comparison = await listComparison({
      cwd,
      base: { kind: "rev", rev: base },
      head: { kind: "worktree" },
      highlight: false,
    });
    try {
      expect(comparison.files.map((file) => [file.entry.path, file.entry.change])).toContainEqual([
        "vendor/sub",
        "added",
      ]);
    } finally {
      await comparison.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("scopes modified commit files while preserving cross-directory renames", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-commit-path-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const { mkdir } = await import("node:fs/promises");
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(cwd, "edited.txt"), "before\n");
    await writeFile(join(cwd, "original.txt"), "renamed contents\n");
    await writeFile(join(cwd, "unrelated.txt"), "old\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const base = git("rev-parse", "HEAD");
    await writeFile(join(cwd, "edited.txt"), "after\n");
    await writeFile(join(cwd, "unrelated.txt"), "new\n");
    await mkdir(join(cwd, "moved"));
    git("mv", "original.txt", "moved/renamed.txt");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "edit and rename");
    const head = git("rev-parse", "HEAD");
    const edited = await listCommitPathComparison(cwd, head, base, "edited.txt");
    expect(edited.files.map((file) => file.entry.path)).toEqual(["edited.txt"]);
    expect((await readBody(edited)).body.hunks[0].lines).toContainEqual({
      type: "add",
      content: "after",
    });
    await edited.close();
    const wrongHint = await listCommitPathComparison(cwd, head, base, "edited.txt", true);
    expect((await readBody(wrongHint)).body.hunks[0].lines).toContainEqual({
      type: "add",
      content: "after",
    });
    await wrongHint.close();
    const renamed = await listCommitPathComparison(cwd, head, base, "moved/renamed.txt", true);
    expect(
      renamed.files.find((file) => file.entry.path === "moved/renamed.txt")?.entry,
    ).toMatchObject({
      change: "renamed",
      oldPath: "original.txt",
    });
    expect(renamed.files).toHaveLength(1);
    expect(await renamed.read(renamed.files[0]!, { maxPatchBytes: 1 })).toEqual({
      kind: "too_large",
    });
    expect(await renamed.read(renamed.files[0]!)).toMatchObject({
      kind: "ready",
      body: { path: "moved/renamed.txt", hunks: [] },
    });
    await renamed.close();
    const oldName = await listCommitPathComparison(cwd, head, base, "original.txt");
    expect(oldName.files).toEqual([]);
    await oldName.close();

    // Two destination paths make the single-pair shortcut unsafe. Preserve
    // Git's global match and report the other file as an ordinary addition.
    await writeFile(join(cwd, "moved", "extra.txt"), "unrelated addition\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "also add a file");
    const ambiguous = await listCommitPathComparison(
      cwd,
      git("rev-parse", "HEAD"),
      base,
      "moved/renamed.txt",
    );
    expect(ambiguous.files.map((file) => [file.entry.path, file.entry.oldPath])).toEqual([
      ["moved/renamed.txt", "original.txt"],
    ]);
    await ambiguous.close();

    // Add another identical source and destination across different directories.
    // Git's association for identical blobs is compared with the full diff.
    git("checkout", "--detach", base);
    await writeFile(join(cwd, "second-source.txt"), "renamed contents\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "two identical sources");
    const twoSources = git("rev-parse", "HEAD");
    await mkdir(join(cwd, "moved"));
    git("mv", "original.txt", "moved/renamed.txt");
    git("mv", "second-source.txt", "moved/second-target.txt");
    git("-c", "commit.gpgsign=false", "commit", "-m", "two identical renames");
    const twoDestinations = git("rev-parse", "HEAD");
    const full = await listComparison({
      cwd,
      base: { kind: "rev", rev: twoSources },
      head: { kind: "rev", rev: twoDestinations },
    });
    await Promise.all(
      full.files.map(async (file) => {
        const one = await listCommitPathComparison(
          cwd,
          twoDestinations,
          twoSources,
          file.entry.path,
        );
        expect(one.files.map((candidate) => candidate.entry)).toEqual([file.entry]);
        await one.close();
      }),
    );
    await full.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("retains counts for oversized root and modified commit patches", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "diff-large-root-patch-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    const line = "x".repeat(1000) + "\n";
    const lines = 22_000;
    await writeFile(join(cwd, "oversized.txt"), line.repeat(lines));
    await writeFile(join(cwd, "small.txt"), "first line\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "root");
    const head = git("rev-parse", "HEAD");
    const oversized = await listCommitPathComparison(cwd, head, undefined, "oversized.txt");
    expect(oversized.files[0]?.entry).toMatchObject({ change: "added", additions: lines });
    expect(await oversized.read(oversized.files[0]!)).toEqual({ kind: "too_large" });
    await oversized.close();
    const small = await listCommitPathComparison(cwd, head, undefined, "small.txt");
    expect((await readBody(small)).body.hunks[0].lines).toContainEqual({
      type: "add",
      content: "first line",
    });
    await small.close();
    const absent = await listCommitPathComparison(cwd, head, undefined, "missing.txt");
    expect(absent.files).toEqual([]);
    await absent.close();
    await writeFile(join(cwd, "oversized.txt"), line.repeat(lines * 2));
    git("add", "oversized.txt");
    git("-c", "commit.gpgsign=false", "commit", "-m", "append large patch");
    const modified = await listCommitPathComparison(
      cwd,
      git("rev-parse", "HEAD"),
      head,
      "oversized.txt",
    );
    expect(modified.files[0]?.entry).toMatchObject({ change: "modified", additions: lines });
    expect(await modified.read(modified.files[0]!)).toEqual({ kind: "too_large" });
    await modified.close();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("sortComparisonFiles handles empty, single-element, ASCII, Unicode, and ties identically to localeCompare", () => {
  expect(sortComparisonFiles([])).toEqual([]);

  const single = [{ entry: { path: "only.ts" }, id: 1 }];
  expect(sortComparisonFiles(single)).toBe(single);
  expect(single).toEqual([{ entry: { path: "only.ts" }, id: 1 }]);

  const paths = [
    "src/z.ts",
    "src/a.ts",
    "src/A.ts",
    "src/ä.ts",
    "src/café.ts",
    "src/cafe.ts",
    "src/b-file.ts",
    "src/b_file.ts",
    "src/file10.ts",
    "src/file2.ts",
    "src/日本語/index.ts",
    "src/中文/index.ts",
    "src/a.ts",
    "",
    "README.md",
  ];
  const baseline = paths.map((path, index) => ({ entry: { path }, index }));
  const optimized = paths.map((path, index) => ({ entry: { path }, index }));

  baseline.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
  const returned = sortComparisonFiles(optimized);

  expect(returned).toBe(optimized);
  expect(optimized).toEqual(baseline);

  const simpleUnsorted = [
    "src/z-1.ts",
    "src/a.ts",
    "src/a-0.ts",
    "src/a/0.ts",
    "src/a.0.ts",
    "src/a.ts",
    "packages/server/index.ts",
  ];
  const simpleBaseline = simpleUnsorted.map((path, index) => ({ entry: { path }, index }));
  const simpleOptimized = simpleUnsorted.map((path, index) => ({ entry: { path }, index }));
  simpleBaseline.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
  expect(sortComparisonFiles(simpleOptimized)).toBe(simpleOptimized);
  expect(simpleOptimized).toEqual(simpleBaseline);

  // Already-sorted simple ASCII fast path preserves exact order without mutating order
  const alreadySorted = simpleOptimized.slice();
  expect(sortComparisonFiles(alreadySorted)).toBe(alreadySorted);
  expect(alreadySorted).toEqual(simpleBaseline);
});

test("partitionWorktreeInputs partitions hashed, literal, and empty entries identically to baseline", () => {
  const emptyResult = partitionWorktreeInputs(new Set(), new Map());
  expect(emptyResult.paths).toEqual([]);
  expect(emptyResult.hashedPaths).toEqual(new Set());
  expect(emptyResult.literalContent).toEqual(new Map());

  const singleResult = partitionWorktreeInputs(
    new Set(["a.ts"]),
    new Map<string, WorktreeInput>([
      ["a.ts", { oldMode: "100644", oldBlob: "abc", hashed: true, literal: null }],
    ]),
  );
  expect(singleResult.paths).toEqual(["a.ts"]);
  expect(singleResult.hashedPaths).toEqual(new Set(["a.ts"]));
  expect(singleResult.literalContent).toEqual(new Map());

  const worktreeInputs = new Map<string, WorktreeInput>([
    ["src/a.ts", { oldMode: "100644", oldBlob: "111", hashed: true, literal: null }],
    ["src/deleted.ts", { oldMode: "100644", oldBlob: "222", hashed: false, literal: null }],
    ["src/link", { oldMode: null, oldBlob: null, hashed: false, literal: "symlink:target.ts" }],
    ["sub/mod", { oldMode: "160000", oldBlob: "333", hashed: false, literal: "submodule:clean" }],
    ["src/empty-literal", { oldMode: null, oldBlob: null, hashed: false, literal: "" }],
    ["src/both", { oldMode: null, oldBlob: null, hashed: true, literal: "literal-and-hashed" }],
  ]);

  const sortedPaths = new Set([
    "",
    "src/a.ts",
    "src/both",
    "src/deleted.ts",
    "src/empty-literal",
    "src/link",
    "sub/mod",
  ]);
  const unsortedPaths = new Set([
    "sub/mod",
    "src/link",
    "src/a.ts",
    "",
    "src/deleted.ts",
    "src/both",
    "src/empty-literal",
  ]);

  const baselineFor = (interpretationPaths: ReadonlySet<string>) => ({
    paths: [...interpretationPaths].sort(),
    hashedPaths: new Set(
      [...worktreeInputs].filter(([, input]) => input.hashed).map(([path]) => path),
    ),
    literalContent: new Map(
      [...worktreeInputs].flatMap(([path, input]) =>
        input.literal === null ? [] : [[path, input.literal] as const],
      ),
    ),
  });

  const sortedActual = partitionWorktreeInputs(sortedPaths, worktreeInputs);
  const sortedExpected = baselineFor(sortedPaths);
  expect(sortedActual.paths).toEqual(sortedExpected.paths);
  expect([...sortedActual.hashedPaths]).toEqual([...sortedExpected.hashedPaths]);
  expect([...sortedActual.literalContent]).toEqual([...sortedExpected.literalContent]);

  const unsortedActual = partitionWorktreeInputs(unsortedPaths, worktreeInputs);
  const unsortedExpected = baselineFor(unsortedPaths);
  expect(unsortedActual.paths).toEqual(unsortedExpected.paths);
  expect([...unsortedActual.hashedPaths]).toEqual([...unsortedExpected.hashedPaths]);
  expect([...unsortedActual.literalContent]).toEqual([...unsortedExpected.literalContent]);
});

test("synthesizeUntrackedTextDiff matches git diff --no-index hunks and byte lengths", async () => {
  const { synthesizeUntrackedTextDiff } = await import("./git.js");
  const { parseDiff } = await import("../utils/diff-highlighter.js");
  const { buildGitPatchArgs } = await import("../../utils/checkout-git.js");
  const { runGitCommand } = await import("../../utils/run-git-command.js");
  const cwd = await mkdtemp(join(tmpdir(), "diff-synth-untracked-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd });
    const cases: Array<[string, string]> = [
      ["multi.ts", "const a = 1;\nconst b = 2;\n"],
      ["single.ts", "const a = 1;\n"],
      ["single-nonl.ts", "const a = 1;"],
      ["multi-nonl.ts", "const a = 1;\nconst b = 2;"],
      ["empty.txt", ""],
      ["only-nl.txt", "\n"],
      ["two-nl.txt", "\n\n"],
      ["space name.txt", "hello world\n"],
      ["uni-测试.ts", "export const s = '你好';\n"],
    ];
    for (const [name, text] of cases) {
      await writeFile(join(cwd, name), text, "utf8");
      const gitResult = await runGitCommand(
        buildGitPatchArgs("diff", ["--no-index", "--", "/dev/null", name]),
        { cwd, acceptExitCodes: [0, 1] },
      );
      const expectedBytes = Buffer.byteLength(gitResult.stdout);
      const expectedHunks = parseDiff(gitResult.stdout).flatMap((s) => s.hunks);
      const buf = Buffer.from(text, "utf8");
      const synth = synthesizeUntrackedTextDiff(name, buf, expectedBytes, expectedBytes);
      expect(synth.kind).toBe("ready");
      if (synth.kind === "ready") {
        expect(synth.bytes).toBe(expectedBytes);
        expect(synth.hunks).toEqual(expectedHunks);
      }
      const tooLarge = synthesizeUntrackedTextDiff(name, buf, expectedBytes - 1, expectedBytes - 1);
      expect(tooLarge.kind).toBe("too_large");
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("resolveWorktreeRootAndRev resolves root and SHA together and falls back on unborn or invalid refs", async () => {
  const { resolveWorktreeRootAndRev } = await import("./git.js");
  const cwd = await mkdtemp(join(tmpdir(), "diff-resolve-root-rev-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    // Unborn HEAD returns root with null sha
    const unborn = await resolveWorktreeRootAndRev(cwd, "HEAD");
    expect(unborn.sha).toBeNull();
    expect(unborn.cwd).toBeTruthy();

    await writeFile(join(cwd, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "init");
    const headSha = git("rev-parse", "HEAD");

    const resolved = await resolveWorktreeRootAndRev(cwd, "HEAD");
    expect(resolved.sha).toBe(headSha);

    const missing = await resolveWorktreeRootAndRev(cwd, "does-not-exist");
    expect(missing.cwd).toBe(resolved.cwd);
    expect(missing.sha).toBeNull();

    const dashed = await resolveWorktreeRootAndRev(cwd, "--verify");
    expect(dashed.cwd).toBe(resolved.cwd);
    expect(dashed.sha).toBeNull();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
