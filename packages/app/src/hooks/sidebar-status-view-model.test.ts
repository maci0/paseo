import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";
import {
  buildStatusGroups,
  buildStatusShortcutIndex,
  compareWorkspacesByStatus,
  getStatusBucketLabel,
  STATUS_BUCKET_ORDER,
  type StatusGroup,
} from "./sidebar-status-view-model";

function ws(
  input: Partial<SidebarWorkspaceEntry> & { workspaceKey: string },
): SidebarWorkspaceEntry {
  return {
    serverId: input.serverId ?? "srv",
    workspaceId: input.workspaceId ?? input.workspaceKey.split(":")[1] ?? "ws",
    projectViewKey: input.projectViewKey ?? "proj",
    projectName: input.projectName ?? "Project",
    projectRootPath: input.projectRootPath,
    workspaceDirectory: input.workspaceDirectory ?? "",
    workspaceDirectoryLabel: input.workspaceDirectoryLabel ?? "",
    projectKind: input.projectKind ?? "git",
    workspaceKind: input.workspaceKind ?? "worktree",
    name: input.name ?? "main",
    title: input.title ?? null,
    currentBranch: input.currentBranch ?? null,
    statusBucket: input.statusBucket ?? "done",
    statusEnteredAt: input.statusEnteredAt ?? null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    workspaceKey: input.workspaceKey,
  };
}

function d(iso: string): Date {
  return new Date(iso);
}

const emptyProjectNames = new Map<string, string>();

describe("buildStatusGroups", () => {
  it("groups workspaces by status bucket in fixed order", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:done-ws", statusBucket: "done", name: "done-ws" }),
      ws({
        workspaceKey: "srv:needs-input-ws",
        statusBucket: "needs_input",
        name: "needs-input-ws",
      }),
      ws({ workspaceKey: "srv:running-ws", statusBucket: "running", name: "running-ws" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(["needs_input", "running", "done"]);
    expect(groups[0]?.label).toBe("Needs input");
    expect(groups[1]?.label).toBe("Working");
    expect(groups[2]?.label).toBe("Done");
  });

  it("gives waiting workspaces their own Waiting group between Working and Done", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:done-ws", statusBucket: "done", name: "done-ws" }),
      ws({ workspaceKey: "srv:waiting-ws", statusBucket: "waiting", name: "waiting-ws" }),
      ws({ workspaceKey: "srv:running-ws", statusBucket: "running", name: "running-ws" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(["running", "waiting", "done"]);
    expect(groups.map((g) => g.label)).toEqual(["Working", "Waiting", "Done"]);
    expect(groups[0]?.rows.map((w) => w.name)).toEqual(["running-ws"]);
    expect(groups[1]?.rows.map((w) => w.name)).toEqual(["waiting-ws"]);
  });

  it("orders waiting rows like every other group, newest entry first", () => {
    const workspaces = [
      ws({
        workspaceKey: "srv:older",
        statusBucket: "waiting",
        name: "older",
        statusEnteredAt: d("2026-01-01T10:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:newer",
        statusBucket: "waiting",
        name: "newer",
        statusEnteredAt: d("2026-01-01T11:00:00Z"),
      }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups[0]?.rows.map((w) => w.name)).toEqual(["newer", "older"]);
  });

  it("omits empty buckets", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:a", statusBucket: "done" }),
      ws({ workspaceKey: "srv:b", statusBucket: "running" }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(["running", "done"]);
  });

  it("sorts by statusEnteredAt desc within a bucket", () => {
    const workspaces = [
      ws({
        workspaceKey: "srv:old",
        statusBucket: "done",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:new",
        statusBucket: "done",
        statusEnteredAt: d("2026-06-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:mid",
        statusBucket: "done",
        statusEnteredAt: d("2026-03-01T00:00:00Z"),
      }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual(["srv:new", "srv:mid", "srv:old"]);
  });

  it("sorts null timestamps last within a bucket", () => {
    const workspaces = [
      ws({ workspaceKey: "srv:null-a", statusBucket: "done", statusEnteredAt: null }),
      ws({
        workspaceKey: "srv:ts",
        statusBucket: "done",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:null-b", statusBucket: "done", statusEnteredAt: null }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual([
      "srv:ts",
      "srv:null-a",
      "srv:null-b",
    ]);
  });

  it("tie-breaks by project name, then workspace name, then workspaceKey", () => {
    const projectNames = new Map<string, string>([
      ["proj-b", "Beta"],
      ["proj-a", "Alpha"],
    ]);

    const workspaces = [
      ws({
        workspaceKey: "srv:1",
        statusBucket: "done",
        projectViewKey: "proj-b",
        name: "zebra",
      }),
      ws({
        workspaceKey: "srv:2",
        statusBucket: "done",
        projectViewKey: "proj-a",
        name: "alpha",
      }),
      ws({
        workspaceKey: "srv:3",
        statusBucket: "done",
        projectViewKey: "proj-a",
        name: "alpha",
      }),
    ];

    const groups = buildStatusGroups(workspaces, projectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual(["srv:2", "srv:3", "srv:1"]);
  });

  it("returns empty array for no workspaces", () => {
    const groups = buildStatusGroups([], emptyProjectNames, i18n.t);
    expect(groups).toEqual([]);
  });

  it("uses hydrated workspace entries with real status, not structural placeholders", () => {
    const workspaces = [
      ws({
        workspaceKey: "srv:ni",
        statusBucket: "needs_input",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:fail",
        statusBucket: "failed",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:att",
        statusBucket: "attention",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:run",
        statusBucket: "running",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:wait",
        statusBucket: "waiting",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({ workspaceKey: "srv:dn", statusBucket: "done", statusEnteredAt: null }),
    ];

    const groups = buildStatusGroups(workspaces, emptyProjectNames, i18n.t);

    expect(groups.map((g) => g.bucket)).toEqual(STATUS_BUCKET_ORDER);
    expect(groups.map((g) => g.label)).toEqual(
      STATUS_BUCKET_ORDER.map((b) => getStatusBucketLabel(b, i18n.t)),
    );
    // Each group has exactly one row with the matching bucket
    for (const group of groups) {
      expect(group.rows).toHaveLength(1);
      expect(group.rows[0]?.statusBucket).toBe(group.bucket);
    }
  });

  it("tie-breaks equal non-null timestamps by projectName, then name, then workspaceKey", () => {
    const sameTime = d("2026-04-01T12:00:00Z");
    const projectNames = new Map<string, string>([
      ["proj-b", "Beta"],
      ["proj-a", "Alpha"],
      ["proj-a2", "Alpha"],
    ]);

    const workspaces = [
      ws({
        workspaceKey: "srv:b-1",
        statusBucket: "running",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-b",
        name: "aaa",
      }),
      ws({
        workspaceKey: "srv:a-2",
        statusBucket: "running",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-a",
        name: "beta",
      }),
      ws({
        workspaceKey: "srv:a-1-z",
        statusBucket: "running",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-a2",
        name: "alpha",
      }),
      ws({
        workspaceKey: "srv:a-1-a",
        statusBucket: "running",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-a",
        name: "alpha",
      }),
    ];

    const groups = buildStatusGroups(workspaces, projectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual([
      "srv:a-1-a",
      "srv:a-1-z",
      "srv:a-2",
      "srv:b-1",
    ]);
  });

  it("treats missing projectNamesByViewKey entries as empty string and handles oversized project maps", () => {
    const sameTime = d("2026-05-01T00:00:00Z");
    const projectNames = new Map<string, string>([
      ["proj-a", "Alpha"],
      ["proj-empty", ""],
      ["proj-unused-1", "Gamma"],
      ["proj-unused-2", "Delta"],
      ["proj-unused-3", "Epsilon"],
      ["proj-unused-4", "Zeta"],
    ]);

    const workspaces = [
      ws({
        workspaceKey: "srv:alpha",
        statusBucket: "attention",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-a",
        name: "a",
      }),
      ws({
        workspaceKey: "srv:missing-b",
        statusBucket: "attention",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-missing",
        name: "b",
      }),
      ws({
        workspaceKey: "srv:explicit-empty-a",
        statusBucket: "attention",
        statusEnteredAt: sameTime,
        projectViewKey: "proj-empty",
        name: "a",
      }),
    ];

    const groups = buildStatusGroups(workspaces, projectNames, i18n.t);

    expect(groups[0]?.rows.map((r) => r.workspaceKey)).toEqual([
      "srv:explicit-empty-a",
      "srv:missing-b",
      "srv:alpha",
    ]);
  });

  it("matches baseline localeCompare ordering across all buckets, ties, nulls, and Unicode strings", () => {
    const projectNames = new Map<string, string>([
      ["p0", "alpha"],
      ["p1", "Alpha"],
      ["p2", "Beta"],
      ["p3", "café"],
      ["p4", "cafe\u0301"],
      ["p5", "zebra"],
      // p6 intentionally omitted
    ]);
    const names = ["main", "Main", "feat-1", "feat-2", "café", "cafe\u0301", "Éclair", "alpha"];
    const baseEpoch = Date.UTC(2026, 0, 1);

    let seed = 0x51a7f00d;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const workspaces: SidebarWorkspaceEntry[] = [];
    for (let i = 0; i < 400; i += 1) {
      const r = nextRand();
      const bucket = STATUS_BUCKET_ORDER[r % STATUS_BUCKET_ORDER.length]!;
      const projIdx = (r >>> 4) % 7;
      const name = names[(r >>> 9) % names.length]!;
      const timeKind = i % 4;
      let statusEnteredAt: Date | null;
      if (timeKind === 0) {
        statusEnteredAt = null;
      } else if (timeKind === 1) {
        statusEnteredAt = new Date(baseEpoch + (r % 5) * 60_000);
      } else {
        statusEnteredAt = new Date(baseEpoch + (r % 1000) * 1000);
      }

      workspaces.push(
        ws({
          workspaceKey: `srv-${r % 3}:ws-${i}`,
          statusBucket: bucket,
          statusEnteredAt,
          projectViewKey: `p${projIdx}`,
          name,
        }),
      );
    }

    // Verbatim pre-optimization baseline
    const baselineGroups: StatusGroup[] = [];
    const baselineBuckets = new Map<string, SidebarWorkspaceEntry[]>();
    for (const entry of workspaces) {
      let list = baselineBuckets.get(entry.statusBucket);
      if (!list) {
        list = [];
        baselineBuckets.set(entry.statusBucket, list);
      }
      list.push(entry);
    }
    for (const bucket of STATUS_BUCKET_ORDER) {
      const rows = baselineBuckets.get(bucket);
      if (!rows || rows.length === 0) continue;
      rows.sort((a, b) => {
        const aTime = a.statusEnteredAt?.getTime() ?? null;
        const bTime = b.statusEnteredAt?.getTime() ?? null;
        if (aTime !== null && bTime !== null) {
          if (aTime !== bTime) return bTime - aTime;
        } else if (aTime !== null) {
          return -1;
        } else if (bTime !== null) {
          return 1;
        }
        const aProject = projectNames.get(a.projectViewKey ?? "") ?? "";
        const bProject = projectNames.get(b.projectViewKey ?? "") ?? "";
        const projectCmp = aProject.localeCompare(bProject);
        if (projectCmp !== 0) return projectCmp;
        const nameCmp = a.name.localeCompare(b.name);
        if (nameCmp !== 0) return nameCmp;
        return a.workspaceKey.localeCompare(b.workspaceKey);
      });
      baselineGroups.push({ bucket, label: getStatusBucketLabel(bucket, i18n.t), rows });
    }

    const actualGroups = buildStatusGroups(workspaces, projectNames, i18n.t);

    expect(actualGroups).toEqual(baselineGroups);
  });

  it("matches compareWorkspacesByStatus order when flattened", () => {
    const projectNames = new Map<string, string>([
      ["proj-a", "Alpha"],
      ["proj-b", "Beta"],
    ]);
    const workspaces = [
      ws({
        workspaceKey: "srv:done-old",
        statusBucket: "done",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-old",
        statusBucket: "running",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:running-new",
        statusBucket: "running",
        statusEnteredAt: d("2026-02-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:attention",
        statusBucket: "attention",
        statusEnteredAt: d("2026-01-05T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:waiting",
        statusBucket: "waiting",
        statusEnteredAt: d("2026-01-10T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:failed",
        statusBucket: "failed",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:needs-input",
        statusBucket: "needs_input",
        statusEnteredAt: d("2026-01-01T00:00:00Z"),
      }),
      ws({
        workspaceKey: "srv:done-tie-b",
        statusBucket: "done",
        projectViewKey: "proj-b",
        name: "beta",
      }),
      ws({
        workspaceKey: "srv:done-tie-a",
        statusBucket: "done",
        projectViewKey: "proj-a",
        name: "alpha",
      }),
    ];

    const flattenedGroups = buildStatusGroups(workspaces, projectNames, i18n.t)
      .flatMap((group) => group.rows)
      .map((row) => row.workspaceKey);
    const sorted = [...workspaces]
      .sort((a, b) => compareWorkspacesByStatus(a, b, projectNames))
      .map((row) => row.workspaceKey);

    expect(sorted).toEqual(flattenedGroups);
  });
});

describe("buildStatusShortcutIndex", () => {
  it("assigns sequential numbers in status visual order", () => {
    const groups: StatusGroup[] = [
      { bucket: "needs_input", label: "Needs input", rows: [ws({ workspaceKey: "srv:ni" })] },
      {
        bucket: "running",
        label: "Working",
        rows: [ws({ workspaceKey: "srv:run" }), ws({ workspaceKey: "srv:run2" })],
      },
      { bucket: "done", label: "Done", rows: [ws({ workspaceKey: "srv:dn" })] },
    ];

    const index = buildStatusShortcutIndex(groups);

    expect(index.get("srv:ni")).toBe(1);
    expect(index.get("srv:run")).toBe(2);
    expect(index.get("srv:run2")).toBe(3);
    expect(index.get("srv:dn")).toBe(4);
  });

  it("stops at 9 shortcuts", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ws({ workspaceKey: `srv:ws${i}` }));
    const groups: StatusGroup[] = [{ bucket: "done", label: "Done", rows }];

    const index = buildStatusShortcutIndex(groups);

    expect(index.size).toBe(9);
    expect(index.has("srv:ws8")).toBe(true);
    expect(index.has("srv:ws9")).toBe(false);
  });

  it("returns empty map for empty groups", () => {
    const index = buildStatusShortcutIndex([]);
    expect(index.size).toBe(0);
  });
});

describe("getStatusBucketLabel", () => {
  it("reads in the active app language", async () => {
    await i18n.changeLanguage("fr");
    try {
      expect(STATUS_BUCKET_ORDER.map((bucket) => getStatusBucketLabel(bucket, i18n.t))).toEqual([
        "Attend une réponse",
        "Échec",
        "À relire",
        "En cours",
        "En attente",
        "Terminé",
      ]);
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
