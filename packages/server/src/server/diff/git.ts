import pLimit from "p-limit";
import { parseGitRevParsePath } from "../../utils/git-rev-parse-path.js";
import { readGitInputs } from "./inputs.js";
import { Patches, splitGitPatchSections, type Patch } from "./patches.js";
import { HighlightSources } from "./sources.js";
import {
  prepareAllChangesIndex,
  PER_FILE_DIFF_MAX_BYTES,
  buildGitPatchArgs,
  inspectUntrackedFile,
  snapshotComparisonIndex,
  resolveCheckoutDiffBase,
  type CheckoutDiffCompare,
} from "../../utils/checkout-git.js";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DiffEndpoint, DiffSubscribeRequest } from "@getpaseo/protocol/messages";
import type { DiffEntry, DiffBody } from "@getpaseo/protocol/binary-frames/index";
import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";
import { parseDiff, highlightDiffWithFileContent } from "../utils/diff-highlighter.js";

export type Compare = Omit<DiffSubscribeRequest, "type" | "requestId"> & {
  checkoutBase?: { compare: CheckoutDiffCompare; paseoHome: string };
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
const COMMIT_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export async function resolveWorktreeRootAndRev(
  cwd: string,
  rev: string,
): Promise<{ cwd: string; sha: string | null }> {
  if (rev.length > 0 && !rev.startsWith("-") && !/\s/.test(rev)) {
    const result = await runGitCommand(["rev-parse", "--show-toplevel", `${rev}^{commit}`], {
      cwd,
      acceptExitCodes: [0, 128],
    });
    if (result.exitCode === 0) {
      const trimmed = result.stdout.replace(/\r?\n$/, "");
      const lastNl = trimmed.lastIndexOf("\n");
      if (lastNl > 0) {
        const sha = trimmed.slice(lastNl + 1).trim();
        const root = parseGitRevParsePath(trimmed.slice(0, lastNl));
        if (root !== null && COMMIT_SHA_RE.test(sha)) {
          return { cwd: resolve(root), sha };
        }
      }
    }
  }
  return { cwd: await worktreeRoot(cwd), sha: null };
}

async function resolveEndpoint(
  cwd: string,
  endpoint: DiffEndpoint,
  indexFile: string | null,
  revisions?: ComparisonRevisions,
  resolvedRefs?: Map<string, string>,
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
  const cached = resolvedRefs?.get(ref);
  if (cached !== undefined) {
    if (isMovingRevision(ref)) revisions?.refs.set(ref, cached === EMPTY ? null : cached);
    return cached;
  }
  const result = await runGitCommand(
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    {
      cwd,
      acceptExitCodes: [0, 128],
    },
  );
  const sha = result.exitCode === 0 ? result.stdout.trim() : null;
  if (isMovingRevision(ref)) revisions?.refs.set(ref, sha);
  if (sha !== null) {
    resolvedRefs?.set(ref, sha);
    return sha;
  }
  if (ref === "HEAD") {
    const unborn = await runGitCommand(["rev-parse", "--verify", "HEAD"], {
      cwd,
      acceptExitCodes: [0, 128],
    });
    if (unborn.exitCode !== 0) {
      resolvedRefs?.set(ref, EMPTY);
      return EMPTY;
    }
  }
  throw new DiffReadError("REF_NOT_FOUND", `Revision not found: ${ref}`);
}
function parseStats(
  text: string,
): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const fields = text.split("\0");
  const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (let index = 0; index < fields.length - 1; index++) {
    const line = fields[index];
    const tab = line.indexOf("\t");
    const second = line.indexOf("\t", tab + 1);
    const add = line.slice(0, tab);
    const del = line.slice(tab + 1, second);
    let path = line.slice(second + 1);
    if (!path) {
      index++;
      path = fields[++index];
    }
    stats.set(path, {
      additions: Number(add) || 0,
      deletions: Number(del) || 0,
      binary: add === "-",
    });
  }
  return stats;
}

interface DiffCounts {
  additions: number;
  deletions: number;
  binary: boolean;
}

interface RawHeader {
  text: string;
  fields: string[];
}

const REVISION_LIST_ARGS = ["--raw", "--numstat", "--no-abbrev", "-z"];
const COMMIT_METADATA_ALLOWANCE = 64 * 1024;
const BUNDLED_TRACKED_DIFF_MAX_BYTES = 8 * PER_FILE_DIFF_MAX_BYTES + COMMIT_METADATA_ALLOWANCE;
const diffMetadataIo = pLimit(4);

function numstatReader(onRecord: (path: string, counts: DiffCounts) => void) {
  let rename: { counts: DiffCounts; old: boolean } | undefined;
  return (field: string) => {
    if (rename) {
      if (rename.old) rename.old = false;
      else {
        onRecord(field, rename.counts);
        rename = undefined;
      }
      return;
    }
    const tab = field.indexOf("\t");
    const second = field.indexOf("\t", tab + 1);
    const add = field.slice(0, tab);
    const del = field.slice(tab + 1, second);
    const path = field.slice(second + 1);
    const counts: DiffCounts = {
      additions: Number(add) || 0,
      deletions: Number(del) || 0,
      binary: add === "-",
    };
    if (path) onRecord(path, counts);
    else rename = { counts, old: true };
  };
}

function rawReader(onRecord: (path: string, header: RawHeader, oldPath: string | null) => void) {
  let header: RawHeader | undefined;
  let previousHeader: RawHeader | undefined;
  let renameFrom: string | null = null;
  return (field: string): boolean => {
    if (!header) {
      if (!field.startsWith(":")) return false;
      if (previousHeader?.text !== field) {
        previousHeader = { text: field, fields: field.split(" ") };
      }
      header = previousHeader;
    } else {
      const code = header.fields[4]?.[0];
      if ((code === "R" || code === "C") && renameFrom === null) {
        renameFrom = field;
      } else {
        onRecord(field, header, renameFrom);
        header = undefined;
        renameFrom = null;
      }
    }
    return true;
  };
}

function trackedFile(path: string, header: RawHeader, oldPath: string | null): ListedFile {
  const code = header.fields[4]?.[0];
  let change: DiffEntry["change"] = "modified";
  if (code === "A") change = "added";
  else if (code === "D") change = "deleted";
  else if (oldPath !== null) change = "renamed";
  return {
    entry: {
      path,
      oldPath,
      change,
      content: "text",
      additions: 0,
      deletions: 0,
      body: true,
    },
    identity: header.text,
    source: { kind: "tracked" },
  };
}

function revisionFileReader() {
  const files: ListedFile[] = [];
  const interpretationPaths = new Set<string>();
  let invalid = false;
  let readingStats = false;
  let statIndex = 0;
  const raw = rawReader((path, header, oldPath) => {
    files.push(trackedFile(path, header, oldPath));
    interpretationPaths.add(path);
    if (oldPath !== null) interpretationPaths.add(oldPath);
  });
  const stats = numstatReader((path, counts) => {
    const entry = files[statIndex++]?.entry;
    if (!entry || entry.path !== path) {
      invalid = true;
      return;
    }
    entry.content = counts.binary ? "binary" : "text";
    entry.body = !counts.binary;
    entry.additions = counts.additions;
    entry.deletions = counts.deletions;
  });
  return {
    accept(field: string) {
      if (invalid) return;
      if (!readingStats && raw(field)) return;
      readingStats = true;
      stats(field);
    },
    finish() {
      if (invalid || statIndex !== files.length) return null;
      return { files, interpretationPaths, worktreeInputs: new Map<string, WorktreeInput>() };
    },
  };
}

interface BundledTrackedDiff {
  tracked: {
    files: ListedFile[];
    worktreeInputs: Map<string, WorktreeInput>;
    interpretationPaths: Set<string>;
  };
  patches: Map<string, Patch>;
}

async function readBundledTrackedDiff(
  compare: Compare,
  args: string[],
  options: GitCommandOptions,
): Promise<BundledTrackedDiff | null> {
  if (compare.ignoreWhitespace) return null;
  const result = await runGitCommand([...args, ...REVISION_LIST_ARGS, "--patch"], {
    ...options,
    maxOutputBytes: BUNDLED_TRACKED_DIFF_MAX_BYTES,
  });
  if (result.truncated) return null;
  if (result.stdout === "") {
    return {
      tracked: {
        files: [],
        worktreeInputs: new Map<string, WorktreeInput>(),
        interpretationPaths: new Set<string>(),
      },
      patches: new Map<string, Patch>(),
    };
  }
  const separator = result.stdout.indexOf("\0\0diff --git ");
  if (separator < 0) return null;
  const reader = revisionFileReader();
  const metadata = result.stdout.slice(0, separator);
  for (const field of metadata.split("\0")) reader.accept(field);
  const tracked = reader.finish();
  if (!tracked) return null;
  let patches: Map<string, Patch>;
  try {
    patches = splitGitPatchSections(result.stdout.slice(separator + 2), PER_FILE_DIFF_MAX_BYTES);
  } catch {
    return null;
  }
  if (compare.head.kind === "worktree") {
    const metadataReads: Array<Promise<void>> = [];
    for (const file of tracked.files) {
      const fields = file.identity.split(" ");
      const code = fields[4]?.[0];
      const input: WorktreeInput = {
        oldMode: code === "A" ? null : fields[0]!,
        oldBlob: code === "A" ? null : absentBlob(fields[2]!),
        hashed: false,
        literal: null,
      };
      if (code !== "D") {
        metadataReads.push(
          diffMetadataIo(async () => {
            const worktree = await readWorktreeContent({
              path: file.entry.path,
              header: fields,
              text: file.entry.content !== "binary",
              options,
            });
            input.hashed = worktree.hashed;
            input.literal = worktree.literal;
          }),
        );
      }
      tracked.worktreeInputs.set(file.entry.path, input);
      file.identity = "";
    }
    if (metadataReads.length > 0) await Promise.all(metadataReads);
  }
  return { tracked, patches };
}

export interface ListComparisonOptions {
  /** Commit SHAs already resolved by the caller to avoid duplicate git rev-parse spawns. */
  preResolvedRefs?: ReadonlyMap<string, string>;
}

interface PreparedWorktreeComparison {
  privateIndex: Awaited<ReturnType<typeof prepareAllChangesIndex>>;
  precomputedUntracked?: Awaited<ReturnType<typeof listUntrackedFiles>>;
  precomputedTracked: BundledTrackedDiff | null;
}

async function prepareWorktreeComparison(input: {
  cwd: string;
  compare: Compare;
  comparisonBaseSha: string;
  headSha: string;
}): Promise<PreparedWorktreeComparison> {
  const { cwd, compare, comparisonBaseSha, headSha } = input;
  const specOptions: GitCommandOptions = { cwd, envOverlay: { GIT_OPTIONAL_LOCKS: "0" } };
  const specTrackedPromise = !compare.ignoreWhitespace
    ? readBundledTrackedDiff(
        compare,
        diffArguments(compare, comparisonBaseSha, headSha),
        specOptions,
      )
    : null;
  const [indexResult, untrackedResult, trackedResult] = await Promise.allSettled([
    prepareAllChangesIndex(cwd, comparisonBaseSha),
    listUntrackedFiles(specOptions),
    specTrackedPromise ?? Promise.resolve(null),
  ]);
  if (indexResult.status === "rejected") {
    throw indexResult.reason;
  }
  const privateIndex = indexResult.value;
  if (privateIndex !== null) {
    return { privateIndex, precomputedTracked: null };
  }
  if (untrackedResult.status === "rejected") throw untrackedResult.reason;
  if (trackedResult.status === "rejected") throw trackedResult.reason;
  return {
    privateIndex: null,
    precomputedUntracked: untrackedResult.value,
    precomputedTracked: trackedResult.value,
  };
}

export async function listComparison(
  compare: Compare,
  revisions?: ComparisonRevisions,
  listOptions?: ListComparisonOptions,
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
    const resolvedRefs = new Map<string, string>(listOptions?.preResolvedRefs);
    const baseSha = await resolveEndpoint(cwd, compare.base, indexFile, revisions, resolvedRefs);
    const headSha = await resolveEndpoint(cwd, compare.head, indexFile, revisions, resolvedRefs);
    let mergeBaseSha = "";
    let comparisonBaseSha = baseSha;
    if (compare.mergeBase) {
      const headCommit =
        compare.head.kind === "index"
          ? await resolveEndpoint(
              cwd,
              { kind: "rev", rev: "HEAD" },
              indexFile,
              revisions,
              resolvedRefs,
            )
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
    let precomputedUntracked: Awaited<ReturnType<typeof listUntrackedFiles>> | undefined;
    let precomputedTracked: BundledTrackedDiff | null = null;
    if (compare.head.kind === "worktree" && compare.base.kind !== "index") {
      const prepared = await prepareWorktreeComparison({
        cwd,
        compare,
        comparisonBaseSha,
        headSha,
      });
      privateIndex = prepared.privateIndex;
      precomputedUntracked = prepared.precomputedUntracked;
      precomputedTracked = prepared.precomputedTracked;
    }
    return await readComparisonList(
      compare,
      { baseSha, headSha, mergeBaseSha, comparisonBaseSha },
      privateIndex,
      { precomputedUntracked, precomputedTracked },
    );
  } catch (error) {
    await privateIndex?.cleanup();
    throw error;
  }
}

interface ReadComparisonListOptions {
  precomputedUntracked?: Awaited<ReturnType<typeof listUntrackedFiles>>;
  precomputedTracked?: BundledTrackedDiff | null;
}

async function loadComparisonTracked(input: {
  compare: Compare;
  args: string[];
  options: GitCommandOptions;
  precomputedTracked?: BundledTrackedDiff | null;
}): Promise<{
  tracked: BundledTrackedDiff["tracked"];
  preloadedPatches?: Map<string, Patch>;
}> {
  if (input.precomputedTracked) {
    return {
      tracked: input.precomputedTracked.tracked,
      preloadedPatches: input.precomputedTracked.patches,
    };
  }
  const bundledTracked = await readBundledTrackedDiff(input.compare, input.args, input.options);
  if (bundledTracked) {
    return { tracked: bundledTracked.tracked, preloadedPatches: bundledTracked.patches };
  }
  return {
    tracked: await readTrackedFiles(input.compare, input.args, input.options),
  };
}

function loadComparisonUntracked(input: {
  compare: Compare;
  options: GitCommandOptions;
  precomputedUntracked?: Awaited<ReturnType<typeof listUntrackedFiles>>;
}): Promise<Awaited<ReturnType<typeof listUntrackedFiles>> | null> {
  if (input.compare.head.kind !== "worktree") return Promise.resolve(null);
  if (input.precomputedUntracked) return Promise.resolve(input.precomputedUntracked);
  return listUntrackedFiles(input.options);
}

async function readComparisonList(
  compare: Compare,
  resolved: ResolvedComparison,
  privateIndex: Awaited<ReturnType<typeof prepareAllChangesIndex>>,
  listOptions?: ReadComparisonListOptions,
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
  const [trackedResult, untrackedResult] = await Promise.allSettled([
    loadComparisonTracked({
      compare,
      args,
      options,
      precomputedTracked: listOptions?.precomputedTracked,
    }),
    loadComparisonUntracked({
      compare,
      options,
      precomputedUntracked: listOptions?.precomputedUntracked,
    }),
  ]);
  if (trackedResult.status === "rejected") throw trackedResult.reason;
  if (untrackedResult.status === "rejected") throw untrackedResult.reason;
  const { tracked, preloadedPatches } = trackedResult.value;
  const files = tracked.files;
  const worktreeInputs = tracked.worktreeInputs;
  if (untrackedResult.value) {
    files.push(...untrackedResult.value.files);
    for (const [path, input] of untrackedResult.value.worktreeInputs) {
      worktreeInputs.set(path, input);
    }
  }
  files.sort((a, b) => a.entry.path.localeCompare(b.entry.path));
  for (const file of files) tracked.interpretationPaths.add(file.entry.path);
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
    if (compare.head.kind === "worktree") {
      const input = worktreeInputs.get(file.entry.path);
      if (!input) throw new Error(`Missing worktree identity for ${file.entry.path}`);
      file.identity = JSON.stringify([
        input.oldMode,
        input.oldBlob,
        gitInputs.identities.get(file.entry.path) ?? null,
        gitInputs.identities.get(file.entry.oldPath ?? file.entry.path) ?? null,
      ]);
      continue;
    }
    file.identity += JSON.stringify([
      gitInputs.identities.get(file.entry.path),
      gitInputs.identities.get(file.entry.oldPath ?? file.entry.path),
    ]);
  }
  const metrics = { highlightCalls: 0 };
  const patches = new Patches(
    args,
    options,
    files,
    preloadedPatches,
    preloadedPatches ? PER_FILE_DIFF_MAX_BYTES : undefined,
  );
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
              buildGitPatchArgs("diff", ["--no-index", "--", "/dev/null", file.entry.path]),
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

async function readTrackedFiles(
  compare: Compare,
  args: string[],
  options: GitCommandOptions,
): Promise<{
  files: ListedFile[];
  worktreeInputs: Map<string, WorktreeInput>;
  interpretationPaths: Set<string>;
}> {
  const [raw, stat] = await Promise.all([
    runGitCommand([...args.filter((arg) => arg !== "-w"), "--raw", "--no-abbrev", "-z"], options),
    runGitCommand([...args, "--numstat", "-z"], options),
  ]);
  if (raw.truncated || stat.truncated)
    throw new Error("Diff entry list exceeded the git output budget");
  const stats = parseStats(stat.stdout);
  const fields = raw.stdout.split("\0");
  const files: ListedFile[] = [];
  const worktreeInputs = new Map<string, WorktreeInput>();
  const interpretationPaths = new Set<string>();
  for (let index = 0; index < fields.length - 1; index++) {
    const header = fields[index].split(" ");
    const code = header[4]?.[0];
    let path = fields[++index];
    let oldPath: string | null = null;
    if (code === "R" || code === "C") {
      oldPath = path;
      path = fields[++index];
    }
    interpretationPaths.add(path);
    if (oldPath !== null) interpretationPaths.add(oldPath);
    const counts = stats.get(path);
    // With -w, a raw metadata entry need not have a numstat record.
    if (!counts && compare.ignoreWhitespace) continue;
    if (!counts) throw new Error(`Missing diff statistics for ${path}`);
    let change: DiffEntry["change"] = "modified";
    if (code === "A") change = "added";
    else if (code === "D") change = "deleted";
    else if (oldPath !== null) change = "renamed";
    let identity = header.join(" ");
    if (compare.head.kind === "worktree") {
      const input: WorktreeInput = {
        oldMode: code === "A" ? null : header[0],
        oldBlob: code === "A" ? null : absentBlob(header[2]),
        hashed: false,
        literal: null,
      };
      if (code !== "D") {
        const worktree = await readWorktreeContent({
          path,
          header,
          text: !counts.binary,
          options,
        });
        input.hashed = worktree.hashed;
        input.literal = worktree.literal;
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
  return { files, worktreeInputs, interpretationPaths };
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
  const args = buildGitPatchArgs("diff", ["-M", ...revisions]);
  if (compare.ignoreWhitespace) args.push("-w");
  return args;
}

async function readUntrackedText(
  path: string,
  symlink: boolean,
  omitted: boolean,
): Promise<Buffer> {
  if (symlink) return Buffer.from(await readlink(path));
  if (omitted) return Buffer.alloc(0);
  return readFile(path);
}

async function listUntrackedFiles(
  options: GitCommandOptions,
): Promise<{ files: ListedFile[]; worktreeInputs: Map<string, WorktreeInput> }> {
  const cwd = options.cwd;
  const files: ListedFile[] = [];
  const worktreeInputs = new Map<string, WorktreeInput>();
  const untracked = await runGitCommand(
    ["ls-files", "--others", "--exclude-standard", "-z"],
    options,
  );
  for (const path of untracked.stdout.split("\0").filter(Boolean)) {
    const value = await lstat(resolve(cwd, path), { bigint: true });
    if (!value.isFile() && !value.isSymbolicLink()) continue;
    const symlink = value.isSymbolicLink();
    let binary = false;
    let omitted = false;
    if (!symlink) {
      const inspected = await inspectUntrackedFile(cwd, path);
      binary = inspected.stat?.isBinary === true;
      omitted = inspected.truncated;
    }
    const content = await readUntrackedText(resolve(cwd, path), symlink, binary || omitted);
    const additions =
      binary || content.length === 0
        ? 0
        : content.toString("utf8").split("\n").length - Number(content.at(-1) === 10);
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
      source: { kind: "untracked", size: Number(value.size) },
    });
  }
  return { files, worktreeInputs };
}

function absentBlob(value: string): string | null {
  return /^0+$/.test(value) ? null : value;
}
