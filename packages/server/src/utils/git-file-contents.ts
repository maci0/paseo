import { runGitCommandBytes, runGitCommand } from "./run-git-command.js";

// Match the existing git-show ceiling. Oversized batches use bounded per-file reads.
const MAX_CONTENT_BYTES = 20 * 1024 * 1024;

/** Null means the batch cannot preserve per-file read semantics within its budget. */
export async function readGitFileContents(
  cwd: string,
  specs: string[],
): Promise<Map<string, string | null> | null> {
  const unique = [...new Set(specs)];
  if (unique.length === 0) return new Map();
  // The line-based batch protocol cannot represent embedded newlines.
  if (unique.some((spec) => spec.includes("\n"))) return null;
  const result = await runGitCommandBytes(["cat-file", "--batch"], {
    cwd,
    input: unique.join("\n") + "\n",
    envOverlay: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    maxOutputBytes: MAX_CONTENT_BYTES,
  });
  if (result.truncated) return null;
  const contents = new Map<string, string | null>();
  let offset = 0;
  for (const spec of unique) {
    const end = result.stdout.indexOf(10, offset);
    if (end < 0) throw new Error("Incomplete git object header");
    const header = result.stdout.subarray(offset, end).toString("utf8");
    offset = end + 1;
    if (header === `${spec} missing`) {
      contents.set(spec, null);
      continue;
    }
    const match = /^[a-f0-9]+ blob (\d+)$/.exec(header);
    // Submodules and other non-blob objects retain git-show behavior.
    if (!match) return null;
    const size = Number(match[1]);
    if (
      !Number.isSafeInteger(size) ||
      offset + size >= result.stdout.length ||
      result.stdout[offset + size] !== 10
    )
      throw new Error("Invalid git object length");
    contents.set(spec, result.stdout.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  if (offset !== result.stdout.length) throw new Error("Unexpected git object output");
  return contents;
}

/** Preflight likely large sources so Git never writes their blob bodies to the pipe. */
export async function readGitFileContentsWithinBudget(
  cwd: string,
  specs: string[],
  maxBlobBytes: number,
): Promise<Map<string, string | null> | null> {
  const unique = [...new Set(specs)];
  if (unique.some((spec) => spec.includes("\n"))) return null;
  if (unique.length === 0) return new Map();
  const result = await runGitCommand(["cat-file", "--batch-check=%(objecttype) %(objectsize)"], {
    cwd,
    input: unique.join("\n") + "\n",
    envOverlay: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  if (result.truncated) return null;
  const rows = result.stdout.trimEnd().split("\n");
  if (rows.length !== unique.length) return null;
  const selected: string[] = [];
  const contents = new Map<string, string | null>();
  for (let index = 0; index < unique.length; index++) {
    const spec = unique[index]!;
    const row = rows[index]!;
    contents.set(spec, null);
    if (row === `${spec} missing`) continue;
    const match = /^blob (\d+)$/.exec(row);
    if (!match) return null;
    if (Number(match[1]) <= maxBlobBytes) selected.push(spec);
  }
  const loaded = await readGitFileContents(cwd, selected);
  if (!loaded) return null;
  for (const [spec, content] of loaded) contents.set(spec, content);
  return contents;
}

export async function readGitFileContentAtRef(
  cwd: string,
  ref: string,
  path: string,
): Promise<string | null> {
  const result = await runGitCommand(["show", `${ref}:${path}`], {
    cwd,
    envOverlay: { GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    acceptExitCodes: [0, 128],
  });
  if (result.exitCode !== 0 || result.truncated) return null;
  return result.stdout;
}
