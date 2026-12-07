import { createGitOutputFields } from "../../utils/git-output-fields.js";
import { parseGitRevParsePath } from "../../utils/git-rev-parse-path.js";
import { readGitInputs } from "./inputs.js";
import { Patches } from "./patches.js";
import { HighlightSources } from "./sources.js";
import {
  prepareAllChangesIndex,
  PER_FILE_DIFF_MAX_BYTES,
  GIT_PATCH_FORMAT_ARGS,
  inspectUntrackedFile,
  snapshotComparisonIndex,
  resolveCheckoutDiffBase,
  type CheckoutDiffCompare,
} from "../../utils/checkout-git.js";
import { lstat, readFile, readlink } from "node:fs/promises";
import pLimit from "p-limit";
import { join, resolve } from "node:path";
import type { DiffEndpoint, DiffSubscribeRequest } from "@getpaseo/protocol/messages";
import type { DiffEntry, DiffBody } from "@getpaseo/protocol/binary-frames/index";
import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";
import { parseDiff, highlightDiffWithFileContent } from "../utils/diff-highlighter.js";

export type Compare = Omit<DiffSubscribeRequest, "type" | "requestId"> & {
  checkoutBase?: { compare: CheckoutDiffCompare; paseoHome: string };
  rootCommitPath?: string;
};
export interface ComparisonRevisions {
  refs: Map<string, string | null>;
  checkoutBase?: string | null;
}

export function isMovingRevision(rev: string): boolean {
  return !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(rev);
}

export interface ListedFile {
  entry: DiffEntry;
  identity: string;
  source: { kind: "tracked" } | { kind: "untracked"; size: number };
}
interface WorktreeInput {
  /** Comparison-side mode, or null when the file is added/untracked on this side. */
  oldMode: string | null;
  /** Comparison-side blob, or null when the file is added/untracked on this side. */
  oldBlob: string | null;
  /** A regular file whose bytes readGitInputs blob-hashes. */
  hashed: boolean;
  /** Content Git cannot read as a regular file, such as a symlink target or submodule state. */
  literal: string | null;
}
interface ResolvedComparison {
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  comparisonBaseSha: string;
}
export type DiffFileRead = { kind: "ready"; body: DiffBody; bytes: number } | { kind: "too_large" };
export interface Comparison extends Pick<
  ResolvedComparison,
  "baseSha" | "headSha" | "mergeBaseSha"
> {
  files: ListedFile[];
  metrics: { highlightCalls: number };
  close(): Promise<void>;
  selectBodies(paths: ReadonlySet<string>): void;
  hasInterpretationChanged(): Promise<boolean>;
  read(
    file: ListedFile,
    budget?: { remainingBytes?: number; maxPatchBytes?: number },
  ): Promise<DiffFileRead>;
}
export class DiffReadError extends Error {
  constructor(
    readonly code: "INVALID_COMPARE" | "NOT_GIT_REPO" | "REF_NOT_FOUND",
    message: string,
  ) {
    super(message);
  }
}
const EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export function validateCompare(compare: Compare): void {
  if (compare.head.kind === "empty")
    throw new DiffReadError("INVALID_COMPARE", "The head cannot be empty");
  if (compare.base.kind === "worktree")
    throw new DiffReadError("INVALID_COMPARE", "The working tree cannot be the base");
  if (compare.base.kind === "index" && compare.head.kind !== "worktree")
    throw new DiffReadError("INVALID_COMPARE", "An index base requires a working tree head");
  if (compare.mergeBase && compare.base.kind !== "rev")
    throw new DiffReadError("INVALID_COMPARE", "Merge base requires a revision base");
}
export async function worktreeRoot(cwd: string): Promise<string> {
  const result = await runGitCommand(["rev-parse", "--show-toplevel"], {
    cwd,
    acceptExitCodes: [0, 128],
  });
  if (result.exitCode !== 0) throw new DiffReadError("NOT_GIT_REPO", "Not a git repository");
  const root = parseGitRevParsePath(result.stdout);
  if (root === null) throw new DiffReadError("NOT_GIT_REPO", "Git returned no working tree root");
  return resolve(root);
}
async function resolveEndpoint(
  cwd: string,
  endpoint: DiffEndpoint,
  indexFile: string | null,
  revisions?: ComparisonRevisions,
): Promise<string> {
  if (endpoint.kind === "empty") return EMPTY;
  if (endpoint.kind === "index") {
    if (indexFile === null) throw new Error("Index comparisons require an index snapshot");
    const result = await runGitCommand(["write-tree"], {
      cwd,
      envOverlay: { GIT_INDEX_FILE: indexFile },
    });
    return result.stdout.trim();
  }
  const ref = endpoint.kind === "rev" ? endpoint.rev : "HEAD";
  const result = await runGitCommand(
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    {
      cwd,
      acceptExitCodes: [0, 128],
    },
  );
  const sha = result.exitCode === 0 ? result.stdout.trim() : null;
  if (isMovingRevision(ref)) revisions?.refs.set(ref, sha);
  if (sha !== null) return sha;
  if (ref === "HEAD") {
    const unborn = await runGitCommand(["rev-parse", "--verify", "HEAD"], {
      cwd,
      acceptExitCodes: [0, 128],
    });
    if (unborn.exitCode !== 0) return EMPTY;
  }
  throw new DiffReadError("REF_NOT_FOUND", `Revision not found: ${ref}`);
}

function parseDiffStatCount(value: string): number {
  if (!/^\d+$/.test(value)) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

async function readFields(
  args: string[],
  options: GitCommandOptions,
  onField: (field: string) => void,
): Promise<void> {
  const fields = createGitOutputFields("\0", onField);
  const result = await runGitCommand(args, {
    timeout: 180_000,
    ...options,
    maxOutputBytes: Infinity,
    onStdout: fields.write,
  });
  if (result.truncated) throw new Error("Diff entry list exceeded the git output budget");
  fields.finish(result.stdout);
}

async function readStats(args: string[], options: GitCommandOptions, pathspec: string[]) {
  const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  let rename:
    | { counts: { additions: number; deletions: number; binary: boolean }; old: boolean }
    | undefined;
  await readFields([...args, "--numstat", "-z", ...pathspec], options, (field) => {
    if (rename) {
      if (rename.old) rename.old = false;
      else {
        stats.set(field, rename.counts);
        rename = undefined;
      }
      return;
    }
    const tab = field.indexOf("\t");
    const second = field.indexOf("\t", tab + 1);
    const add = field.slice(0, tab);
    const del = field.slice(tab + 1, second);
    const path = field.slice(second + 1);
    const counts = {
      additions: parseDiffStatCount(add),
      deletions: parseDiffStatCount(del),
      binary: add === "-",
    };
    if (path) stats.set(path, counts);
    else rename = { counts, old: true };
  });
  return stats;
}

export async function listComparison(
  compare: Compare,
  revisions?: ComparisonRevisions,
): Promise<Comparison> {
  if (compare.checkoutBase) {
    if (revisions) revisions.checkoutBase = null;
    const selected = await resolveCheckoutDiffBase(compare.cwd, compare.checkoutBase.compare, {
      paseoHome: compare.checkoutBase.paseoHome,
    });
    if (revisions) revisions.checkoutBase = selected;
    if (!selected) throw new DiffReadError("REF_NOT_FOUND", "Comparison base is unavailable");
    compare = { ...compare, base: { kind: "rev", rev: selected } };
  }
  validateCompare(compare);
  const cwd = compare.cwd;
  let privateIndex: Awaited<ReturnType<typeof prepareAllChangesIndex>> = null;
  try {
    if (compare.base.kind === "index" || compare.head.kind === "index")
      privateIndex = await snapshotComparisonIndex(cwd);
    const indexFile = privateIndex ? privateIndex.indexFile : null;
    const baseSha = await resolveEndpoint(cwd, compare.base, indexFile, revisions);
    const headSha = await resolveEndpoint(cwd, compare.head, indexFile, revisions);
    let mergeBaseSha = "";
    let comparisonBaseSha = baseSha;
    if (compare.mergeBase) {
      const headCommit =
        compare.head.kind === "index"
          ? await resolveEndpoint(cwd, { kind: "rev", rev: "HEAD" }, indexFile, revisions)
          : headSha;
      if (headCommit === EMPTY) comparisonBaseSha = EMPTY;
      else if (baseSha !== EMPTY) {
        const result = await runGitCommand(["merge-base", baseSha, headCommit], {
          cwd,
          acceptExitCodes: [0, 1],
        });
        mergeBaseSha = result.stdout.trim();
        if (mergeBaseSha) comparisonBaseSha = mergeBaseSha;
      }
    }
    if (compare.head.kind === "worktree" && compare.base.kind !== "index")
      privateIndex = await prepareAllChangesIndex(cwd, comparisonBaseSha);
    return await readComparisonList(
      compare,
      { baseSha, headSha, mergeBaseSha, comparisonBaseSha },
      privateIndex,
    );
  } catch (error) {
    await privateIndex?.cleanup();
    throw error;
  }
}

async function readComparisonList(
  compare: Compare,
  resolved: ResolvedComparison,
  privateIndex: Awaited<ReturnType<typeof prepareAllChangesIndex>>,
): Promise<Comparison> {
  const { baseSha, headSha, mergeBaseSha, comparisonBaseSha } = resolved;
  const cwd = compare.cwd;
  const args = diffArguments(compare, comparisonBaseSha, headSha);
  const options: GitCommandOptions = {
    cwd,
    envOverlay: {
      GIT_OPTIONAL_LOCKS: "0",
      ...(privateIndex ? { GIT_INDEX_FILE: privateIndex.indexFile } : {}),
    },
  };
  const tracked = await readTrackedFiles(compare, args, options);
  const files = tracked.files;
  const worktreeInputs = tracked.worktreeInputs;
  if (compare.head.kind === "worktree") {
    const untracked = await listUntrackedFiles(options);
    for (const file of untracked.files) {
      files.push(file);
      tracked.interpretationPaths.add(file.entry.path);
    }
    for (const [path, input] of untracked.worktreeInputs) worktreeInputs.set(path, input);
  }
  files.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
  const hashedPaths = new Set(
    [...worktreeInputs].filter(([, input]) => input.hashed).map(([path]) => path),
  );
  const literalContent = new Map(
    [...worktreeInputs].flatMap(([path, input]) =>
      input.literal === null ? [] : [[path, input.literal] as const],
    ),
  );
  const gitInputs = await readGitInputs({
    paths: [...tracked.interpretationPaths].sort(),
    hashedPaths,
    options,
    literalContent,
  });
  for (const file of files) {
    const identity = gitInputs.identityFor(file.entry.path);
    const oldIdentity =
      file.entry.oldPath === null ? identity : gitInputs.identityFor(file.entry.oldPath);
    if (compare.head.kind === "worktree") {
      const input = worktreeInputs.get(file.entry.path);
      if (!input) throw new Error(`Missing worktree identity for ${file.entry.path}`);
      file.identity = JSON.stringify([input.oldMode, input.oldBlob, identity, oldIdentity]);
      continue;
    }
    file.identity += JSON.stringify([identity, oldIdentity]);
  }
  const metrics = { highlightCalls: 0 };
  const patches = new Patches(args, options, files);
  const sources = new HighlightSources({
    cwd,
    baseSha: comparisonBaseSha,
    headSha: compare.head.kind === "worktree" ? null : headSha,
    files,
  });
  return {
    baseSha,
    headSha,
    mergeBaseSha,
    files,
    metrics,
    selectBodies: (paths) => patches.select(paths),
    hasInterpretationChanged: gitInputs.hasInterpretationChanged,
    close: async () => {
      await privateIndex?.cleanup();
    },
    async read(file, budget = {}) {
      const maxPatchBytes = budget.maxPatchBytes ?? PER_FILE_DIFF_MAX_BYTES;
      const remainingBytes = budget.remainingBytes ?? maxPatchBytes;
      if (file.source.kind === "untracked" && file.source.size > maxPatchBytes) {
        return { kind: "too_large" };
      }
      const result =
        file.source.kind === "untracked"
          ? await runGitCommand(
              [
                "diff",
                "--no-index",
                "--no-textconv",
                ...GIT_PATCH_FORMAT_ARGS,
                "--",
                "/dev/null",
                file.entry.path,
              ],
              {
                ...options,
                acceptExitCodes: [0, 1],
                maxOutputBytes: maxPatchBytes + 1,
              },
            )
          : await patches.read(file, maxPatchBytes);
      const bytes = Buffer.byteLength(result.stdout);
      if (result.truncated || bytes > remainingBytes || bytes > maxPatchBytes)
        return { kind: "too_large" };
      // File-type changes have a deletion and addition section for the same path.
      const sections = parseDiff(result.stdout).filter(
        (candidate) => candidate.path === file.entry.path,
      );
      if (!sections.length)
        return { kind: "ready", body: { path: file.entry.path, hunks: [] }, bytes };
      const parsed = {
        path: file.entry.path,
        isNew: file.entry.change === "added",
        isDeleted: file.entry.change === "deleted",
        additions: file.entry.additions,
        deletions: file.entry.deletions,
        hunks: sections.flatMap((section) => section.hunks),
      };
      let highlighted = parsed;
      if (compare.highlight !== false) {
        metrics.highlightCalls++;
        const context = await sources.read(file);
        highlighted = await highlightDiffWithFileContent(parsed, cwd, context);
      }
      const hunks = highlighted.hunks.map((hunk) => ({
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        lines: hunk.lines.map((line) => {
          if (!line.tokens) return { type: line.type, content: line.content };
          return {
            type: line.type,
            content: line.content,
            runs: line.tokens
              .filter((token) => token.text.length > 0)
              .map((token) => ({ style: token.style, length: token.text.length })),
          };
        }),
      }));
      return { kind: "ready", body: { path: file.entry.path, hunks }, bytes };
    },
  };
}

const diffMetadataIo = pLimit(4);

async function readTrackedFiles(
  compare: Compare,
  args: string[],
  options: GitCommandOptions,
): Promise<{
  files: ListedFile[];
  worktreeInputs: Map<string, WorktreeInput>;
  interpretationPaths: Set<string>;
}> {
  let readyStats: Awaited<ReturnType<typeof readStats>> | undefined;
  interface Header {
    text: string;
    fields: string[];
  }
  const pending: Array<{ path: string; header: Header; oldPath: string | null }> = [];
  const pathspec =
    compare.base.kind === "empty" && compare.head.kind === "rev" && compare.rootCommitPath
      ? ["--", `:(literal)${compare.rootCommitPath}`]
      : [];
  const statsRead = readStats(args, options, pathspec).then((result) => {
    readyStats = result;
    for (const record of pending)
      addTrackedFile(record.path, record.header, record.oldPath, result);
    pending.length = 0;
    return result;
  });
  const files: ListedFile[] = [];
  const worktreeInputs = new Map<string, WorktreeInput>();
  const interpretationPaths = new Set<string>();
  const metadata: Array<() => Promise<void>> = [];
  let rawHeader: Header | undefined;
  let previousHeader: Header | undefined;
  let renameFrom: string | null = null;
  const rawRead = readFields(
    [...args.filter((arg) => arg !== "-w"), "--raw", "--no-abbrev", "-z", ...pathspec],
    options,
    (path) => {
      if (!rawHeader) {
        if (previousHeader?.text !== path) previousHeader = { text: path, fields: path.split(" ") };
        rawHeader = previousHeader;
        return;
      }
      const code = rawHeader.fields[4]?.[0];
      if ((code === "R" || code === "C") && renameFrom === null) {
        renameFrom = path;
        return;
      }
      if (readyStats) addTrackedFile(path, rawHeader, renameFrom, readyStats);
      else pending.push({ path, header: rawHeader, oldPath: renameFrom });
      rawHeader = undefined;
      renameFrom = null;
    },
  );

  function addTrackedFile(
    path: string,
    header: Header,
    oldPath: string | null,
    stats: Awaited<ReturnType<typeof readStats>>,
  ) {
    const code = header.fields[4]?.[0];
    interpretationPaths.add(path);
    if (oldPath !== null) interpretationPaths.add(oldPath);
    const counts = stats.get(path);
    // With -w, a raw metadata entry need not have a numstat record.
    if (!counts && compare.ignoreWhitespace) return;
    if (!counts) throw new Error(`Missing diff statistics for ${path}`);
    let change: DiffEntry["change"] = "modified";
    if (code === "A") change = "added";
    else if (code === "D") change = "deleted";
    else if (oldPath !== null) change = "renamed";
    let identity = header.text;
    if (compare.head.kind === "worktree") {
      const input: WorktreeInput = {
        oldMode: code === "A" ? null : header.fields[0],
        oldBlob: code === "A" ? null : absentBlob(header.fields[2]),
        hashed: false,
        literal: null,
      };
      if (code !== "D") {
        metadata.push(() =>
          diffMetadataIo(async () => {
            const worktree = await readWorktreeContent({
              path,
              header: header.fields,
              text: !counts.binary,
              options,
            });
            input.hashed = worktree.hashed;
            input.literal = worktree.literal;
          }),
        );
      }
      worktreeInputs.set(path, input);
      identity = "";
    }

    files.push({
      entry: {
        path,
        oldPath,
        change,
        content: counts.binary ? "binary" : "text",
        additions: counts.additions,
        deletions: counts.deletions,
        body: !counts.binary,
      },
      identity,
      source: { kind: "tracked" },
    });
  }
  const [statsResult, rawResult] = await Promise.allSettled([statsRead, rawRead]);
  if (statsResult.status === "rejected") throw statsResult.reason;
  if (rawResult.status === "rejected") throw rawResult.reason;
  statsResult.value.clear();
  await readDiffMetadata(metadata);
  return { files, worktreeInputs, interpretationPaths };
}

async function readDiffMetadata(reads: Iterable<() => Promise<void>>): Promise<void> {
  const batch: Promise<void>[] = [];
  async function settleBatch(): Promise<void> {
    // Finish in-flight Git reads before the caller can clean up its private index.
    for (const result of await Promise.allSettled(batch)) {
      if (result.status === "rejected") throw result.reason;
    }
    batch.length = 0;
  }
  for (const read of reads) {
    batch.push(read());
    if (batch.length === 64) await settleBatch();
  }
  if (batch.length > 0) await settleBatch();
}

async function readWorktreeContent({
  path,
  header,
  text,
  options,
}: {
  path: string;
  header: string[];
  text: boolean;
  options: GitCommandOptions;
}): Promise<{ hashed: boolean; literal: string | null }> {
  const absolutePath = resolve(options.cwd, path);
  const value = await lstat(absolutePath, { bigint: true });
  if (value.isSymbolicLink())
    return { hashed: false, literal: `symlink:${await readlink(absolutePath)}` };
  if (value.isDirectory() && (header[0] === ":160000" || header[1] === "160000")) {
    return { hashed: false, literal: await readSubmoduleIdentity(path, absolutePath, options) };
  }
  return { hashed: value.isFile() && text, literal: null };
}

// An uninitialized submodule has no `.git`; running git there would discover
// whichever repository sits above it. Its content is the commit the index
// records. Pinning GIT_DIR keeps an initialized submodule's status on its own `.git`.
async function readSubmoduleIdentity(
  path: string,
  submodulePath: string,
  options: GitCommandOptions,
): Promise<string> {
  try {
    await lstat(join(submodulePath, ".git"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const recorded = await runGitCommand(["rev-parse", "--verify", "--quiet", `:0:${path}`], {
      ...options,
      acceptExitCodes: [0, 1],
    });
    return `submodule-uninitialized:${recorded.stdout.trim()}`;
  }
  const status = await runGitCommand(
    ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
    { cwd: submodulePath, envOverlay: { GIT_DIR: ".git", GIT_OPTIONAL_LOCKS: "0" } },
  );
  return `submodule:${status.stdout}`;
}

function diffArguments(compare: Compare, baseSha: string, headSha: string): string[] {
  const revisions: string[] = [];
  if (compare.base.kind !== "index") revisions.push(baseSha);
  if (compare.head.kind === "rev") revisions.push(headSha);
  if (compare.head.kind === "index") revisions.unshift("--cached");
  const args = ["diff", ...GIT_PATCH_FORMAT_ARGS, "--no-textconv", "-M", ...revisions];
  if (compare.ignoreWhitespace) args.push("-w");
  return args;
}

async function listUntrackedFiles(
  options: GitCommandOptions,
): Promise<{ files: ListedFile[]; worktreeInputs: Map<string, WorktreeInput> }> {
  const cwd = options.cwd;
  const files: ListedFile[] = [];
  const worktreeInputs = new Map<string, WorktreeInput>();
  const paths: string[] = [];
  await readFields(["ls-files", "--others", "--exclude-standard", "-z"], options, (path) => {
    if (path) paths.push(path);
  });
  function* readUntrackedMetadata() {
    for (const path of paths) {
      yield () =>
        diffMetadataIo(async () => {
          const fullPath = resolve(cwd, path);
          const value = await lstat(fullPath, { bigint: true });
          if (!value.isFile() && !value.isSymbolicLink()) return;
          const symlink = value.isSymbolicLink();
          const size = Number(value.size);
          const inspected = symlink ? null : await inspectUntrackedFile(cwd, path, size);
          const binary = inspected?.stat?.isBinary === true;
          const omitted = inspected?.truncated === true;
          let content: Buffer = Buffer.alloc(0);
          if (symlink) content = Buffer.from(await readlink(fullPath));
          else if (!binary && !omitted) content = inspected?.content ?? (await readFile(fullPath));
          let additions = Number(content.length > 0 && content.at(-1) !== 10);
          for (const byte of content) if (byte === 10) additions++;
          worktreeInputs.set(path, {
            oldMode: null,
            oldBlob: null,
            hashed: !symlink && !binary && !omitted,
            literal: symlink ? `symlink:${content.toString("utf8")}` : null,
          });
          files.push({
            entry: {
              path,
              oldPath: null,
              change: "added",
              content: binary ? "binary" : "text",
              additions,
              deletions: 0,
              body: !binary,
            },
            identity: "",
            source: { kind: "untracked", size },
          });
        });
    }
  }
  await readDiffMetadata(readUntrackedMetadata());
  return { files, worktreeInputs };
}

function absentBlob(value: string): string | null {
  return /^0+$/.test(value) ? null : value;
}
