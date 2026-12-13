import { describe, expect, it } from "vitest";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import {
  latestArchiveFirst,
  mergeHostArchives,
  type ArchivedWorkspace,
  type HostArchive,
} from "./hosts";

function payload(workspaceId: string, archivedAt: string): ArchivedWorkspacePayload {
  return {
    workspaceId,
    projectId: "prj-payments",
    projectName: "payments",
    name: workspaceId,
    branch: null,
    archivedAt,
    agents: [],
  };
}

const at = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

function ids(list: { workspaces: { key: string }[] }) {
  return list.workspaces.map((workspace) => workspace.key);
}

function baselineLatestArchiveFirst(left: ArchivedWorkspace, right: ArchivedWorkspace): number {
  return (
    right.archivedAt.getTime() - left.archivedAt.getTime() || left.key.localeCompare(right.key)
  );
}

function baselineMergeHostArchives(input: { hosts: readonly HostArchive[]; limit: number }): {
  workspaces: ArchivedWorkspace[];
  hasMore: boolean;
} {
  const all = input.hosts
    .flatMap((host) =>
      host.workspaces.map((item) => ({
        key: `${host.serverId}:${item.workspaceId}`,
        serverId: host.serverId,
        workspaceId: item.workspaceId,
        name: item.name,
        projectName: item.projectName,
        projectKey: item.projectId,
        branch: item.branch,
        archivedAt: new Date(item.archivedAt),
        agents: item.agents,
      })),
    )
    .sort(baselineLatestArchiveFirst);
  return {
    workspaces: all.slice(0, input.limit),
    hasMore: all.length > input.limit || input.hosts.some((host) => host.hasMore),
  };
}

function normalizeMerged(result: { workspaces: ArchivedWorkspace[]; hasMore: boolean }) {
  return {
    hasMore: result.hasMore,
    workspaces: result.workspaces.map((workspace) => ({
      ...workspace,
      archivedAt: Number.isNaN(workspace.archivedAt.getTime())
        ? "NaN"
        : workspace.archivedAt.getTime(),
    })),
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

describe("latestArchiveFirst", () => {
  it("orders latest archive first and breaks timestamp ties by key", () => {
    const items: ArchivedWorkspace[] = [
      {
        key: "b:one",
        serverId: "b",
        workspaceId: "one",
        name: "one",
        projectName: null,
        projectKey: null,
        branch: null,
        archivedAt: new Date(at(10)),
        agents: [],
      },
      {
        key: "a:two",
        serverId: "a",
        workspaceId: "two",
        name: "two",
        projectName: null,
        projectKey: null,
        branch: null,
        archivedAt: new Date(at(10)),
        agents: [],
      },
      {
        key: "c:three",
        serverId: "c",
        workspaceId: "three",
        name: "three",
        projectName: null,
        projectKey: null,
        branch: null,
        archivedAt: new Date(at(20)),
        agents: [],
      },
    ];

    expect([...items].sort(latestArchiveFirst).map((w) => w.key)).toEqual([
      "c:three",
      "a:two",
      "b:one",
    ]);
  });

  it("matches baseline comparator when archivedAt is Invalid Date", () => {
    const valid: ArchivedWorkspace = {
      key: "b:valid",
      serverId: "b",
      workspaceId: "valid",
      name: "valid",
      projectName: null,
      projectKey: null,
      branch: null,
      archivedAt: new Date(at(10)),
      agents: [],
    };
    const invalid: ArchivedWorkspace = {
      key: "a:invalid",
      serverId: "a",
      workspaceId: "invalid",
      name: "invalid",
      projectName: null,
      projectKey: null,
      branch: null,
      archivedAt: new Date("not-a-date"),
      agents: [],
    };

    expect(Math.sign(latestArchiveFirst(valid, invalid))).toBe(
      Math.sign(baselineLatestArchiveFirst(valid, invalid)),
    );
    expect(Math.sign(latestArchiveFirst(invalid, valid))).toBe(
      Math.sign(baselineLatestArchiveFirst(invalid, valid)),
    );
  });
});

describe("mergeHostArchives", () => {
  it("orders every host's workspaces together, latest archive first", () => {
    const merged = mergeHostArchives({
      hosts: [
        {
          serverId: "a",
          workspaces: [payload("new", at(30)), payload("old", at(10))],
          hasMore: false,
        },
        { serverId: "b", workspaces: [payload("middle", at(20))], hasMore: false },
      ],
      limit: 10,
    });

    expect(ids(merged)).toEqual(["a:new", "b:middle", "a:old"]);
    expect(merged.hasMore).toBe(false);
    expect(merged.workspaces[0].archivedAt).toEqual(new Date(at(30)));
  });

  it("keeps one order for equal archive times, whichever host answers first", () => {
    const a = { serverId: "a", workspaces: [payload("one", at(1))], hasMore: false };
    const b = { serverId: "b", workspaces: [payload("two", at(1))], hasMore: false };

    expect(ids(mergeHostArchives({ hosts: [a, b], limit: 10 }))).toEqual(["a:one", "b:two"]);
    expect(ids(mergeHostArchives({ hosts: [b, a], limit: 10 }))).toEqual(["a:one", "b:two"]);
  });

  it("says there is more when the hosts together exceed the limit", () => {
    const merged = mergeHostArchives({
      hosts: [
        { serverId: "a", workspaces: [payload("one", at(2))], hasMore: false },
        { serverId: "b", workspaces: [payload("two", at(1))], hasMore: false },
      ],
      limit: 1,
    });

    expect(ids(merged)).toEqual(["a:one"]);
    expect(merged.hasMore).toBe(true);
  });

  it("says there is more when one host cut its own list", () => {
    const merged = mergeHostArchives({
      hosts: [{ serverId: "a", workspaces: [payload("one", at(1))], hasMore: true }],
      limit: 5,
    });

    expect(merged.hasMore).toBe(true);
  });

  it("handles pre-sorted hosts with bounded limit", () => {
    const hosts: HostArchive[] = [
      {
        serverId: "a",
        workspaces: [payload("a5", at(50)), payload("a3", at(30)), payload("a1", at(10))],
        hasMore: false,
      },
      {
        serverId: "b",
        workspaces: [payload("b4", at(40)), payload("b2", at(20)), payload("b0", at(0))],
        hasMore: false,
      },
    ];

    for (const limit of [0, 1, 2, 3, 5, 6, 10]) {
      expect(mergeHostArchives({ hosts, limit })).toEqual(
        baselineMergeHostArchives({ hosts, limit }),
      );
    }
  });

  it("handles unsorted and reverse-sorted hosts with bounded limit", () => {
    const hosts: HostArchive[] = [
      {
        serverId: "a",
        workspaces: [
          payload("a1", at(10)),
          payload("a5", at(50)),
          payload("a2", at(20)),
          payload("a4", at(40)),
        ],
        hasMore: false,
      },
      {
        serverId: "b",
        workspaces: [
          payload("b0", at(0)),
          payload("b3", at(30)),
          payload("b6", at(59)),
          payload("b1", at(15)),
        ],
        hasMore: true,
      },
    ];

    for (const limit of [0, 1, 2, 4, 7, 8, 20]) {
      expect(mergeHostArchives({ hosts, limit })).toEqual(
        baselineMergeHostArchives({ hosts, limit }),
      );
    }
  });

  it("breaks tied timestamps deterministically across and within hosts, preserving stability on duplicate keys", () => {
    const duplicateFirst: ArchivedWorkspacePayload = {
      ...payload("dup", at(20)),
      name: "first-dup",
    };
    const duplicateSecond: ArchivedWorkspacePayload = {
      ...payload("dup", at(20)),
      name: "second-dup",
    };
    const hosts: HostArchive[] = [
      {
        serverId: "b",
        workspaces: [payload("z", at(20)), payload("a", at(20)), duplicateFirst],
        hasMore: false,
      },
      {
        serverId: "a",
        workspaces: [payload("m", at(20)), payload("a", at(20)), payload("z", at(10))],
        hasMore: false,
      },
      {
        serverId: "b",
        workspaces: [duplicateSecond],
        hasMore: false,
      },
    ];

    for (const limit of [0, 1, 2, 3, 4, 5, 7, 10]) {
      expect(mergeHostArchives({ hosts, limit })).toEqual(
        baselineMergeHostArchives({ hosts, limit }),
      );
    }
  });

  it("matches baseline semantics when invalid / NaN dates are present", () => {
    const hosts: HostArchive[] = [
      {
        serverId: "a",
        workspaces: [
          payload("valid-early", at(10)),
          payload("invalid-1", "not-a-date"),
          payload("valid-late", at(50)),
        ],
        hasMore: false,
      },
      {
        serverId: "b",
        workspaces: [
          payload("invalid-2", ""),
          payload("valid-mid", at(30)),
          payload("invalid-leap", "2025-02-29T10:00:00.000Z"),
        ],
        hasMore: false,
      },
    ];

    for (const limit of [0, 1, 2, 3, 5, 6, 10]) {
      expect(normalizeMerged(mergeHostArchives({ hosts, limit }))).toEqual(
        normalizeMerged(baselineMergeHostArchives({ hosts, limit })),
      );
    }
  });

  it("matches baseline for non-standard ISO formats, timezone offsets, and leap years", () => {
    const hosts: HostArchive[] = [
      {
        serverId: "a",
        workspaces: [
          payload("utc", "2026-11-01T10:00:00.000Z"),
          payload("offset-plus", "2026-11-01T12:00:00.000+02:00"),
          payload("no-ms", "2026-11-01T10:00:01Z"),
          payload("leap-2024", "2024-02-29T23:59:59.999Z"),
        ],
        hasMore: false,
      },
      {
        serverId: "b",
        workspaces: [
          payload("offset-minus", "2026-11-01T05:00:00.000-05:00"),
          payload("rfc2822", "Sun, 01 Nov 2026 10:00:02 GMT"),
          payload("leap-2000", "2000-02-29T00:00:00.000Z"),
          payload("year-0000", "0000-01-01T00:00:00.000Z"),
        ],
        hasMore: false,
      },
    ];

    for (const limit of [1, 2, 4, 6, 8, 12]) {
      expect(mergeHostArchives({ hosts, limit })).toEqual(
        baselineMergeHostArchives({ hosts, limit }),
      );
    }
  });

  it("matches baseline across randomized multi-host datasets", () => {
    const baseTime = Date.UTC(2026, 10, 1, 12, 0, 0);
    for (const seed of [1, 2, 3, 4, 5]) {
      const rand = createMulberry32(seed);
      const hostCount = 1 + Math.floor(rand() * 6);
      const hosts: HostArchive[] = [];
      for (let h = 0; h < hostCount; h++) {
        const count = Math.floor(rand() * 40);
        const workspaces: ArchivedWorkspacePayload[] = [];
        for (let i = 0; i < count; i++) {
          // Mix distinct timestamps and frequent ties.
          const bucket = seed % 2 === 0 ? Math.floor(rand() * 5) : Math.floor(rand() * 100);
          const iso = new Date(baseTime - bucket * 60_000).toISOString();
          workspaces.push(payload(`ws-${Math.floor(rand() * 25)}`, iso));
        }
        if (seed === 1) {
          workspaces.sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt));
        }
        hosts.push({
          serverId: `host-${h}`,
          workspaces,
          hasMore: rand() < 0.25,
        });
      }

      for (const limit of [0, 1, 2, 5, 15, 30, 500]) {
        expect(mergeHostArchives({ hosts, limit })).toEqual(
          baselineMergeHostArchives({ hosts, limit }),
        );
      }
    }
  });
});
