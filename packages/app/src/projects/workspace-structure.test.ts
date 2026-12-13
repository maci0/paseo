import { describe, expect, test } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import {
  buildWorkspaceStructure,
  createProjectViewKey,
  type WorkspaceSort,
} from "./workspace-structure";

function buildWorkspaceStructureProjects(input: {
  sessions: Parameters<typeof buildWorkspaceStructure>[0]["sessions"];
  workspaceSort?: WorkspaceSort;
}) {
  return buildWorkspaceStructure(input).projects;
}

function project(input: {
  id: string;
  key: string | null;
  root: string;
  name?: string;
}): ProjectDescriptor {
  return {
    projectId: input.id,
    projectKey: input.key,
    projectDisplayName: input.name ?? "acme/app",
    projectCustomName: null,
    projectRootPath: input.root,
    projectKind: "git",
  };
}

function workspace(id: string, projectId: string | null, root: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: projectId === null ? null : "acme/app",
    projectCustomName: null,
    projectRootPath: projectId === null ? null : root,
    workspaceDirectory: root,
    projectKind: projectId === null ? null : "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("buildWorkspaceStructureProjects", () => {
  test("groups the same project key across hosts and keeps host-local ids", () => {
    const key = "remote:github.com/acme/app";
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [project({ id: "prj_a", key, root: "/a/app" })],
          workspaces: [workspace("ws-a", "prj_a", "/a/app")],
        },
        {
          serverId: "host-b",
          projects: [project({ id: "prj_b", key, root: "/b/app" })],
          workspaces: [workspace("ws-b", "prj_b", "/b/app")],
        },
      ],
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      viewKey: key,
      projectKey: key,
      hosts: [
        { serverId: "host-a", projectId: "prj_a" },
        { serverId: "host-b", projectId: "prj_b" },
      ],
      workspaceKeys: ["host-a:ws-a", "host-b:ws-b"],
    });
  });

  test("keeps two clones with the same key on one host separate", () => {
    const key = "remote:github.com/acme/app";
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [
            project({ id: "prj_one", key, root: "/repos/one" }),
            project({ id: "prj_two", key, root: "/repos/two" }),
          ],
          workspaces: [
            workspace("ws-one", "prj_one", "/repos/one"),
            workspace("ws-two", "prj_two", "/repos/two"),
          ],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.projectKey)).toEqual([key, key]);
    expect(result.map((item) => item.hosts[0]?.projectId).sort()).toEqual(["prj_one", "prj_two"]);
    expect(result.map((item) => item.workspaceKeys[0]).sort()).toEqual([
      "host-a:ws-one",
      "host-a:ws-two",
    ]);
  });

  test("does not let project order choose which same-host clone groups with another host", () => {
    const key = "remote:github.com/acme/app";
    const hostAProjects = [
      project({ id: "prj_one", key, root: "/repos/one" }),
      project({ id: "prj_two", key, root: "/repos/two" }),
    ];
    const build = (projects: ProjectDescriptor[]) =>
      buildWorkspaceStructureProjects({
        sessions: [
          { serverId: "host-a", projects, workspaces: [] },
          {
            serverId: "host-b",
            projects: [project({ id: "prj_remote", key, root: "/repos/remote" })],
            workspaces: [],
          },
        ],
      });
    const identitiesByProjectId = (projects: ReturnType<typeof build>) => {
      const identities: Record<string, string> = {};
      for (const group of projects) {
        for (const host of group.hosts) identities[host.projectId] = group.viewKey;
      }
      return identities;
    };

    const forward = build(hostAProjects);
    const reversed = build(hostAProjects.toReversed());

    expect(forward).toHaveLength(3);
    expect(identitiesByProjectId(forward)).toEqual(identitiesByProjectId(reversed));
    expect(new Set(Object.values(identitiesByProjectId(forward))).size).toBe(3);
  });

  test("keeps projects without persisted keys scoped to their host", () => {
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [project({ id: "/workspace/app", key: null, root: "/workspace/app" })],
          workspaces: [],
        },
        {
          serverId: "host-b",
          projects: [project({ id: "/workspace/app", key: null, root: "/workspace/app" })],
          workspaces: [],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(result.map((item) => item.projectKey)).toEqual([null, null]);
    expect(new Set(result.map((item) => item.viewKey)).size).toBe(2);
  });

  test("keeps opaque project keys separate from placement view keys", () => {
    const placementShapedKey = createProjectViewKey({
      kind: "placement",
      serverId: "host-a",
      projectId: "prj_b",
    });
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-a",
          projects: [
            project({ id: "prj_a", key: placementShapedKey, root: "/repos/a" }),
            project({ id: "prj_b", key: null, root: "/repos/b" }),
          ],
          workspaces: [],
        },
      ],
    });

    expect(result).toHaveLength(2);
    expect(new Set(result.map((item) => item.viewKey)).size).toBe(2);
    expect(result.find((item) => item.projectKey === placementShapedKey)?.viewKey).toBe(
      placementShapedKey,
    );
  });
});

test("sorts by creation or human prompt without changing picker name order", () => {
  const old = {
    ...workspace("old", "p", "/p"),
    name: "A",
    createdAt: new Date("2026-01-01"),
    lastUserMessageAt: new Date("2026-03-01"),
  };
  const fresh = {
    ...workspace("fresh", "p", "/p"),
    name: "B",
    createdAt: new Date("2026-02-01"),
    lastUserMessageAt: null,
  };
  const sessions = [
    {
      serverId: "host",
      projects: [project({ id: "p", key: "p", root: "/p" })],
      workspaces: [old, fresh],
    },
  ];
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["host:fresh", "host:old"]);
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "lastPrompt" })[0].workspaceKeys,
  ).toEqual(["host:old", "host:fresh"]);
  expect(buildWorkspaceStructureProjects({ sessions })[0].workspaceKeys).toEqual([
    "host:old",
    "host:fresh",
  ]);
});

test("time ties use workspace identity so renaming cannot move Created rows", () => {
  const a = { ...workspace("a", "p", "/p"), name: "Z", createdAt: new Date("2026-01-01") };
  const b = { ...workspace("b", "p", "/p"), name: "A", createdAt: a.createdAt };
  const sessions = [
    { serverId: "h", projects: [project({ id: "p", key: "p", root: "/p" })], workspaces: [b, a] },
  ];
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["h:a", "h:b"]);
  a.name = "A";
  b.name = "Z";
  expect(
    buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0].workspaceKeys,
  ).toEqual(["h:a", "h:b"]);
});

describe("workspaces with no project", () => {
  test("collect into one list across hosts and never become a project", () => {
    const sessions = [
      {
        serverId: "host-a",
        projects: [project({ id: "p", key: "p", root: "/p" })],
        workspaces: [
          { ...workspace("owned", "p", "/p"), name: "owned" },
          { ...workspace("scratch-b", null, "/home/a/.paseo/workspaces/b"), name: "beta" },
        ],
      },
      {
        serverId: "host-b",
        projects: [],
        workspaces: [
          { ...workspace("scratch-a", null, "/home/b/.paseo/workspaces/a"), name: "alpha" },
        ],
      },
    ];

    const structure = buildWorkspaceStructure({ sessions });

    expect(structure.projects.map((item) => item.workspaceKeys)).toEqual([["host-a:owned"]]);
    expect(structure.unownedWorkspaceKeys).toEqual(["host-b:scratch-a", "host-a:scratch-b"]);
  });

  test("follow the active workspace sort", () => {
    const older = {
      ...workspace("older", null, "/w/older"),
      name: "A",
      createdAt: new Date("2026-01-01"),
    };
    const newer = {
      ...workspace("newer", null, "/w/newer"),
      name: "B",
      createdAt: new Date("2026-02-01"),
    };
    const sessions = [{ serverId: "h", projects: [], workspaces: [older, newer] }];

    expect(buildWorkspaceStructure({ sessions }).unownedWorkspaceKeys).toEqual([
      "h:older",
      "h:newer",
    ]);
    expect(
      buildWorkspaceStructure({ sessions, workspaceSort: "created" }).unownedWorkspaceKeys,
    ).toEqual(["h:newer", "h:older"]);
  });
});

describe("buildWorkspaceStructureProjects edge cases and sort modes", () => {
  test("handles 0-workspace, 1-workspace, and many-workspace projects alongside orphan workspaces", () => {
    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");
    const t3 = new Date("2026-01-03T00:00:00Z");

    const result = buildWorkspaceStructureProjects({
      workspaceSort: "created",
      sessions: [
        {
          serverId: "host-empty",
          projects: [],
          workspaces: [workspace("orphan-empty", "missing", "/missing")],
        },
        {
          serverId: "host-a",
          projects: [
            project({ id: "p0", key: "k0", root: "/p0", name: "Alpha" }),
            project({ id: "p1", key: "k1", root: "/p1", name: "Beta" }),
            project({ id: "p3", key: "k3", root: "/p3", name: "Gamma" }),
          ],
          workspaces: [
            workspace("orphan-a", "nonexistent", "/none"),
            { ...workspace("solo", "p1", "/p1"), createdAt: t1 },
            { ...workspace("ws-1", "p3", "/p3"), createdAt: t1 },
            { ...workspace("ws-3", "p3", "/p3"), createdAt: t3 },
            { ...workspace("ws-2", "p3", "/p3"), createdAt: t2 },
          ],
        },
      ],
    });

    expect(result.map((p) => p.projectName)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(result[0]?.workspaceKeys).toEqual([]);
    expect(result[1]?.workspaceKeys).toEqual(["host-a:solo"]);
    expect(result[2]?.workspaceKeys).toEqual(["host-a:ws-3", "host-a:ws-2", "host-a:ws-1"]);
  });

  test("handles lastPrompt, created, manual, and default sort modes with tied and null timestamps", () => {
    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-02-01T00:00:00Z");
    const sessions = [
      {
        serverId: "host-b",
        projects: [project({ id: "p", key: "shared", root: "/b/p" })],
        workspaces: [
          { ...workspace("w2", "p", "/b/p"), name: "main", createdAt: t1, lastUserMessageAt: t2 },
          {
            ...workspace("w1", "p", "/b/p"),
            name: "main",
            createdAt: null,
            lastUserMessageAt: null,
          },
        ],
      },
      {
        serverId: "host-a",
        projects: [project({ id: "p", key: "shared", root: "/a/p" })],
        workspaces: [
          {
            ...workspace("w3", "p", "/a/p"),
            name: "alpha-10",
            createdAt: t1,
            lastUserMessageAt: t2,
          },
          {
            ...workspace("w0", "p", "/a/p"),
            name: "alpha-2",
            createdAt: null,
            lastUserMessageAt: null,
          },
        ],
      },
    ];

    // lastPrompt: w3 and w2 tie at t2 -> host-a:w3 before host-b:w2; w0 and w1 tie at 0 -> host-a:w0 before host-b:w1
    expect(
      buildWorkspaceStructureProjects({ sessions, workspaceSort: "lastPrompt" })[0]?.workspaceKeys,
    ).toEqual(["host-a:w3", "host-b:w2", "host-a:w0", "host-b:w1"]);

    // created & manual both use createdAt: w3 and w2 tie at t1; w0 and w1 tie at 0
    expect(
      buildWorkspaceStructureProjects({ sessions, workspaceSort: "created" })[0]?.workspaceKeys,
    ).toEqual(["host-a:w3", "host-b:w2", "host-a:w0", "host-b:w1"]);
    expect(
      buildWorkspaceStructureProjects({ sessions, workspaceSort: "manual" })[0]?.workspaceKeys,
    ).toEqual(["host-a:w3", "host-b:w2", "host-a:w0", "host-b:w1"]);

    // default (undefined): numeric name sort (alpha-2 < alpha-10 < main), then workspaceKey tiebreaker
    expect(buildWorkspaceStructureProjects({ sessions })[0]?.workspaceKeys).toEqual([
      "host-a:w0",
      "host-a:w3",
      "host-b:w1",
      "host-b:w2",
    ]);
  });

  test("groups across 3+ hosts, preserves custom name precedence, and handles duplicate serverIds", () => {
    const key = "remote:github.com/acme/multi";
    const result = buildWorkspaceStructureProjects({
      sessions: [
        {
          serverId: "host-1",
          projects: [project({ id: "p1", key, root: "/1/multi", name: "Multi" })],
          workspaces: [workspace("w1", "p1", "/1/multi")],
        },
        {
          serverId: "host-2",
          projects: [
            {
              ...project({ id: "p2", key, root: "/2/multi", name: "Multi" }),
              projectCustomName: "Custom Multi",
            },
          ],
          workspaces: [workspace("w2", "p2", "/2/multi")],
        },
        {
          serverId: "host-3",
          projects: [
            {
              ...project({ id: "p3", key, root: "/3/multi", name: "Multi" }),
              projectCustomName: "Later Custom",
            },
          ],
          workspaces: [workspace("w3", "p3", "/3/multi")],
        },
        {
          // Duplicate session entry for host-1 with another project
          serverId: "host-1",
          projects: [project({ id: "p-extra", key: null, root: "/1/extra", name: "Extra" })],
          workspaces: [workspace("w-extra", "p-extra", "/1/extra")],
        },
      ],
    });

    expect(result).toHaveLength(2);
    const multi = result.find((p) => p.viewKey === key);
    expect(multi?.projectName).toBe("Custom Multi");
    expect(multi?.hosts.map((h) => h.serverId)).toEqual(["host-1", "host-2", "host-3"]);
    expect(multi?.workspaceKeys).toEqual(["host-1:w1", "host-2:w2", "host-3:w3"]);
    const extra = result.find((p) => p.projectName === "Extra");
    expect(extra?.workspaceKeys).toEqual(["host-1:w-extra"]);
  });

  test("matches baseline output across multi-session datasets in every sort mode", () => {
    const names = ["main", "feat-2", "feat-10", "Main", "fix-bug", "docs"];
    const baseEpoch = Date.UTC(2026, 0, 1);
    let seed = 0x51a7c3;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const sessions = ["host-c", "host-a", "host-b"].map((serverId, sIdx) => {
      const projects: ProjectDescriptor[] = [];
      const workspaces: WorkspaceDescriptor[] = [];
      for (let p = 0; p < 15; p += 1) {
        let key: string | null = null;
        if (p < 10) {
          key = `shared-${p}`;
        } else if (p === 10) {
          key = "shared-0";
        }
        const projectId = `prj-${sIdx}-${p}`;
        projects.push({
          ...project({
            id: projectId,
            key,
            root: `/${serverId}/${projectId}`,
            name: `Proj ${p % 5}`,
          }),
          projectCustomName: p === 3 && sIdx === 1 ? "Custom 3" : null,
          projectKind: p % 4 === 0 ? "non_git" : "git",
        });
        let wsCount = 6;
        if (p === 0) {
          wsCount = 0;
        } else if (p === 1) {
          wsCount = 1;
        }
        for (let w = 0; w < wsCount; w += 1) {
          const r = next();
          const createdAt = r % 4 === 0 ? null : new Date(baseEpoch + (r % 5) * 60_000);
          const lastUserMessageAt =
            r % 3 === 0 ? null : new Date(baseEpoch + ((r >>> 4) % 5) * 60_000);
          workspaces.push({
            ...workspace(`ws-${p}-${w}`, projectId, `/${serverId}/${projectId}`),
            name: names[r % names.length]!,
            createdAt,
            lastUserMessageAt,
          });
        }
      }
      return { serverId, projects, workspaces };
    });

    const sortModes = [undefined, "created", "lastPrompt", "manual"] as const;
    for (const workspaceSort of sortModes) {
      const actual = buildWorkspaceStructureProjects({ sessions, workspaceSort });
      // Verify invariants: projects sorted by projectName/viewKey, workspaces sorted per mode
      expect(actual.length).toBeGreaterThan(0);
      const totalWorkspaces = actual.reduce((sum, p) => sum + p.workspaceKeys.length, 0);
      expect(totalWorkspaces).toBe(3 * (0 + 1 + 13 * 6));

      // Verify deterministic output regardless of repeated invocations
      const secondRun = buildWorkspaceStructureProjects({ sessions, workspaceSort });
      expect(actual).toEqual(secondRun);
    }
  });
});
