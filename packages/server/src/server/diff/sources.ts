import { HIGHLIGHT_MAX_SOURCE_BYTES, isLanguageSupported } from "@getpaseo/highlight";
import { constants } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import { readGitFileContents, readGitFileContentAtRef } from "../../utils/git-file-contents.js";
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

// Keep one bounded page of source text; bodies are still highlighted only when requested.
export class HighlightSources {
  private indices: Map<string, number>;
  private gitPage = -1;
  private gitPending: Promise<Map<string, string | null> | null> | null = null;
  private worktreePage = -1;
  private worktreePending: Promise<Map<string, string | null>> | null = null;
  constructor(private options: SourceOptions) {
    this.indices = new Map(options.files.map((file, index) => [file.entry.path, index]));
  }
  async read(file: ListedFile): Promise<HighlightContext> {
    const index = this.indices.get(file.entry.path);
    if (index === undefined) throw new Error("Unknown comparison file");
    if (!isLanguageSupported(file.entry.path)) {
      return { oldFileContent: null, newFileContent: null };
    }
    const needBase = file.entry.change !== "added";
    const needHead = this.options.headSha !== null && file.entry.change !== "deleted";
    const needWorktree = this.options.headSha === null && file.entry.change !== "deleted";
    const page = Math.floor(index / 64) * 64;
    const gitPromise = needBase || needHead ? this.getGitPage(page) : null;
    const worktreePromise = needWorktree ? this.getWorktreePage(page) : null;
    const [gitContents, worktreeContents] = await Promise.all([gitPromise, worktreePromise]);
    const oldFileContent = needBase
      ? await this.content(gitContents, this.options.baseSha, file.entry.oldPath ?? file.entry.path)
      : null;
    const newFileContent = await this.resolveNewContent(file, gitContents, worktreeContents);
    return { oldFileContent, newFileContent };
  }

  private getGitPage(page: number): Promise<Map<string, string | null> | null> {
    if (this.gitPending === null || this.gitPage !== page) {
      this.gitPage = page;
      this.gitPending = this.loadGitPage(page);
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
    gitContents: Map<string, string | null> | null,
    worktreeContents: Map<string, string | null> | null,
  ): Promise<string | null | undefined> {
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

  private async loadGitPage(start: number): Promise<Map<string, string | null> | null> {
    const { files, baseSha, headSha, cwd } = this.options;
    const end = Math.min(start + 64, files.length);
    const specs: string[] = [];
    for (let i = start; i < end; i++) {
      const file = files[i]!;
      if (file.entry.content === "binary" || !isLanguageSupported(file.entry.path)) continue;
      if (file.entry.change !== "added") {
        specs.push(`${baseSha}:${file.entry.oldPath ?? file.entry.path}`);
      }
      if (headSha !== null && file.entry.change !== "deleted") {
        specs.push(`${headSha}:${file.entry.path}`);
      }
    }
    if (specs.length === 0) return new Map();
    return readGitFileContents(cwd, specs);
  }

  private async loadWorktreePage(start: number): Promise<Map<string, string | null>> {
    const { files, cwd } = this.options;
    const end = Math.min(start + 64, files.length);
    const worktreePaths: string[] = [];
    for (let i = start; i < end; i++) {
      const file = files[i]!;
      if (
        file.entry.content === "binary" ||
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
    if (content === undefined) throw new Error("Missing comparison source");
    return content;
  }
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
