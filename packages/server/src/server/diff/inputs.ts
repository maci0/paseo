import { createHash } from "node:crypto";
import { createGitOutputFields } from "../../utils/git-output-fields.js";
import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";

interface Interpretation {
  config: string;
  attributes: Map<string, string[]>;
  fingerprint: string;
}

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
    readInterpretation(paths, options),
    readBlobIdentities(regular, options),
  ]);
  const defaultIdentity = fingerprint([interpretation.config, [], null]);
  return {
    identityFor(path: string) {
      const attributes = interpretation.attributes.get(path);
      const content = blobByPath.get(path) ?? literalContent.get(path) ?? null;
      return attributes || content !== null
        ? fingerprint([interpretation.config, attributes ?? [], content])
        : defaultIdentity;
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
    const current = await readInterpretation(paths, {
      cwd,
      envOverlay: { GIT_OPTIONAL_LOCKS: "0" },
    });
    return current.fingerprint !== baseline;
  };
}

async function readInterpretation(
  paths: string[],
  options: GitCommandOptions,
): Promise<Interpretation> {
  if (!paths.length) return { config: "", attributes: new Map(), fingerprint: "" };
  const attributes = new Map<string, string[]>();
  let path: string | undefined;
  let key: string | undefined;
  const fields = createGitOutputFields("\0", (field) => {
    if (path === undefined) {
      path = field;
    } else if (key === undefined) {
      key = field;
    } else {
      let values = attributes.get(path);
      if (!values) attributes.set(path, (values = []));
      values.push(JSON.stringify([key, field]));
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
  const hash = createHash("sha256").update(configIdentity);
  for (const filename of [...attributes.keys()].sort()) {
    hash.update(JSON.stringify([filename, attributes.get(filename)!.sort()])).update("\0");
  }
  return {
    config: configIdentity,
    attributes,
    fingerprint: hash.digest("hex"),
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function quotePath(path: string): string {
  let quoted = '"';
  for (const byte of Buffer.from(path)) {
    quoted +=
      byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92
        ? String.fromCharCode(byte)
        : `\\${byte.toString(8).padStart(3, "0")}`;
  }
  return quoted + '"';
}
