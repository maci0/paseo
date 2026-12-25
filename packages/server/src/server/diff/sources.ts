import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  readGitFileContents,
  readGitFileContentsWithinBudget,
  readGitFileContentAtRef,
} from "../../utils/git-file-contents.js";
import { HIGHLIGHT_MAX_SOURCE_BYTES, loadHighlightModule } from "../utils/diff-highlighter.js";
import type { ListedFile } from "./git.js";

const WORKTREE_READ_CONCURRENCY = 8;
const WORKTREE_OPEN_FLAGS =
  process.platform === "win32"
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;

interface SourceOptions {
  cwd: string;
  baseSha: string;
  headSha: string | null;
  files: ListedFile[];
}
interface HighlightContext {
  oldFileContent: string | null;
  newFileContent: string | null | undefined;
}

const comparisonPathCollator = new Intl.Collator();
const resolvedComparisonCollation = comparisonPathCollator.resolvedOptions();
const canUseSimpleAsciiPathCompare =
  (resolvedComparisonCollation.locale === "en" ||
    resolvedComparisonCollation.locale.startsWith("en-") ||
    resolvedComparisonCollation.locale === "und") &&
  resolvedComparisonCollation.usage === "sort" &&
  resolvedComparisonCollation.sensitivity === "variant" &&
  !resolvedComparisonCollation.ignorePunctuation &&
  !resolvedComparisonCollation.numeric &&
  resolvedComparisonCollation.collation === "default";
// After this many non-sequential lookups, materialize a path->index map for O(1) lookups
// so one-off reads on large diffs stay O(log N) with zero allocation while multi-file reads stay O(1).
const BUILD_INDEX_MAP_THRESHOLD = 16;

function isSimpleAsciiPath(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if ((code < 45 || code > 57) && (code < 97 || code > 122)) return false;
  }
  return true;
}

function compareComparisonPaths(a: string, b: string): number {
  if (a === b) return 0;
  if (canUseSimpleAsciiPathCompare && isSimpleAsciiPath(a) && isSimpleAsciiPath(b)) {
    return a < b ? -1 : 1;
  }
  return comparisonPathCollator.compare(a, b);
}

// Keep one bounded page of source text; bodies are still highlighted only when requested.
export class HighlightSources {
  private gitPage = -1;
  private gitPending: Promise<Map<string, string | null> | null> | null = null;
  private worktreePage = -1;
  private worktreePending: Promise<Map<string, string | null>> | null = null;
  private lastIndex = -1;
  private lastPathSimpleAscii = false;
  private indexByPath: Map<string, number> | null = null;
  private fallbackLookups = 0;
  constructor(private options: SourceOptions) {}

  async read(
    file: ListedFile,
    checkSizes = false,
    need: { needOld: boolean; needNew: boolean } = { needOld: true, needNew: true },
  ): Promise<HighlightContext> {
    const index = this.findIndex(file);
    if (index < 0) throw new Error("Unknown comparison file");
    const needBase = need.needOld && file.entry.change !== "added";
    const needHead =
      need.needNew && this.options.headSha !== null && file.entry.change !== "deleted";
    const needWorktree =
      need.needNew && this.options.headSha === null && file.entry.change !== "deleted";
    const page = Math.floor(index / 64) * 64;
    const gitPromise = needBase || needHead ? this.getGitPage(page, checkSizes) : null;
    const worktreePromise = needWorktree ? this.getWorktreePage(page) : null;
    const [gitContents, worktreeContents] = await Promise.all([gitPromise, worktreePromise]);
    const oldFileContent = needBase
      ? await this.content(gitContents, this.options.baseSha, file.entry.oldPath ?? file.entry.path)
      : null;
    const newFileContent = await this.resolveNewContent(
      file,
      need.needNew,
      gitContents,
      worktreeContents,
    );
    return { oldFileContent, newFileContent };
  }

  private getGitPage(
    page: number,
    checkSizes: boolean,
  ): Promise<Map<string, string | null> | null> {
    if (this.gitPending === null || this.gitPage !== page) {
      this.gitPage = page;
      this.gitPending = this.loadGitPage(page, checkSizes);
    }
    return this.gitPending;
  }

  private getWorktreePage(page: number): Promise<Map<string, string | null>> {
    if (this.worktreePending === null || this.worktreePage !== page) {
      this.worktreePage = page;
      this.worktreePending = this.loadWorktreePage(page);
    }
    return this.worktreePending;
  }

  private async resolveNewContent(
    file: ListedFile,
    needNew: boolean,
    gitContents: Map<string, string | null> | null,
    worktreeContents: Map<string, string | null> | null,
  ): Promise<string | null | undefined> {
    if (!needNew) return null;
    if (file.entry.change === "deleted") {
      return this.options.headSha !== null ? null : undefined;
    }
    if (this.options.headSha !== null) {
      return this.content(gitContents, this.options.headSha, file.entry.path);
    }
    if (worktreeContents?.has(file.entry.path)) {
      return worktreeContents.get(file.entry.path);
    }
    return readWorktreeHighlightSource(resolve(this.options.cwd, file.entry.path));
  }

  findIndex(file: ListedFile): number {
    const { files } = this.options;
    const len = files.length;
    if (len === 0) return -1;
    const targetPath = file.entry.path;

    if (this.indexByPath !== null) {
      return this.indexByPath.get(targetPath) ?? -1;
    }

    if (this.lastIndex >= 0 && files[this.lastIndex]!.entry.path === targetPath) {
      return this.lastIndex;
    }
    const next = this.lastIndex + 1;
    if (next < len && files[next]!.entry.path === targetPath) {
      const targetSimpleAscii = canUseSimpleAsciiPathCompare && isSimpleAsciiPath(targetPath);
      if (
        next === 0 ||
        this.isStrictlyAfterLast(files[next - 1]!.entry.path, targetPath, targetSimpleAscii)
      ) {
        this.lastIndex = next;
        this.lastPathSimpleAscii = targetSimpleAscii;
        return next;
      }
    }

    if (++this.fallbackLookups >= BUILD_INDEX_MAP_THRESHOLD) {
      return this.buildIndexByPath().get(targetPath) ?? -1;
    }

    return this.binarySearchIndex(targetPath);
  }

  private isStrictlyAfterLast(
    prevPath: string,
    targetPath: string,
    targetSimpleAscii: boolean,
  ): boolean {
    if (this.lastPathSimpleAscii && targetSimpleAscii) return prevPath < targetPath;
    return prevPath !== targetPath && comparisonPathCollator.compare(prevPath, targetPath) < 0;
  }

  private buildIndexByPath(): Map<string, number> {
    const { files } = this.options;
    const indexByPath = new Map<string, number>();
    // Iterate backwards so duplicate exact paths map to their first index, matching binary search.
    for (let i = files.length - 1; i >= 0; i--) {
      indexByPath.set(files[i]!.entry.path, i);
    }
    this.indexByPath = indexByPath;
    return indexByPath;
  }

  private binarySearchIndex(targetPath: string): number {
    const { files } = this.options;
    const len = files.length;
    let low = 0;
    let high = len;
    while (low < high) {
      const middle = low + ((high - low) >>> 1);
      if (compareComparisonPaths(files[middle]!.entry.path, targetPath) < 0) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < len; index++) {
      const path = files[index]!.entry.path;
      if (path === targetPath) {
        this.lastIndex = index;
        this.lastPathSimpleAscii = canUseSimpleAsciiPathCompare && isSimpleAsciiPath(targetPath);
        return index;
      }
      if (compareComparisonPaths(path, targetPath) !== 0) break;
    }
    return -1;
  }

  private async loadGitPage(
    start: number,
    checkSizes: boolean,
  ): Promise<Map<string, string | null> | null> {
    const { files, baseSha, headSha, cwd } = this.options;
    const end = Math.min(start + 64, files.length);
    if (start >= end) return new Map();
    const { isLanguageSupported } = await loadHighlightModule();
    const specs: string[] = [];
    for (let i = start; i < end; i++) {
      const file = files[i]!;
      if (file.entry.content === "binary" || !isLanguageSupported(file.entry.path)) continue;
      if (file.entry.change !== "added" && file.entry.deletions > 0)
        specs.push(`${baseSha}:${file.entry.oldPath ?? file.entry.path}`);
      if (headSha !== null && file.entry.change !== "deleted") {
        specs.push(`${headSha}:${file.entry.path}`);
      }
    }
    return loadGitHighlightContents(cwd, specs, checkSizes);
  }

  private async loadWorktreePage(start: number): Promise<Map<string, string | null>> {
    const { files, cwd } = this.options;
    const end = Math.min(start + 64, files.length);
    if (start >= end) return new Map();
    const { isLanguageSupported } = await loadHighlightModule();
    const worktreePaths: string[] = [];
    for (let i = start; i < end; i++) {
      const file = files[i]!;
      if (
        file.entry.content === "binary" ||
        file.source.kind !== "tracked" ||
        file.entry.change === "deleted" ||
        !isLanguageSupported(file.entry.path)
      ) {
        continue;
      }
      worktreePaths.push(file.entry.path);
    }
    if (worktreePaths.length === 0) return new Map();
    return readWorktreeHighlightSources(cwd, worktreePaths);
  }
  private async content(
    contents: Map<string, string | null> | null,
    ref: string,
    path: string,
  ): Promise<string | null> {
    if (contents === null) return readGitFileContentAtRef(this.options.cwd, ref, path);
    const content = contents.get(`${ref}:${path}`);
    if (content === undefined) return readGitFileContentAtRef(this.options.cwd, ref, path);
    return content;
  }
}

function loadGitHighlightContents(
  cwd: string,
  specs: string[],
  checkSizes: boolean,
): Promise<Map<string, string | null> | null> {
  if (specs.length === 0) return Promise.resolve(new Map<string, string | null>());
  if (checkSizes) {
    return readGitFileContentsWithinBudget(cwd, specs, HIGHLIGHT_MAX_SOURCE_BYTES);
  }
  return readGitFileContents(cwd, specs);
}

async function readWorktreeHighlightSources(
  cwd: string,
  paths: readonly string[],
): Promise<Map<string, string | null>> {
  const results = new Map<string, string | null>();
  let nextIndex = 0;
  const workerCount = Math.min(WORKTREE_READ_CONCURRENCY, paths.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= paths.length) return;
        const filePath = paths[index]!;
        results.set(filePath, await readWorktreeHighlightSource(resolve(cwd, filePath)));
      }
    }),
  );
  return results;
}

async function readWorktreeHighlightSource(absolutePath: string): Promise<string | null> {
  if (process.platform === "win32") {
    try {
      if ((await lstat(absolutePath)).isSymbolicLink()) return await readlink(absolutePath);
    } catch {
      return null;
    }
  }
  let handle;
  try {
    handle = await open(absolutePath, WORKTREE_OPEN_FLAGS);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > HIGHLIGHT_MAX_SOURCE_BYTES) return null;
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, HIGHLIGHT_MAX_SOURCE_BYTES) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    // A full buffer includes the extra byte: the source grew after stat.
    return offset === buffer.length ? null : buffer.toString("utf8", 0, offset);
  } catch (error) {
    if (
      process.platform !== "win32" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ELOOP"
    ) {
      try {
        return await readlink(absolutePath);
      } catch {
        return null;
      }
    }
    return null;
  } finally {
    await handle?.close();
  }
}
