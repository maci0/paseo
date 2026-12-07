import { HIGHLIGHT_MAX_SOURCE_BYTES } from "@getpaseo/highlight";
import { lstat, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  readGitFileContents,
  readGitFileContentsWithinBudget,
  readGitFileContentAtRef,
} from "../../utils/git-file-contents.js";
import type { ListedFile } from "./git.js";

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
  private page = -1;
  private pending: Promise<Map<string, string | null> | null> | null = null;
  constructor(private options: SourceOptions) {}

  async read(file: ListedFile, checkSizes = false): Promise<HighlightContext> {
    const index = this.findIndex(file);
    if (index < 0) throw new Error("Unknown comparison file");
    const page = Math.floor(index / 64) * 64;
    if (this.pending === null || this.page !== page) {
      this.page = page;
      this.pending = this.load(page, checkSizes);
    }
    const contents = await this.pending;
    const oldFileContent =
      file.entry.change === "added"
        ? null
        : await this.content(contents, this.options.baseSha, file.entry.oldPath ?? file.entry.path);
    let newFileContent: string | null | undefined;
    if (this.options.headSha !== null) {
      newFileContent = await this.content(contents, this.options.headSha, file.entry.path);
    } else if (file.entry.change !== "deleted") {
      const path = resolve(this.options.cwd, file.entry.path);
      newFileContent = await readWorktreeLink(path);
    }
    return { oldFileContent, newFileContent };
  }
  private findIndex(file: ListedFile): number {
    const { files } = this.options;
    let low = 0;
    let high = files.length;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (files[middle]!.entry.path.localeCompare(file.entry.path) < 0) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < files.length; index++) {
      const path = files[index]!.entry.path;
      if (path === file.entry.path) return index;
      if (path.localeCompare(file.entry.path) !== 0) break;
    }
    return -1;
  }

  private async load(
    start: number,
    checkSizes: boolean,
  ): Promise<Map<string, string | null> | null> {
    const specs: string[] = [];
    for (const file of this.options.files.slice(start, start + 64)) {
      if (file.entry.content === "binary") continue;
      if (file.entry.change !== "added")
        specs.push(`${this.options.baseSha}:${file.entry.oldPath ?? file.entry.path}`);
      if (this.options.headSha !== null) specs.push(`${this.options.headSha}:${file.entry.path}`);
    }
    return checkSizes
      ? readGitFileContentsWithinBudget(this.options.cwd, specs, HIGHLIGHT_MAX_SOURCE_BYTES)
      : readGitFileContents(this.options.cwd, specs);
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

async function readWorktreeLink(path: string): Promise<string | undefined> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return await readlink(path);
  } catch {
    // Source context is optional; files can disappear after Git reads the patch.
  }
  return undefined;
}
