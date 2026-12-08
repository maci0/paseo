import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";
import { parseDiff } from "../utils/diff-highlighter.js";
import type { ListedFile } from "./git.js";

interface Patch {
  stdout: string;
  truncated: boolean;
}

// Acquire one bounded page lazily. Highlighting and delivery remain per file.
export class Patches {
  private files: ListedFile[];
  private pending = new Map<string, Promise<Map<string, Patch>>>();
  constructor(
    private args: string[],
    private options: GitCommandOptions,
    files: ListedFile[],
  ) {
    this.files = files;
  }
  select(paths: ReadonlySet<string>): void {
    this.files = this.files.filter(
      (file) => paths.has(file.entry.path) && file.source.kind === "tracked" && file.entry.body,
    );
  }
  async read(file: ListedFile, maxBytes: number): Promise<Patch> {
    const existing = this.pending.get(file.entry.path);
    if (existing) return (await existing).get(file.entry.path) ?? { stdout: "", truncated: false };
    const renamed = file.entry.oldPath !== null;
    const index = this.files.indexOf(file);
    const page: ListedFile[] = [file];
    if (!renamed && index >= 0 && file.source.kind === "tracked" && file.entry.body) {
      for (let next = index + 1; next < this.files.length && page.length < 64; next++) {
        const candidate = this.files[next]!;
        if (
          candidate.source.kind === "tracked" &&
          candidate.entry.body &&
          candidate.entry.oldPath === null
        ) {
          page.push(candidate);
        }
      }
    }
    this.pending.clear();
    const reading = this.load(page, maxBytes);
    for (const candidate of page) this.pending.set(candidate.entry.path, reading);
    return (await reading).get(file.entry.path) ?? { stdout: "", truncated: false };
  }

  private async load(files: ListedFile[], maxBytes: number): Promise<Map<string, Patch>> {
    const paths = [
      ...new Set(
        files.flatMap((file) =>
          file.entry.oldPath === null ? [file.entry.path] : [file.entry.oldPath, file.entry.path],
        ),
      ),
    ];
    const result = await runGitCommand(
      [
        ...this.args,
        ...(files[0].entry.oldPath !== null ? ["--diff-filter=RC"] : []),
        "--patch",
        "--",
        ...paths.map((path) => `:(literal)${path}`),
      ],
      {
        ...this.options,
        acceptExitCodes: [0, 1],
        maxOutputBytes: (files.length === 1 ? maxBytes : 8 * maxBytes) + 1,
      },
    );
    if (files.length === 1) return new Map([[files[0].entry.path, result]]);
    if (result.truncated) {
      const middle = Math.ceil(files.length / 2);
      return new Map([
        ...(await this.load(files.slice(0, middle), maxBytes)),
        ...(await this.load(files.slice(middle), maxBytes)),
      ]);
    }
    const patches = new Map<string, Patch>();
    for (const section of result.stdout.split(/(?=^diff --git )/m).filter(Boolean)) {
      const hunkStart = section.indexOf("\n@@ ");
      const parsed = parseDiff(hunkStart < 0 ? section : section.slice(0, hunkStart))[0];
      if (!parsed) throw new Error("Git returned an invalid patch header");
      const previous = patches.get(parsed.path)?.stdout ?? "";
      const stdout = previous + section;
      patches.set(parsed.path, { stdout, truncated: Buffer.byteLength(stdout) > maxBytes });
    }
    return patches;
  }
}
