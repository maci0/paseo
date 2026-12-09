import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  computeInputIdentity,
  createAttributeAccumulator,
  quoteJsonString,
  quotePath,
  readGitInputs,
} from "./inputs.js";

function baselineQuotePath(path: string): string {
  let quoted = '"';
  for (const byte of Buffer.from(path)) {
    quoted +=
      byte >= 32 && byte <= 126 && byte !== 34 && byte !== 92
        ? String.fromCharCode(byte)
        : `\\${byte.toString(8).padStart(3, "0")}`;
  }
  return quoted + '"';
}

function baselineFingerprint(
  configIdentity: string,
  triples: ReadonlyArray<readonly [path: string, key: string, field: string]>,
) {
  const attributes = new Map<string, string[]>();
  for (const [path, key, field] of triples) {
    let values = attributes.get(path);
    if (!values) attributes.set(path, (values = []));
    values.push(JSON.stringify([key, field]));
  }
  const hash = createHash("sha256").update(configIdentity);
  for (const filename of [...attributes.keys()].sort()) {
    hash.update(JSON.stringify([filename, attributes.get(filename)!.sort()])).update("\0");
  }
  return {
    fingerprint: hash.digest("hex"),
    attributes,
  };
}

function baselineIdentity(
  config: string,
  attributes: string[] | undefined,
  content: string | null,
) {
  return createHash("sha256")
    .update(JSON.stringify([config, attributes ?? [], content]))
    .digest("hex");
}

describe("quotePath", () => {
  test("matches baseline for empty, plain ASCII, spaces, and punctuation", () => {
    const cases = [
      "",
      "a",
      "src/server/diff/inputs.ts",
      "path with spaces/file name (1) [copy].txt",
      " !#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~",
    ];
    for (const input of cases) {
      expect(quotePath(input)).toBe(baselineQuotePath(input));
      expect(quotePath(input)).toBe(`"${input}"`);
    }
  });

  test("matches baseline for quotes, backslashes, control chars, DEL, UTF-8, and lone surrogates", () => {
    const cases = [
      '"',
      "\\",
      'dir/"quoted"\\file.ts',
      "leading\0null",
      "tab\there\nnewline\rcarriage\x1funit-sep\x7fdel",
      "café/naïve.ts",
      "中文/日本語/한국어.md",
      "emoji/🚀-launch.ts",
      'mixed/plain-prefix-"quote"-café-🚀-plain-suffix.ts',
      "lone-high-\ud800-and-low-\udfff.txt",
      "\x00\x01\x02\x07\x08\x09\x0a\x0b\x0c\x0d\x1b\x1f\x20\x22\x5c\x7e\x7f",
    ];
    for (const input of cases) {
      expect(quotePath(input)).toBe(baselineQuotePath(input));
    }
  });

  test("matches baseline for every single ASCII byte 0x00..0x7f", () => {
    for (let code = 0; code <= 0x7f; code++) {
      const ch = String.fromCharCode(code);
      expect(quotePath(ch)).toBe(baselineQuotePath(ch));
      expect(quotePath(`prefix/${ch}/suffix`)).toBe(baselineQuotePath(`prefix/${ch}/suffix`));
    }
  });
});

describe("attribute fingerprinting and input identity", () => {
  const configIdentity = createHash("sha256").update("core.autocrlf=false\0").digest("hex");

  test("matches baseline for empty attributes", () => {
    const base = baselineFingerprint(configIdentity, []);
    const acc = createAttributeAccumulator();
    const res = acc.fingerprint(configIdentity, true);
    expect(res.fingerprint).toBe(base.fingerprint);
    expect(res.serializedAttributes.size).toBe(0);
    expect(computeInputIdentity(quoteJsonString(configIdentity), undefined, null)).toBe(
      baselineIdentity(configIdentity, undefined, null),
    );
  });

  test("preserves exact sort order when single-quoted vs double-quoted order diverges", () => {
    // "a" -> ["a","x"] (char 3 is '"' = 34)
    // "a!" -> ["a!","x"] (char 3 is '!' = 33 < 34)
    // "aA" -> ["aA","x"] (char 3 is 'A' = 65 > 34, whereas in double-quoted '\"' is 92 > 65)
    const triples: Array<[string, string, string]> = [
      ["file.ts", "aA", "x"],
      ["file.ts", "a", "x"],
      ["file.ts", "a!", "x"],
      ["file.ts", 'k"quote', "v\\slash"],
      ["file.ts", "k\nnewline", "v\ttab\x00null"],
    ];
    const base = baselineFingerprint(configIdentity, triples);
    for (const retainSerialized of [false, true]) {
      const acc = createAttributeAccumulator();
      for (const [p, k, v] of triples) acc.add(p, k, v);
      const res = acc.fingerprint(configIdentity, retainSerialized);
      expect(res.fingerprint).toBe(base.fingerprint);
      if (retainSerialized) {
        expect(
          computeInputIdentity(
            quoteJsonString(configIdentity),
            res.serializedAttributes.get("file.ts"),
            "deadbeef",
          ),
        ).toBe(baselineIdentity(configIdentity, base.attributes.get("file.ts"), "deadbeef"));
      }
    }
  });

  test("matches baseline across sorted, unsorted, interleaved paths, and >16 attrs per file", () => {
    const triples: Array<[string, string, string]> = [];
    // File with 24 attributes (triggers Array.prototype.sort branch > 16)
    for (let i = 23; i >= 0; i--) {
      triples.push(["z-many.ts", `attr-${String(i).padStart(2, "0")}`, `val-${i % 5}`]);
    }
    // Unsorted filenames + interleaved records + special chars + Unicode + lone surrogates
    triples.push(
      ["b.ts", "text", "auto"],
      ["a.ts", "eol", "lf"],
      ["b.ts", "diff", "typescript"],
      ['dir/"special"\\file\n.ts', "filter", 'lfs "v1" \\ \ud800'],
      ["café/🚀.ts", "binary", "set"],
    );

    const base = baselineFingerprint(configIdentity, triples);
    const acc = createAttributeAccumulator();
    for (const [p, k, v] of triples) acc.add(p, k, v);
    const res = acc.fingerprint(configIdentity, true);

    expect(res.fingerprint).toBe(base.fingerprint);
    const quotedConfig = quoteJsonString(configIdentity);
    for (const [filename, attrs] of base.attributes) {
      expect(computeInputIdentity(quotedConfig, res.serializedAttributes.get(filename), null)).toBe(
        baselineIdentity(configIdentity, attrs, null),
      );
      expect(
        computeInputIdentity(quotedConfig, res.serializedAttributes.get(filename), 'content "x"\n'),
      ).toBe(baselineIdentity(configIdentity, attrs, 'content "x"\n'));
    }
  });

  test("matches baseline across multi-chunk (>32KB) attribute payloads", () => {
    const triples: Array<[string, string, string]> = [];
    for (let i = 0; i < 600; i++) {
      const path = `packages/server/src/dir-${String(i % 20).padStart(2, "0")}/file-${String(i).padStart(4, "0")}.ts`;
      triples.push([path, "text", "auto"]);
      triples.push([path, "eol", "lf"]);
      triples.push([path, "diff", "typescript"]);
    }

    const base = baselineFingerprint(configIdentity, triples);
    const accFast = createAttributeAccumulator();
    for (const [p, k, v] of triples) accFast.add(p, k, v);
    const resNoRetain = accFast.fingerprint(configIdentity, false);
    expect(resNoRetain.fingerprint).toBe(base.fingerprint);

    const accRetain = createAttributeAccumulator();
    for (const [p, k, v] of triples) accRetain.add(p, k, v);
    const resRetain = accRetain.fingerprint(configIdentity, true);
    expect(resRetain.fingerprint).toBe(base.fingerprint);
  });

  test("readGitInputs hashes blob identities and detects gitattributes changes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "diff-inputs-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await writeFile(join(cwd, ".gitattributes"), "*.ts text eol=lf\n");
      await writeFile(join(cwd, "plain.ts"), "export const a = 1;\n");
      await writeFile(join(cwd, 'café "quoted".txt'), "hello\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "init");

      const paths = ["plain.ts", 'café "quoted".txt', "missing.ts"];
      const inputs = await readGitInputs({
        paths,
        hashedPaths: new Set(["plain.ts", 'café "quoted".txt']),
        options: { cwd },
      });

      expect(inputs.identityFor("plain.ts")).not.toBe(inputs.identityFor('café "quoted".txt'));
      expect(inputs.identityFor("missing.ts")).toHaveLength(64);
      expect(await inputs.hasInterpretationChanged()).toBe(false);

      await writeFile(join(cwd, ".gitattributes"), "*.ts text eol=crlf\n");
      expect(await inputs.hasInterpretationChanged()).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
