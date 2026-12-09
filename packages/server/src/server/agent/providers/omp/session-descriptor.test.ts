import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import {
  listOmpImportableSessions,
  type RankedSessionFile,
  readOmpImportSessionConfig,
  resolveOmpSessionFile,
  selectTopRankedOmpSessionFiles,
} from "./session-descriptor.js";

async function writeSession(root: string, relativePath: string, lines: unknown[]): Promise<string> {
  const filePath = path.join(root, "sessions", relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  return filePath;
}

describe("OMP session descriptor", () => {
  test("cwd filtering continues past the global candidate overscan", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-cwd-limit-"));
    const sessionsDir = path.join(root, "sessions");
    const requestedCwd = path.join(root, "requested");
    const otherCwd = path.join(root, "other");
    const requestedFile = await writeSession(root, "requested/requested.jsonl", [
      {
        type: "session",
        id: "requested-session",
        timestamp: "2026-06-01T00:00:00.000Z",
        cwd: requestedCwd,
      },
    ]);
    await utimes(requestedFile, new Date("2026-06-01"), new Date("2026-06-01"));

    await Promise.all(
      Array.from({ length: 400 }, async (_, index) => {
        const file = await writeSession(root, `other/${index}.jsonl`, [
          {
            type: "session",
            id: `other-${index}`,
            timestamp: "2026-06-02T00:00:00.000Z",
            cwd: otherCwd,
          },
        ]);
        await utimes(file, new Date("2026-06-02"), new Date("2026-06-02"));
      }),
    );

    await expect(
      listOmpImportableSessions({ sessionDir: sessionsDir, cwd: requestedCwd, limit: 1 }),
    ).resolves.toEqual([
      expect.objectContaining({ providerHandleId: requestedFile, cwd: requestedCwd }),
    ]);
  });

  test("reads title-first sessions and OMP combined model identifiers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-title-first-"));
    const cwd = path.join(root, "repo");
    const sessionFile = await writeSession(root, "project/session.jsonl", [
      {
        type: "title",
        id: "title-1",
        timestamp: "2026-06-09T00:00:00.000Z",
        title: "Deploy Paseo and verify",
      },
      {
        type: "session",
        version: 3,
        id: "session-title-first",
        timestamp: "2026-06-09T00:00:00.100Z",
        cwd,
      },
      {
        type: "model_change",
        id: "model-1",
        timestamp: "2026-06-09T00:00:00.200Z",
        model: "openai-codex/gpt-5.1",
      },
      {
        type: "message",
        id: "user-1",
        timestamp: "2026-06-09T00:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "import me" }] },
      },
    ]);

    await expect(
      listOmpImportableSessions({ sessionDir: path.join(root, "sessions") }),
    ).resolves.toEqual([
      expect.objectContaining({
        providerHandleId: sessionFile,
        cwd,
        title: "Deploy Paseo and verify",
        firstPromptPreview: "import me",
      }),
    ]);
    await expect(readOmpImportSessionConfig(sessionFile)).resolves.toEqual({
      model: "openai-codex/gpt-5.1",
    });
  });

  test("resolves a bare session id to its file and reads the same import config", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-by-id-"));
    const sessionDir = path.join(root, "sessions");
    const cwd = path.join(root, "repo");
    const sessionId = "01a03dc8-77bb-7000-b0a3-bb7d25477e81";
    const sessionFile = await writeSession(
      root,
      `project/2026-08-26T11-15-43-163Z_${sessionId}.jsonl`,
      [
        { type: "title", v: 1, title: "", updatedAt: "2026-08-26T11:15:43.163Z" },
        { type: "session", version: 3, id: sessionId, timestamp: "2026-08-26T11:15:43.163Z", cwd },
        {
          type: "model_change",
          id: "model-1",
          timestamp: "2026-08-26T11:15:43.200Z",
          model: "anthropic/claude-opus-5",
        },
      ],
    );
    // A decoy whose filename does not follow the `<timestamp>_<id>` convention
    // but whose header carries the id must still be found.
    const oddlyNamedId = "renamed-session";
    const oddlyNamed = await writeSession(root, "project/notes.jsonl", [
      { type: "session", id: oddlyNamedId, timestamp: "2026-08-27T00:00:00.000Z", cwd },
      {
        type: "model_change",
        id: "model-2",
        timestamp: "2026-08-27T00:00:00.100Z",
        model: "mimorouter/claude-fable-5-1",
      },
    ]);

    await expect(resolveOmpSessionFile(sessionId, { sessionDir })).resolves.toBe(sessionFile);
    await expect(resolveOmpSessionFile(sessionFile, { sessionDir })).resolves.toBe(sessionFile);
    await expect(resolveOmpSessionFile(oddlyNamedId, { sessionDir })).resolves.toBe(oddlyNamed);
    await expect(resolveOmpSessionFile("does-not-exist", { sessionDir })).resolves.toBeNull();

    const byId = await readOmpImportSessionConfig(sessionId, { sessionDir });
    const byPath = await readOmpImportSessionConfig(sessionFile, { sessionDir });
    expect(byId).toEqual({ model: "anthropic/claude-opus-5" });
    expect(byId).toEqual(byPath);
    await expect(readOmpImportSessionConfig("does-not-exist", { sessionDir })).resolves.toEqual({});
  });

  test("keeps recent nested OMP subagent sessions importable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-nested-"));
    const cwd = path.join(root, "repo");
    const parent = await writeSession(root, "project/parent.jsonl", [
      { type: "session", id: "parent", timestamp: "2026-06-10T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "parent-user",
        timestamp: "2026-06-10T00:00:01.000Z",
        message: { role: "user", content: "parent prompt" },
      },
    ]);
    const child = await writeSession(root, "project/parent/Explore.jsonl", [
      { type: "session", id: "child", timestamp: "2026-06-09T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "child-user",
        timestamp: "2026-06-09T00:00:01.000Z",
        message: { role: "user", content: "child prompt" },
      },
    ]);
    await utimes(parent, new Date("2026-06-08"), new Date("2026-06-08"));
    await utimes(child, new Date("2026-06-09"), new Date("2026-06-09"));

    await expect(
      listOmpImportableSessions({ sessionDir: path.join(root, "sessions"), limit: 1 }),
    ).resolves.toEqual([
      expect.objectContaining({
        providerHandleId: child,
        title: "Explore",
        firstPromptPreview: "child prompt",
      }),
    ]);
  });

  test("uses OMP's own default session directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-session-home-"));
    const cwd = path.join(home, "repo");
    const sessionFile = path.join(home, ".omp", "agent", "sessions", "project", "session.jsonl");
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(
      sessionFile,
      `${JSON.stringify({ type: "session", id: "default-dir", timestamp: "2026-06-09", cwd })}\n`,
      "utf8",
    );

    await expect(listOmpImportableSessions({ homeDir: home, env: {} })).resolves.toEqual([
      expect.objectContaining({ providerHandleId: sessionFile, cwd }),
    ]);
  });

  test("uses a named OMP profile's session directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-profile-home-"));
    const cwd = path.join(home, "repo");
    const sessionFile = path.join(
      home,
      ".omp",
      "profiles",
      "qa",
      "agent",
      "sessions",
      "project",
      "profile.jsonl",
    );
    await mkdir(path.dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, JSON.stringify({ type: "session", id: "qa-profile", cwd }));

    await expect(
      listOmpImportableSessions({
        homeDir: home,
        env: {},
        runtimeSettings: { env: { OMP_PROFILE: "qa" } },
      }),
    ).resolves.toEqual([expect.objectContaining({ providerHandleId: sessionFile })]);
  });

  test.skipIf(process.platform === "win32")(
    "uses a profile's XDG data directory after OMP has created it",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-xdg-home-"));
      const cwd = path.join(home, "repo");
      const xdgDataHome = path.join(home, "xdg-data");
      const sessionFile = path.join(
        xdgDataHome,
        "omp",
        "profiles",
        "qa",
        "sessions",
        "project",
        "session.jsonl",
      );
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, JSON.stringify({ type: "session", id: "xdg-profile", cwd }));

      await expect(
        listOmpImportableSessions({
          homeDir: home,
          env: { OMP_PROFILE: "qa", XDG_DATA_HOME: xdgDataHome },
        }),
      ).resolves.toEqual([expect.objectContaining({ providerHandleId: sessionFile })]);
    },
  );

  test.runIf(process.platform === "win32")(
    "ignores a profile's XDG data directory on Windows",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-omp-windows-xdg-home-"));
      const cwd = path.join(home, "repo");
      const xdgDataHome = path.join(home, "xdg-data");
      const xdgSessionFile = path.join(
        xdgDataHome,
        "omp",
        "profiles",
        "qa",
        "sessions",
        "project",
        "xdg.jsonl",
      );
      const profileSessionFile = path.join(
        home,
        ".omp",
        "profiles",
        "qa",
        "agent",
        "sessions",
        "project",
        "profile.jsonl",
      );
      await Promise.all([
        mkdir(path.dirname(xdgSessionFile), { recursive: true }),
        mkdir(path.dirname(profileSessionFile), { recursive: true }),
      ]);
      await Promise.all([
        writeFile(xdgSessionFile, JSON.stringify({ type: "session", id: "xdg-profile", cwd })),
        writeFile(profileSessionFile, JSON.stringify({ type: "session", id: "qa-profile", cwd })),
      ]);

      await expect(
        listOmpImportableSessions({
          homeDir: home,
          env: { OMP_PROFILE: "qa", XDG_DATA_HOME: xdgDataHome },
        }),
      ).resolves.toEqual([expect.objectContaining({ providerHandleId: profileSessionFile })]);
    },
  );

  function baselineSelectTopRankedOmpSessionFiles(
    entries: readonly RankedSessionFile[],
    limit?: number,
  ): RankedSessionFile[] {
    const sorted = entries
      .slice()
      .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
    if (limit === undefined) {
      return sorted;
    }
    const maxResults = Math.floor(limit);
    if (!(maxResults > 0)) {
      return [];
    }
    return sorted.slice(0, maxResults);
  }

  function makeRankedEntry(index: number, mtimeMs: number): RankedSessionFile {
    return {
      file: `/sessions/project-${index % 8}/session-${index}.jsonl`,
      mtime: new Date(mtimeMs),
    };
  }

  function createMulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test("selectTopRankedOmpSessionFiles handles empty, single, and non-positive limits", () => {
    expect(selectTopRankedOmpSessionFiles([], 20)).toEqual([]);
    expect(selectTopRankedOmpSessionFiles([], undefined)).toEqual([]);

    const single = [makeRankedEntry(0, 1_700_000_000_000)];
    expect(selectTopRankedOmpSessionFiles(single, 0)).toEqual([]);
    expect(selectTopRankedOmpSessionFiles(single, -5)).toEqual([]);
    expect(selectTopRankedOmpSessionFiles(single, Number.NaN)).toEqual([]);
    expect(selectTopRankedOmpSessionFiles(single, 1)).toEqual(single);
    expect(selectTopRankedOmpSessionFiles(single, 500)).toEqual(single);
    expect(selectTopRankedOmpSessionFiles(single, undefined)).toEqual(single);
  });

  test("selectTopRankedOmpSessionFiles matches baseline across limits 0, 1, 20, 500, >N, and undefined", () => {
    const rand = createMulberry32(0x1a2b3c4d);
    const baseMs = 1_730_000_000_000;
    const entries = Array.from({ length: 1_200 }, (_, i) =>
      makeRankedEntry(i, baseMs + Math.floor(rand() * 100_000) * 1000),
    );
    const snapshot = entries.slice();

    for (const limit of [0, 1, 2, 20, 500, 600, 601, 1_200, 2_500, undefined]) {
      const actual = selectTopRankedOmpSessionFiles(entries, limit);
      const expected = baselineSelectTopRankedOmpSessionFiles(entries, limit);
      expect(actual).toEqual(expected);
    }

    expect(entries).toEqual(snapshot);
  });

  test("selectTopRankedOmpSessionFiles preserves stable tie-breaking for equal mtimes", () => {
    const entries = [
      makeRankedEntry(0, 1_000),
      makeRankedEntry(1, 2_000),
      makeRankedEntry(2, 2_000),
      makeRankedEntry(3, 3_000),
      makeRankedEntry(4, 2_000),
      makeRankedEntry(5, 3_000),
      makeRankedEntry(6, 3_000),
      makeRankedEntry(7, 1_000),
      makeRankedEntry(8, 3_000),
      makeRankedEntry(9, 2_000),
    ];

    for (const limit of [1, 2, 3, 4, 5, 6, 10, 20, undefined]) {
      expect(selectTopRankedOmpSessionFiles(entries, limit)).toEqual(
        baselineSelectTopRankedOmpSessionFiles(entries, limit),
      );
    }
  });

  test("selectTopRankedOmpSessionFiles matches baseline with NaN dates in every position", () => {
    const datasets: RankedSessionFile[][] = [
      [
        makeRankedEntry(0, Number.NaN),
        makeRankedEntry(1, 1_000),
        makeRankedEntry(2, 3_000),
        makeRankedEntry(3, 2_000),
        makeRankedEntry(4, 4_000),
        makeRankedEntry(5, 5_000),
      ],
      [
        makeRankedEntry(0, 1_000),
        makeRankedEntry(1, Number.NaN),
        makeRankedEntry(2, 3_000),
        makeRankedEntry(3, 2_000),
        makeRankedEntry(4, 4_000),
        makeRankedEntry(5, 5_000),
      ],
      [
        makeRankedEntry(0, 1_000),
        makeRankedEntry(1, 3_000),
        makeRankedEntry(2, 2_000),
        makeRankedEntry(3, 4_000),
        makeRankedEntry(4, Number.NaN),
        makeRankedEntry(5, 5_000),
      ],
      [
        makeRankedEntry(0, Number.NaN),
        makeRankedEntry(1, Number.NaN),
        makeRankedEntry(2, Number.NaN),
      ],
    ];

    for (const entries of datasets) {
      for (const limit of [0, 1, 2, 3, 5, 10, undefined]) {
        expect(selectTopRankedOmpSessionFiles(entries, limit)).toEqual(
          baselineSelectTopRankedOmpSessionFiles(entries, limit),
        );
      }
    }
  });

  test("selectTopRankedOmpSessionFiles matches baseline on ascending, descending, and heavy-ties inputs", () => {
    const rand = createMulberry32(0x9e3779b9);
    const baseMs = 1_730_000_000_000;
    const ascending = Array.from({ length: 1_500 }, (_, i) =>
      makeRankedEntry(i, baseMs + i * 1_000),
    );
    const descending = Array.from({ length: 1_500 }, (_, i) =>
      makeRankedEntry(i, baseMs + (1_500 - i) * 1_000),
    );
    const heavyTies = Array.from({ length: 1_500 }, (_, i) =>
      makeRankedEntry(i, baseMs + Math.floor(rand() * 8) * 60_000),
    );

    for (const entries of [ascending, descending, heavyTies]) {
      for (const limit of [1, 20, 500, 1_500, undefined]) {
        expect(selectTopRankedOmpSessionFiles(entries, limit)).toEqual(
          baselineSelectTopRankedOmpSessionFiles(entries, limit),
        );
      }
    }
  });
});
