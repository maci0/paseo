import { expect, test } from "vitest";
import { DiffStream } from "./stream.js";
import {
  decodeDiffFrame,
  DiffOpcode,
  encodeDiffFrameChunks,
  type DiffBegin,
} from "@getpaseo/protocol/binary-frames/index";
import type { DiffState } from "./index.js";
const entry = {
  path: "a.ts",
  oldPath: null,
  change: "modified" as const,
  content: "text" as const,
  additions: 1,
  deletions: 0,
  body: true,
};
const begin = (revision: number, baseRevision = 0): DiffBegin => ({
  opcode: DiffOpcode.Begin,
  slot: 0,
  revision,
  baseRevision,
  baseSha: "a",
  headSha: "b",
  mergeBaseSha: "",
  entries: [entry],
});
const end = (revision: number) =>
  ({
    opcode: DiffOpcode.End,
    slot: 0,
    revision,
    diffTooLarge: false,
    omitted: [],
    error: null,
  }) as const;

test("commits large manifests after the last omission chunk", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const entries = Array.from({ length: 9_000 }, (_, index) => ({
    ...entry,
    path: `file-${index}`,
  }));
  const frames = [
    ...encodeDiffFrameChunks({ ...begin(1), entries }),
    ...encodeDiffFrameChunks({
      ...end(1),
      diffTooLarge: true,
      omitted: entries.map((file) => file.path),
    }),
  ];
  expect(frames.length).toBeGreaterThan(2);
  for (const bytes of frames.slice(0, -1)) stream.receive(decodeDiffFrame(bytes));
  expect(states.map((state) => state.phase)).toEqual(["loading"]);
  stream.receive(decodeDiffFrame(frames.at(-1)!));
  const ready = states.at(-1);
  expect(ready?.phase).toBe("ready");
  if (ready?.phase !== "ready") throw new Error("Expected a committed diff");
  expect(ready.files).toHaveLength(entries.length);
  expect(ready.files.at(-1)).toMatchObject({ path: entries.at(-1)?.path, status: "too_large" });
});
test("publishes the initial tree, commits on End and buffers refreshes with stable equal files", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  stream.receive(begin(1));
  expect(states[0]).toMatchObject({ phase: "loading", entries: [{ path: "a.ts" }] });
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [{ path: "a.ts", hunks: [] }],
  });
  expect(states).toHaveLength(1);
  stream.receive(end(1));
  const ready = states[1];
  if (ready.phase !== "ready") throw new Error("Expected ready");
  stream.receive(begin(2, 1));
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 2,
    files: [{ path: "a.ts", hunks: [] }],
  });
  expect(states).toHaveLength(2);
  stream.receive(end(2));
  const refreshed = states[2];
  if (refreshed.phase !== "ready") throw new Error("Expected ready");
  expect(refreshed.files).toBe(ready.files);
});
test("superseded and stale frames cannot leave the client loading; End is authoritative", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((s) => states.push(s));
  stream.receive(begin(1));
  stream.receive(begin(2));
  stream.receive(end(1));
  expect(() => stream.receive(end(2))).toThrow(/Missing/);
  stream.receive(begin(3));
  stream.receive({ ...end(3), error: { code: "REF_NOT_FOUND", message: "gone" } });
  expect(states.at(-1)).toMatchObject({ phase: "error", error: { code: "REF_NOT_FOUND" } });
  stream.receive({ ...begin(4), entries: [] });
  stream.receive(end(4));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [] });
});
test("unchanged entries retain hunks, omissions override cache, removed paths disappear", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((s) => states.push(s));
  stream.receive(begin(1));
  stream.receive({ ...end(1), omitted: ["a.ts"], diffTooLarge: true });
  stream.receive({ ...begin(2, 1), entries: [{ ...entry, body: false }] });
  stream.receive(end(2));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [{ status: "too_large" }] });
  stream.receive({ ...begin(3, 2), entries: [] });
  stream.receive(end(3));
  expect(states.at(-1)).toMatchObject({ phase: "ready", files: [] });
});

test("inherited bodies survive reorder and metadata-only changes", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const other = { ...entry, path: "b.ts" };
  stream.receive({ ...begin(1), entries: [entry, other] });
  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [
      { path: entry.path, hunks: [] },
      { path: other.path, hunks: [] },
    ],
  });
  stream.receive(end(1));
  const ready = states.at(-1);
  if (ready?.phase !== "ready") throw new Error("Expected ready");

  stream.receive({
    ...begin(2, 1),
    entries: [
      { ...other, body: false, additions: 9 },
      { ...entry, body: false },
    ],
  });
  stream.receive(end(2));
  const refreshed = states.at(-1);
  if (refreshed?.phase !== "ready") throw new Error("Expected ready");
  expect(refreshed.files[0]).toMatchObject({ path: "b.ts", additions: 9 });
  expect(refreshed.files[0]!.hunks).toBe(ready.files[1]!.hunks);
  expect(refreshed.files[1]).toBe(ready.files[0]);
});

test("manifest chunks extend the body index and reject duplicate paths across chunks", () => {
  const states: DiffState[] = [];
  const stream = new DiffStream((state) => states.push(state));
  const second = { ...entry, path: "b.ts" };
  const initial = begin(1);
  stream.receive(initial);
  stream.receive({
    opcode: DiffOpcode.Manifest,
    slot: 0,
    revision: 1,
    entries: [second],
    omitted: [],
  });
  expect(initial.entries).toEqual([entry]);
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Manifest,
      slot: 0,
      revision: 1,
      entries: [entry],
      omitted: [],
    }),
  ).toThrow("Duplicate diff entry");

  stream.receive({
    opcode: DiffOpcode.Bodies,
    slot: 0,
    revision: 1,
    files: [
      { path: entry.path, hunks: [] },
      { path: second.path, hunks: [] },
    ],
  });
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Bodies,
      slot: 0,
      revision: 1,
      files: [{ path: second.path, hunks: [] }],
    }),
  ).toThrow("Duplicate diff body");
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Manifest,
      slot: 0,
      revision: 1,
      entries: [{ ...entry, path: "c.ts" }],
      omitted: [],
    }),
  ).toThrow("Unexpected diff entry chunk");
  stream.receive(end(1));
  expect(states.at(-1)).toMatchObject({
    phase: "ready",
    files: [{ path: "a.ts" }, { path: "b.ts" }],
  });
});

test("body frames still reject files whose manifest entry has no body", () => {
  const stream = new DiffStream(() => {});
  stream.receive({ ...begin(1), entries: [{ ...entry, content: "binary", body: false }] });
  expect(() =>
    stream.receive({
      opcode: DiffOpcode.Bodies,
      slot: 0,
      revision: 1,
      files: [{ path: entry.path, hunks: [] }],
    }),
  ).toThrow("Unexpected diff body");
});
