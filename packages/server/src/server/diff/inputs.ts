import { createHash } from "node:crypto";
import { createGitOutputFields } from "../../utils/git-output-fields.js";
import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";

interface Interpretation {
  config: string;
  serializedAttributes: Map<string, string>;
  fingerprint: string;
}

interface PairEntry {
  raw: string;
  quoted: string;
  commaQuoted: string;
}

const HASH_CHUNK_BYTES = 32_768;

const QUOTE_BYTE_TABLE: readonly string[] = Array.from({ length: 256 }, (_, byte) =>
  byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92
    ? String.fromCharCode(byte)
    : `\\${byte.toString(8).padStart(3, "0")}`,
);

// Reuse depends on Git's interpretation, not just filesystem metadata. Ask Git
// for effective attributes/config and filtered blob identities without writing objects.
interface ReadGitInputsOptions {
  paths: string[];
  hashedPaths: ReadonlySet<string>;
  options: GitCommandOptions;
  literalContent?: ReadonlyMap<string, string>;
}

export async function readGitInputs({
  paths,
  hashedPaths,
  options,
  literalContent = new Map(),
}: ReadGitInputsOptions) {
  const regular = hashedPaths.size ? paths.filter((path) => hashedPaths.has(path)) : [];
  const [interpretation, blobByPath] = await Promise.all([
    readInterpretation(paths, options, true),
    readBlobIdentities(regular, options),
  ]);
  const quotedConfig = quoteJsonString(interpretation.config);
  const defaultIdentity = computeInputIdentity(quotedConfig, undefined, null);
  return {
    identityFor(path: string) {
      const serializedAttributes = interpretation.serializedAttributes.get(path);
      const content = blobByPath.get(path) ?? literalContent.get(path) ?? null;
      return serializedAttributes || content !== null
        ? computeInputIdentity(quotedConfig, serializedAttributes, content)
        : defaultIdentity;
    },
    hasAttributes(path: string) {
      return interpretation.serializedAttributes.has(path);
    },
    hasInterpretationChanged: interpretationCheck(paths, options.cwd, interpretation.fingerprint),
  };
}

async function readBlobIdentities(paths: string[], options: GitCommandOptions) {
  const blobs = new Map<string, string>();
  if (!paths.length) return blobs;
  let index = 0;
  const fields = createGitOutputFields("\n", (hash) => {
    const path = paths[index++];
    if (path === undefined) throw new Error("Git returned excess blob identities");
    blobs.set(path, hash.trimEnd());
  });
  const result = await runGitCommand(["hash-object", "--stdin-paths"], {
    timeout: 180_000,
    ...options,
    input: paths.map(quotePath).join("\n") + "\n",
    maxOutputBytes: Infinity,
    onStdout: fields.write,
  });
  fields.finish(result.stdout);
  if (result.truncated || index !== paths.length)
    throw new Error("Git returned incomplete blob identities");
  return blobs;
}

function interpretationCheck(
  paths: string[],
  cwd: string,
  baseline: string,
): () => Promise<boolean> {
  // Retain only the input description, never a comparison's patch/source pages.
  return async () => {
    const current = await readInterpretation(
      paths,
      {
        cwd,
        envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
      },
      false,
    );
    return current.fingerprint !== baseline;
  };
}

async function readInterpretation(
  paths: string[],
  options: GitCommandOptions,
  retainSerialized: boolean,
): Promise<Interpretation> {
  if (!paths.length) return { config: "", serializedAttributes: new Map(), fingerprint: "" };
  const accumulator = createAttributeAccumulator();
  let path: string | undefined;
  let key: string | undefined;
  const fields = createGitOutputFields("\0", (field) => {
    if (path === undefined) {
      path = field;
    } else if (key === undefined) {
      key = field;
    } else {
      accumulator.add(path, key, field);
      path = key = undefined;
    }
  });
  const [config, result] = await Promise.all([
    runGitCommand(["config", "--null", "--list"], options),
    runGitCommand(["check-attr", "--all", "-z", "--stdin"], {
      timeout: 180_000,
      ...options,
      input: paths.join("\0") + "\0",
      maxOutputBytes: Infinity,
      onStdout: fields.write,
    }),
  ]);
  if (config.truncated || result.truncated)
    throw new Error("Git input identity exceeded the output budget");
  fields.finish(result.stdout);
  if (path !== undefined) throw new Error("Git returned invalid attributes");
  const configIdentity = createHash("sha256").update(config.stdout).digest("hex");
  const { fingerprint, serializedAttributes } = accumulator.fingerprint(
    configIdentity,
    retainSerialized,
  );
  return {
    config: configIdentity,
    serializedAttributes,
    fingerprint,
  };
}

export interface AttributeAccumulator {
  add(path: string, key: string, field: string): void;
  fingerprint(
    configIdentity: string,
    retainSerialized?: boolean,
  ): { fingerprint: string; serializedAttributes: Map<string, string> };
}

export function createAttributeAccumulator(): AttributeAccumulator {
  const attributes = new Map<string, PairEntry[]>();
  const pairCache = new Map<string, Map<string, PairEntry>>();
  let lastPath: string | undefined;
  let lastValues: PairEntry[] | undefined;
  let prevNewPath: string | undefined;
  let keysSorted = true;

  return {
    add(path: string, key: string, field: string) {
      let values: PairEntry[];
      if (path === lastPath) {
        values = lastValues!;
      } else {
        let existing = attributes.get(path);
        if (!existing) {
          attributes.set(path, (existing = []));
          if (keysSorted && prevNewPath !== undefined && prevNewPath > path) {
            keysSorted = false;
          }
          prevNewPath = path;
        }
        values = existing;
        lastPath = path;
        lastValues = values;
      }
      let byField = pairCache.get(key);
      let entry = byField?.get(field);
      if (entry === undefined) {
        if (!byField) pairCache.set(key, (byField = new Map()));
        const raw = formatAttributePair(key, field);
        const quoted = JSON.stringify(raw);
        entry = { raw, quoted, commaQuoted: `,${quoted}` };
        byField.set(field, entry);
      }
      values.push(entry);
    },

    fingerprint(configIdentity: string, retainSerialized = false) {
      const serializedAttributes = new Map<string, string>();
      const hash = createHash("sha256").update(configIdentity);
      let chunk = "";

      const flushFile = (filename: string, values: PairEntry[]) => {
        sortPairEntries(values);
        if (retainSerialized) {
          let serialized = `[${values[0]!.quoted}`;
          for (let j = 1; j < values.length; j++) {
            serialized += values[j]!.commaQuoted;
          }
          serialized += "]";
          serializedAttributes.set(filename, serialized);
          chunk += `[${quoteJsonString(filename)},${serialized}]\0`;
        } else {
          chunk += `[${quoteJsonString(filename)},[${values[0]!.quoted}`;
          for (let j = 1; j < values.length; j++) {
            chunk += values[j]!.commaQuoted;
          }
          chunk += "]]\0";
        }
        if (chunk.length >= HASH_CHUNK_BYTES) {
          hash.update(chunk);
          chunk = "";
        }
      };

      if (keysSorted) {
        for (const [filename, values] of attributes) {
          flushFile(filename, values);
        }
      } else {
        const filenames = Array.from(attributes.keys()).sort();
        for (let i = 0; i < filenames.length; i++) {
          const filename = filenames[i]!;
          flushFile(filename, attributes.get(filename)!);
        }
      }

      if (chunk.length > 0) hash.update(chunk);
      return {
        fingerprint: hash.digest("hex"),
        serializedAttributes,
      };
    },
  };
}

export function computeInputIdentity(
  quotedConfig: string,
  serializedAttributes: string | undefined,
  content: string | null,
): string {
  const quotedContent = content === null ? "null" : quoteJsonString(content);
  return createHash("sha256")
    .update(`[${quotedConfig},${serializedAttributes ?? "[]"},${quotedContent}]`)
    .digest("hex");
}

function isPlainJsonString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c || (code >= 0xd800 && code <= 0xdfff)) {
      return false;
    }
  }
  return true;
}

function formatAttributePair(key: string, field: string): string {
  if (isPlainJsonString(key) && isPlainJsonString(field)) {
    return `["${key}","${field}"]`;
  }
  return JSON.stringify([key, field]);
}

export function quoteJsonString(value: string): string {
  return isPlainJsonString(value) ? `"${value}"` : JSON.stringify(value);
}

function sortPairEntries(values: PairEntry[]): void {
  const len = values.length;
  if (len <= 1) return;
  if (len <= 16) {
    for (let i = 1; i < len; i++) {
      const current = values[i]!;
      const currentRaw = current.raw;
      let j = i - 1;
      if (values[j]!.raw <= currentRaw) continue;
      while (j >= 0 && values[j]!.raw > currentRaw) {
        values[j + 1] = values[j]!;
        j--;
      }
      values[j + 1] = current;
    }
    return;
  }
  values.sort((a, b) => {
    if (a.raw < b.raw) return -1;
    if (a.raw > b.raw) return 1;
    return 0;
  });
}

export function quotePath(path: string): string {
  const len = path.length;
  for (let i = 0; i < len; i++) {
    const code = path.charCodeAt(i);
    if (code < 32 || code > 126 || code === 34 || code === 92) {
      let quoted = `"${path.slice(0, i)}`;
      const bytes = Buffer.from(path.slice(i));
      for (let j = 0; j < bytes.length; j++) {
        quoted += QUOTE_BYTE_TABLE[bytes[j]!]!;
      }
      return `${quoted}"`;
    }
  }
  return `"${path}"`;
}
