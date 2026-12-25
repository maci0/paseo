import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { startGitCommandMetrics, stopGitCommandMetrics } from "../../utils/run-git-command.js";
import type { ListedFile } from "./git.js";
import { HighlightSources } from "./sources.js";

function makeListedFile(path: string): ListedFile {
  return {
    entry: {
      path,
      oldPath: null,
      change: "modified",
      content: "text",
      additions: 1,
      deletions: 0,
      body: true,
    },
    identity: "",
    source: { kind: "tracked" },
  };
}

describe("HighlightSources.read", () => {
  test("skips git cat-file reads when only unneeded highlight sides exist", async () => {
    const cwd = await createTempDir("diff-sources-need-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    try {
      git("init", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      await writeFile(join(cwd, "a.ts"), "export const a = 1;\n");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "commit", "-m", "base");
      const baseSha = git("rev-parse", "HEAD");
      await writeFile(join(cwd, "a.ts"), "export const a = 1;\nexport const b = 2;\n");

      const file = makeListedFile("a.ts");
      const sources = new HighlightSources({ cwd, baseSha, headSha: null, files: [file] });

      startGitCommandMetrics();
      const ctx = await sources.read(file, { needOld: false, needNew: true });
      const metrics = stopGitCommandMetrics();

      expect(ctx).toEqual({ oldFileContent: null, newFileContent: undefined });
      expect(metrics.commands.filter((c) => c.args[0] === "cat-file")).toHaveLength(0);
    } finally {
      await removeTempDir(cwd);
    }
  }, 30_000);
});
