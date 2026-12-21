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
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  runGitCommand,
  type GitCommandOptions,
} from "../../utils/run-git-command.js";
import { parseDiff, highlightDiffWithFileContent } from "../utils/diff-highlighter.js";

export type Compare = Omit<DiffSubscribeRequest, "type" | "requestId"> & {
  checkoutBase?: { compare: CheckoutDiffCompare; paseoHome: string };
  commitPaths?: readonly string[];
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
export interface WorktreeInput {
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

interface DiffCounts {
  additions: number;
  deletions: number;
  binary: boolean;
}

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
    const counts = {
      additions: parseDiffStatCount(add),
      deletions: parseDiffStatCount(del),
      binary: add === "-",
    };
    if (path) onRecord(path, counts);
    else rename = { counts, old: true };
  };
}

async function readStats(args: string[], options: GitCommandOptions, pathspec: string[]) {
  const stats = new Map<string, DiffCounts>();
  await readFields(
    [...args, "--numstat", "-z", ...pathspec],
    options,
    numstatReader((path, counts) => stats.set(path, counts)),
  );
  return stats;
}

interface RawHeader {
  text: string;
  fields: string[];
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

function trackedFile(
  path: string,
  header: RawHeader,
  oldPath: string | null,
  counts?: DiffCounts,
): ListedFile {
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
      content: counts?.binary ? "binary" : "text",
      additions: counts?.additions ?? 0,
      deletions: counts?.deletions ?? 0,
      body: !counts?.binary,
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

const REVISION_LIST_ARGS = ["--raw", "--numstat", "--no-abbrev", "-z"];

async function readRevisionFiles(args: string[], options: GitCommandOptions, pathspec: string[]) {
  // Git prints the raw queue first and then numstat in the same order.
  const reader = revisionFileReader();
  await readFields([...args, ...REVISION_LIST_ARGS, ...pathspec], options, reader.accept);
  return reader.finish();
}

const COMMIT_METADATA_ALLOWANCE = 64 * 1024;

async function readCommitPatch(
  compare: Compare,
  baseSha: string,
  headSha: string,
  pathspec: string[],
) {
  const result = await runGitCommand(
    [...diffArguments(compare, baseSha, headSha), ...REVISION_LIST_ARGS, "--patch", ...pathspec],
    {
      cwd: compare.cwd,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
      maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES + COMMIT_METADATA_ALLOWANCE,
    },
  );
  const reader = revisionFileReader();
  // Raw and numstat paths are nonempty NUL-delimited fields. Git writes
  // an extra separator before the patch.
  const separator = result.stdout.indexOf("\0\0diff --git ");
  if (separator < 0 && (result.truncated || result.stdout !== "")) return null;
  if (separator >= 0) {
    const metadata = result.stdout.slice(0, separator);
    if (result.truncated && Buffer.byteLength(metadata) + 2 > COMMIT_METADATA_ALLOWANCE) {
      return null;
    }
    for (const field of metadata.split("\0")) reader.accept(field);
  }
  const tracked = reader.finish();
  if (!tracked || tracked.files.length > 1) return null;
  const patch = result.truncated || separator < 0 ? "" : result.stdout.slice(separator + 2);
  return { tracked, patch: { stdout: patch, truncated: result.truncated } };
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

interface RenameCandidates {
  added: string[];
  deleted: string[];
}

interface ChangedTree {
  path: string;
  before?: string;
  after?: string;
}

const RENAME_PATH_LIMIT = 512;
const RENAME_SCAN_BYTES = 8 * 1024 * 1024;

async function readShallowRenameCandidates(
  cwd: string,
  before: string,
  after: string,
): Promise<{ paths: RenameCandidates; trees: ChangedTree[] } | null> {
  const paths: RenameCandidates = { added: [], deleted: [] };
  const trees: ChangedTree[] = [];
  let ambiguous = false;
  const output = createGitOutputFields(
    "\0",
    rawReader((path, { fields }) => {
      if (ambiguous) return;
      const [oldMode, newMode, oldOid, newOid, status] = fields;
      if (status === "T") {
        ambiguous = true;
      } else if (oldMode === ":040000" || newMode === "040000") {
        trees.push({
          path,
          before: oldMode === ":040000" ? oldOid : undefined,
          after: newMode === "040000" ? newOid : undefined,
        });
      } else if (status === "A" || status === "D") {
        paths[status === "A" ? "added" : "deleted"].push(path);
        ambiguous = paths.added.length + paths.deleted.length > RENAME_PATH_LIMIT;
      }
    }),
  );
  const result = await runGitCommand(
    [
      "diff-tree",
      "--no-commit-id",
      ...GIT_PATCH_FORMAT_ARGS,
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-z",
      before,
      after,
    ],
    {
      cwd,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
      maxOutputBytes: RENAME_SCAN_BYTES,
      onStdout: output.write,
    },
  );
  if (result.truncated) return null;
  output.finish(result.stdout);
  return ambiguous ? null : { paths, trees };
}

async function readOneSidedRenameCandidates(
  cwd: string,
  oid: string,
  kind: keyof RenameCandidates,
): Promise<RenameCandidates | null> {
  const paths: RenameCandidates = { added: [], deleted: [] };
  const output = createGitOutputFields("\0", (path) => {
    if (paths[kind].length <= RENAME_PATH_LIMIT) paths[kind].push(path);
  });
  const result = await runGitCommand(["ls-tree", "-r", "-z", "--name-only", oid], {
    cwd,
    envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
    maxOutputBytes: RENAME_SCAN_BYTES,
    onStdout: output.write,
  });
  if (result.truncated) return null;
  output.finish(result.stdout);
  return paths[kind].length > RENAME_PATH_LIMIT ? null : paths;
}

async function findRenameCandidates(
  cwd: string,
  before: string,
  after: string,
): Promise<RenameCandidates | null> {
  const memo = new Map<string, RenameCandidates>();
  let reads = 0;
  async function scan(oldTree?: string, newTree?: string): Promise<RenameCandidates | null> {
    const key = `${oldTree ?? ""}:${newTree ?? ""}`;
    const cached = memo.get(key);
    if (cached) return cached;
    // shortcut: defer to Git after 16 distinct subtree pairs, increase only if wide commits benefit.
    if (++reads > 16) return null;
    if (!oldTree || !newTree) {
      const oid = oldTree ?? newTree;
      if (!oid) return null;
      const paths = await readOneSidedRenameCandidates(cwd, oid, oldTree ? "deleted" : "added");
      if (paths) memo.set(key, paths);
      return paths;
    }
    const shallow = await readShallowRenameCandidates(cwd, oldTree, newTree);
    if (!shallow) return null;
    const paths = shallow.paths;
    for (const tree of shallow.trees) {
      const children = await scan(tree.before, tree.after);
      if (!children) return null;
      for (const kind of ["added", "deleted"] as const) {
        for (const path of children[kind]) paths[kind].push(`${tree.path}/${path}`);
      }
      if (paths.added.length + paths.deleted.length > RENAME_PATH_LIMIT) return null;
    }
    memo.set(key, paths);
    return paths;
  }
  return scan(before, after);
}

interface BoundedRenamePairing {
  candidates: ReadonlySet<string>;
  sources: ReadonlyMap<string, string | null>;
}

const pendingBoundedRenames = new Map<string, Promise<BoundedRenamePairing | null>>();

function encodeKeyPart(value: string | null | undefined): string {
  if (value === null) return "N";
  if (value === undefined) return "U";
  return `S${value.length}:${value}`;
}

function readBoundedRenamePairing(
  compare: Compare,
  parent: string,
  head: string,
): Promise<BoundedRenamePairing | null> {
  const key = `${encodeKeyPart(compare.cwd)}\0${encodeKeyPart(parent)}\0${encodeKeyPart(head)}`;
  const existing = pendingBoundedRenames.get(key);
  if (existing) return existing;
  const pending = computeBoundedRenamePairing(compare, parent, head).finally(() => {
    pendingBoundedRenames.delete(key);
  });
  pendingBoundedRenames.set(key, pending);
  return pending;
}

async function computeBoundedRenamePairing(
  compare: Compare,
  parent: string,
  head: string,
): Promise<BoundedRenamePairing | null> {
  const candidates = await findRenameCandidates(compare.cwd, parent, head);
  if (!candidates) return null;
  const { added, deleted } = candidates;
  const paths = [...deleted, ...added];
  // Bound the argument payload, including Windows command-line quoting.
  const bytes = paths.reduce(
    (total, candidate) => total + 2 * (Buffer.byteLength(candidate) + 16),
    0,
  );
  if (bytes > (process.platform === "win32" ? 24_000 : 64_000)) return null;
  const sources = new Map<string, string | null>();
  if (added.length === 0 || deleted.length === 0) {
    for (const candidate of paths) sources.set(candidate, null);
  } else {
    await readRenamePairs(compare, parent, head, paths, (candidate, oldPath) => {
      sources.set(candidate, oldPath);
    });
  }
  return { candidates: new Set(paths), sources };
}

function readRenamePairs(
  compare: Compare,
  parent: string,
  head: string,
  paths: string[],
  visit: (candidate: string, oldPath: string | null) => void,
): Promise<void> {
  const pathspec = paths.length
    ? ["--", ...paths.map((candidate) => `:(literal)${candidate}`)]
    : [];
  return readFields(
    [...diffArguments(compare, parent, head), "--diff-filter=ACDRT", "--raw", "-z", ...pathspec],
    { cwd: compare.cwd, envOverlay: { GIT_OPTIONAL_LOCKS: "0" } },
    rawReader((candidate, _header, oldPath) => visit(candidate, oldPath)),
  );
}

async function findCommitRenameSource(
  compare: Compare,
  parent: string,
  head: string,
  path: string,
  hintedPairing?: BoundedRenamePairing | null,
) {
  const pairing =
    hintedPairing === undefined
      ? await readBoundedRenamePairing(compare, parent, head)
      : hintedPairing;
  if (pairing?.candidates.has(path)) return pairing.sources.get(path);
  let source: string | null | undefined;
  await readRenamePairs(compare, parent, head, [], (candidate, oldPath) => {
    if (candidate === path) source = oldPath;
  });
  return source;
}

async function readPairedCommitFile(
  compare: Compare,
  resolved: ResolvedComparison,
  source: string,
  path: string,
): Promise<Comparison> {
  const paired = { ...compare, commitPaths: [source, path] };
  const pathspec = ["--", `:(literal)${source}`, `:(literal)${path}`];
  const bundled = await readCommitPatch(paired, resolved.baseSha, resolved.headSha, pathspec);
  return readComparisonList(paired, resolved, null, bundled);
}

/** The caller has resolved the commit and parent OIDs with Git. */
export async function listCommitPathComparison(
  cwd: string,
  head: string,
  parent: string | undefined,
  path: string,
  renameHint = false,
): Promise<Comparison> {
  const baseSha = parent ?? EMPTY;
  const compare: Compare = {
    cwd,
    base: parent ? { kind: "rev", rev: parent } : { kind: "empty" },
    head: { kind: "rev", rev: head },
    commitPaths: [path],
  };
  const resolved = { baseSha, headSha: head, mergeBaseSha: "", comparisonBaseSha: baseSha };
  // A hint only changes the read order. Git still determines the pairing.
  const hintedPairing =
    parent && renameHint ? await readBoundedRenamePairing(compare, parent, head) : undefined;
  const hinted = hintedPairing?.sources.get(path);
  if (hinted) return readPairedCommitFile(compare, resolved, hinted, path);
  const scopedPatch = await readCommitPatch(compare, baseSha, head, ["--", `:(literal)${path}`]);
  const scoped = await readComparisonList(compare, resolved, null, scopedPatch);
  const file = scoped.files.find((candidate) => candidate.entry.path === path);
  // A path-only diff cannot see rename partners outside its pathspec.
  if (!parent || !file || file.identity.split(" ", 5)[4]?.startsWith("M")) return scoped;
  const target = await findCommitRenameSource(compare, parent, head, path, hintedPairing);
  if (target === null) return scoped;
  await scoped.close();
  if (target === undefined) return { ...scoped, files: [] };
  return readPairedCommitFile(compare, resolved, target, path);
}

async function readComparisonList(
  compare: Compare,
  resolved: ResolvedComparison,
  privateIndex: Awaited<ReturnType<typeof prepareAllChangesIndex>>,
  bundled?: Awaited<ReturnType<typeof readCommitPatch>>,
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
  const tracked = bundled?.tracked ?? (await readTrackedFiles(compare, args, options));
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
  sortComparisonFiles(files);
  // One-shot commit reads always ask Git for the patch and never reuse
  // file identities or poll interpretation changes.
  const gitInputs = compare.commitPaths
    ? null
    : await readComparisonInputs(compare, tracked, worktreeInputs, files, options);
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
    hasInterpretationChanged: gitInputs?.hasInterpretationChanged ?? (async () => false),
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
        bundled?.patch ??
        (file.source.kind === "untracked"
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
          : await patches.read(file, maxPatchBytes));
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
        highlighted = await highlightDiffWithFileContent(parsed, cwd, {
          loadSource: (checkSizes) => sources.read(file, checkSizes),
        });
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

const comparisonPathCollator = new Intl.Collator();
const resolvedComparisonCollation = comparisonPathCollator.resolvedOptions();
const canUseSimpleAsciiPathSort =
  (resolvedComparisonCollation.locale === "en" ||
    resolvedComparisonCollation.locale.startsWith("en-") ||
    resolvedComparisonCollation.locale === "und") &&
  resolvedComparisonCollation.usage === "sort" &&
  resolvedComparisonCollation.sensitivity === "variant" &&
  !resolvedComparisonCollation.ignorePunctuation &&
  !resolvedComparisonCollation.numeric &&
  resolvedComparisonCollation.collation === "default";
const NON_SIMPLE_ASCII_PATH = /[^-./0-9a-z]/;

function compareCodeUnitPaths(
  a: { entry: { path: string } },
  b: { entry: { path: string } },
): number {
  const pathA = a.entry.path;
  const pathB = b.entry.path;
  if (pathA < pathB) return -1;
  if (pathA > pathB) return 1;
  return 0;
}

function compareComparisonFilePaths(
  a: { entry: { path: string } },
  b: { entry: { path: string } },
): number {
  const pathA = a.entry.path;
  const pathB = b.entry.path;
  return pathA === pathB ? 0 : comparisonPathCollator.compare(pathA, pathB);
}

export function sortComparisonFiles<T extends { entry: { path: string } }>(files: T[]): T[] {
  const len = files.length;
  if (len <= 1) return files;
  if (canUseSimpleAsciiPathSort) {
    let allSimple = true;
    let isAsc = true;
    let prev = files[0]!.entry.path;
    if (NON_SIMPLE_ASCII_PATH.test(prev)) {
      allSimple = false;
    } else {
      for (let i = 1; i < len; i++) {
        const curr = files[i]!.entry.path;
        if (NON_SIMPLE_ASCII_PATH.test(curr)) {
          allSimple = false;
          break;
        }
        if (isAsc && curr < prev) isAsc = false;
        prev = curr;
      }
    }
    if (allSimple) {
      return isAsc ? files : files.sort(compareCodeUnitPaths);
    }
  }
  return files.sort(compareComparisonFilePaths);
}

export interface PartitionedWorktreeInputs {
  paths: string[];
  hashedPaths: Set<string>;
  literalContent: Map<string, string>;
}

export function partitionWorktreeInputs(
  interpretationPaths: ReadonlySet<string>,
  worktreeInputs: ReadonlyMap<string, Pick<WorktreeInput, "hashed" | "literal">>,
): PartitionedWorktreeInputs {
  const hashedPaths = new Set<string>();
  const literalContent = new Map<string, string>();
  for (const [path, input] of worktreeInputs) {
    if (input.hashed) hashedPaths.add(path);
    if (input.literal !== null) literalContent.set(path, input.literal);
  }

  const paths: string[] = [];
  let sorted = true;
  let prev = "";
  let first = true;
  for (const path of interpretationPaths) {
    paths.push(path);
    if (!first && path < prev) sorted = false;
    prev = path;
    first = false;
  }
  if (!sorted) paths.sort();

  return { paths, hashedPaths, literalContent };
}

async function readComparisonInputs(
  compare: Compare,
  { interpretationPaths }: { interpretationPaths: Set<string> },
  worktreeInputs: Map<string, WorktreeInput>,
  files: ListedFile[],
  options: GitCommandOptions,
) {
  const { paths, hashedPaths, literalContent } = partitionWorktreeInputs(
    interpretationPaths,
    worktreeInputs,
  );
  const gitInputs = await readGitInputs({
    paths,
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
      file.identity = `${encodeKeyPart(input.oldMode)}\0${encodeKeyPart(input.oldBlob)}\0${encodeKeyPart(identity)}\0${encodeKeyPart(oldIdentity)}`;
      continue;
    }
    file.identity += `\0${encodeKeyPart(identity)}\0${encodeKeyPart(oldIdentity)}`;
  }
  return gitInputs;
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
  const pathspec = compare.commitPaths
    ? ["--", ...compare.commitPaths.map((path) => `:(literal)${path}`)]
    : [];
  if (compare.head.kind === "rev" && !compare.ignoreWhitespace) {
    const revision = await readRevisionFiles(args, options, pathspec);
    if (revision) return revision;
  }
  let readyStats: Awaited<ReturnType<typeof readStats>> | undefined;
  const pending: Array<{ path: string; header: RawHeader; oldPath: string | null }> = [];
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
  const rawRead = readFields(
    [...args.filter((arg) => arg !== "-w"), "--raw", "--no-abbrev", "-z", ...pathspec],
    options,
    rawReader((path, header, oldPath) => {
      if (readyStats) addTrackedFile(path, header, oldPath, readyStats);
      else pending.push({ path, header, oldPath });
    }),
  );

  function addTrackedFile(
    path: string,
    header: RawHeader,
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
    const file = trackedFile(path, header, oldPath, counts);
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
      file.identity = "";
    }

    files.push(file);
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
