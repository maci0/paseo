import { describe, expect, test } from "vitest";
import { buildWorkspaceStructure, createProjectViewKey } from "@/projects/workspace-structure";
import {
  resolveWorkspaceBranch,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import {
  buildProjects,
  compareHosts,
  compareProjects,
  getProjectSummaryForHostProject,
  type BuildProjectsInput,
  type ProjectHostEntry,
  type ProjectSummary,
} from "./projects";

function descriptor(
  id: string,
  key: string,
  root: string,
  iconRevision?: string,
): ProjectDescriptor {
  return {
    projectId: id,
    projectKey: key,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectIconRevision: iconRevision,
    projectRootPath: root,
    projectKind: "git",
  };
}

function workspace(id: string, projectId: string, root: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectRootPath: root,
    workspaceDirectory: root,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("buildProjects", () => {
  test("uses the grouped project list while retaining each host project id", () => {
    const key = "remote:github.com/acme/app";
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", key, "/a/app", "revision-a")],
          workspaces: [workspace("ws-a", "prj_a", "/a/app")],
        },
        {
          serverId: "host-b",
          serverName: "Host B",
          isOnline: false,
          projects: [descriptor("prj_b", key, "/b/app", "revision-b")],
          workspaces: [workspace("ws-b", "prj_b", "/b/app")],
        },
      ],
    });

    expect(result.projects).toEqual([
      expect.objectContaining({
        viewKey: createProjectViewKey({ kind: "equivalence", projectKey: key }),
        hostCount: 2,
        onlineHostCount: 1,
        totalWorkspaceCount: 2,
        hosts: [
          expect.objectContaining({
            serverId: "host-a",
            projectId: "prj_a",
            iconRevision: "revision-a",
          }),
          expect.objectContaining({
            serverId: "host-b",
            projectId: "prj_b",
            iconRevision: "revision-b",
          }),
        ],
      }),
    ]);
  });

  test("includes a project with no workspaces", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/app")],
          workspaces: [],
        },
      ],
    });

    expect(result.projects[0]).toMatchObject({
      totalWorkspaceCount: 0,
      hosts: [{ projectId: "prj_a", repoRoot: "/a/app" }],
    });
  });

  test("keeps a new project's own root when it has not created a workspace", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/new-project")],
          workspaces: [],
        },
      ],
    });

    expect(result.projects[0]?.hosts[0]?.repoRoot).toBe("/a/new-project");
  });

  test("looks up a grouped project by host-local identity", () => {
    const project = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [],
        },
      ],
    }).projects[0];

    expect(getProjectSummaryForHostProject(project ? [project] : [], "host-a", "prj_a")).toBe(
      project,
    );
  });

  test("lists workspaces with no project on their host, apart from every project", () => {
    const scratch: WorkspaceDescriptor = {
      ...workspace("ws-scratch", "prj_a", "/home/me/.paseo/workspaces/ws-scratch"),
      projectId: null,
      projectDisplayName: null,
      projectCustomName: null,
      projectRootPath: null,
      projectKind: null,
      workspaceKind: "directory",
      name: "scratch",
    };
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "local-a", "/a/app")],
          workspaces: [workspace("ws-a", "prj_a", "/a/app"), scratch],
        },
      ],
    });

    expect(result.projects.map((project) => project.totalWorkspaceCount)).toEqual([1]);
    expect(result.unownedWorkspaces).toEqual([
      {
        serverId: "host-a",
        serverName: "Host A",
        workspace: expect.objectContaining({ id: "ws-scratch", name: "scratch" }),
      },
    ]);
  });
});

describe("workspace change request number", () => {
  function summarize(overrides: Partial<WorkspaceDescriptor>) {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [{ ...workspace("ws-a", "prj_a", "/a/app"), ...overrides }],
        },
      ],
    });
    return result.projects[0]?.hosts[0]?.workspaces[0]?.changeRequestNumber;
  }

  const pullRequest = {
    url: "https://github.com/acme/app/pull/42",
    title: "Refactor payments",
    state: "open",
    baseRefName: "main",
    headRefName: "feature/checkout",
    isMerged: false,
  };

  test("prefers the number the daemon sent over parsing the url", () => {
    expect(
      summarize({
        // The url says 999, the authoritative field says 42 — the field wins.
        githubRuntime: {
          pullRequest: { ...pullRequest, number: 42, url: "https://example.test/pull/999" },
        },
        forge: "github",
      }),
    ).toBe(42);
  });

  test("falls back to the url when the daemon omits the number", () => {
    expect(summarize({ githubRuntime: { pullRequest }, forge: "github" })).toBe(42);
  });

  test("parses a gitlab merge request url", () => {
    expect(
      summarize({
        githubRuntime: {
          pullRequest: { ...pullRequest, url: "https://gitlab.com/acme/app/-/merge_requests/7" },
        },
        forge: "gitlab",
      }),
    ).toBe(7);
  });

  test("resolves the number when an old daemon omits the forge", () => {
    expect(summarize({ githubRuntime: { pullRequest: { ...pullRequest, number: 42 } } })).toBe(42);
  });

  test("is null when the workspace has no pull request", () => {
    expect(summarize({})).toBeNull();
    expect(summarize({ githubRuntime: { pullRequest: null } })).toBeNull();
  });

  test("is null when the number is absent and the url is unparseable", () => {
    expect(
      summarize({
        githubRuntime: { pullRequest: { ...pullRequest, url: "not-a-url" } },
        forge: "github",
      }),
    ).toBeNull();
  });
});

describe("workspace branch summary", () => {
  function summarizeBranch(overrides: Partial<WorkspaceDescriptor>) {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "Host A",
          isOnline: true,
          projects: [descriptor("prj_a", "shared", "/a/app")],
          workspaces: [{ ...workspace("ws-a", "prj_a", "/a/app"), ...overrides }],
        },
      ],
    });
    return result.projects[0]?.hosts[0]?.workspaces[0]?.currentBranch;
  }

  test("falls back to persisted workspace.branch when live gitRuntime is absent", () => {
    expect(summarizeBranch({ branch: " feat/cold-start ", gitRuntime: undefined })).toBe(
      "feat/cold-start",
    );
  });

  test("prefers live gitRuntime.currentBranch and respects detached HEAD", () => {
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: "feat/live" },
      }),
    ).toBe("feat/live");
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: null },
      }),
    ).toBeNull();
    expect(
      summarizeBranch({
        branch: "feat/old",
        gitRuntime: { currentBranch: "HEAD" },
      }),
    ).toBeNull();
  });
});

function hostEntry(serverName: string, serverId: string): ProjectHostEntry {
  return {
    serverId,
    projectId: `prj-${serverId}`,
    projectName: "app",
    projectCustomName: null,
    serverName,
    isOnline: true,
    repoRoot: `/repo/${serverId}`,
    workspaceCount: 0,
    workspaces: [],
  };
}

function projectSummary(projectName: string, viewKey: string): ProjectSummary {
  return {
    viewKey,
    projectName,
    projectCustomName: null,
    hosts: [],
    totalWorkspaceCount: 0,
    hostCount: 0,
    onlineHostCount: 0,
  };
}

function baselineCompareHosts(left: ProjectHostEntry, right: ProjectHostEntry): number {
  const name = left.serverName.localeCompare(right.serverName);
  if (name !== 0) {
    return name;
  }
  return left.serverId.localeCompare(right.serverId);
}

function baselineCompareProjects(left: ProjectSummary, right: ProjectSummary): number {
  const name = left.projectName.localeCompare(right.projectName);
  if (name !== 0) {
    return name;
  }
  return left.viewKey.localeCompare(right.viewKey);
}

interface BaselineHostGroup {
  serverId: string;
  projectId: string;
  projectName: string;
  projectCustomName: string | null;
  serverName: string;
  isOnline: boolean;
  workspaces: WorkspaceDescriptor[];
  customIconRevision?: string | null;
  iconRevision?: string;
  projectRoot: string;
}

interface BaselineProjectGroup {
  viewKey: string;
  projectName: string;
  projectCustomName: string | null;
  hostsByServerId: Map<string, BaselineHostGroup>;
}

function baselineToHostEntry(group: BaselineHostGroup): ProjectHostEntry {
  const repoRoot = group.workspaces[0]?.projectRootPath || group.projectRoot;
  const canonical =
    group.workspaces.find((ws) => ws.projectRootPath === repoRoot) ?? group.workspaces[0];
  return {
    serverId: group.serverId,
    projectId: group.projectId,
    projectName: group.projectName,
    projectCustomName: group.projectCustomName,
    serverName: group.serverName,
    isOnline: group.isOnline,
    repoRoot,
    workspaceCount: group.workspaces.length,
    workspaces: group.workspaces.map((ws) => {
      return {
        id: ws.id,
        name: ws.name,
        ...(ws.title ? { title: ws.title } : {}),
        workspaceKind: ws.workspaceKind,
        background: ws.background ?? false,
        status: ws.status,
        currentBranch: resolveWorkspaceBranch(ws),
        ...(ws.archivingAt ? { archivingAt: ws.archivingAt } : {}),
        changeRequestNumber: ws.githubRuntime?.pullRequest?.number ?? null,
        statusEnteredAt: ws.statusEnteredAt,
      };
    }),
    gitRuntime: canonical?.gitRuntime,
    githubRuntime: canonical?.githubRuntime,
    customIconRevision: canonical?.projectCustomIconRevision ?? group.customIconRevision,
    iconRevision: group.iconRevision,
  };
}

function baselineToProjectSummary(draft: BaselineProjectGroup): ProjectSummary {
  const hosts = Array.from(draft.hostsByServerId.values())
    .map(baselineToHostEntry)
    .sort(baselineCompareHosts);
  const totalWorkspaceCount = hosts.reduce((sum, host) => sum + host.workspaceCount, 0);
  const onlineHostCount = hosts.filter((host) => host.isOnline).length;
  return {
    viewKey: draft.viewKey,
    projectName: draft.projectName,
    projectCustomName: draft.projectCustomName,
    hosts,
    totalWorkspaceCount,
    hostCount: hosts.length,
    onlineHostCount,
  };
}

function baselineAddHostProjects(
  groups: Map<string, BaselineProjectGroup>,
  host: BuildProjectsInput["hosts"][number],
  hostProjects: ReadonlyArray<{
    project: ReturnType<typeof buildWorkspaceStructure>["projects"][number];
    placement: ReturnType<typeof buildWorkspaceStructure>["projects"][number]["hosts"][number];
  }>,
): void {
  const firstProjectById = new Map<string, ProjectDescriptor>();
  const repoRootByProjectId = new Map<string, string>();
  for (const project of host.projects) {
    if (!firstProjectById.has(project.projectId)) firstProjectById.set(project.projectId, project);
    repoRootByProjectId.set(project.projectId, project.projectRootPath);
  }

  const groupByProjectId = new Map<string, BaselineHostGroup>();
  for (const { project: hostProject, placement } of hostProjects) {
    const projectId = placement.projectId;
    const metadata = firstProjectById.get(projectId);
    const customName = metadata?.projectCustomName;
    const displayName = metadata?.projectDisplayName ?? hostProject.projectName;
    let group = groups.get(hostProject.viewKey);
    if (!group) {
      group = {
        viewKey: hostProject.viewKey,
        projectName: displayName,
        projectCustomName: customName ?? null,
        hostsByServerId: new Map(),
      };
      groups.set(hostProject.viewKey, group);
    } else if (customName && !group.projectCustomName) {
      group.projectCustomName = customName;
      group.projectName = displayName;
    }

    let hostGroup = group.hostsByServerId.get(host.serverId);
    if (!hostGroup) {
      hostGroup = {
        serverId: host.serverId,
        projectId,
        projectName: displayName,
        projectCustomName: customName ?? null,
        serverName: host.serverName,
        isOnline: host.isOnline,
        workspaces: [],
        customIconRevision: placement.customIconRevision,
        iconRevision: placement.iconRevision,
        projectRoot: repoRootByProjectId.get(projectId) ?? "",
      };
      group.hostsByServerId.set(host.serverId, hostGroup);
    }
    if (projectId) groupByProjectId.set(projectId, hostGroup);
  }

  for (const ws of host.workspaces) {
    if (ws.projectId === null) continue;
    groupByProjectId.get(ws.projectId)?.workspaces.push(ws);
  }
}

function baselineBuildProjects(input: BuildProjectsInput): ProjectSummary[] {
  const structureProjects = buildWorkspaceStructure({
    sessions: input.hosts.map((host) => ({
      serverId: host.serverId,
      projects: host.projects,
      workspaces: [],
    })),
  }).projects;
  const placementsByHost = new Map<
    string,
    Array<{
      project: (typeof structureProjects)[number];
      placement: (typeof structureProjects)[number]["hosts"][number];
    }>
  >();
  for (const project of structureProjects) {
    for (const placement of project.hosts) {
      let placements = placementsByHost.get(placement.serverId);
      if (!placements) {
        placements = [];
        placementsByHost.set(placement.serverId, placements);
      }
      placements.push({ project, placement });
    }
  }

  const groups = new Map<string, BaselineProjectGroup>();
  for (const host of input.hosts) {
    baselineAddHostProjects(groups, host, placementsByHost.get(host.serverId) ?? []);
  }

  const projects = Array.from(groups.values()).map(baselineToProjectSummary);
  projects.sort(baselineCompareProjects);
  return projects;
}

describe("host and project sorting", () => {
  test("compareHosts sorts by serverName and tie-breaks by serverId with exact equality short-circuit", () => {
    const entries = [
      hostEntry("Zulu", "srv-2"),
      hostEntry("Alpha", "srv-b"),
      hostEntry("Alpha", "srv-a"),
      hostEntry("Beta", "srv-1"),
      hostEntry("Alpha", "srv-a"),
    ];

    expect(compareHosts(entries[2]!, entries[4]!)).toBe(0);

    const optimized = [...entries].sort(compareHosts);
    const baseline = [...entries].sort(baselineCompareHosts);

    expect(optimized).toEqual(baseline);
    expect(optimized.map((entry) => `${entry.serverName}:${entry.serverId}`)).toEqual([
      "Alpha:srv-a",
      "Alpha:srv-a",
      "Alpha:srv-b",
      "Beta:srv-1",
      "Zulu:srv-2",
    ]);
  });

  test("compareProjects sorts by projectName and tie-breaks by viewKey with exact equality short-circuit", () => {
    const items = [
      projectSummary("Shared App", "local:host-2:prj-2"),
      projectSummary("Shared App", "local:host-1:prj-1"),
      projectSummary("Alpha", "eq:alpha"),
      projectSummary("Shared App", "local:host-1:prj-1"),
      projectSummary("Zeta", "eq:zeta"),
    ];

    expect(compareProjects(items[1]!, items[3]!)).toBe(0);

    const optimized = [...items].sort(compareProjects);
    const baseline = [...items].sort(baselineCompareProjects);

    expect(optimized).toEqual(baseline);
    expect(optimized.map((item) => `${item.projectName}:${item.viewKey}`)).toEqual([
      "Alpha:eq:alpha",
      "Shared App:local:host-1:prj-1",
      "Shared App:local:host-1:prj-1",
      "Shared App:local:host-2:prj-2",
      "Zeta:eq:zeta",
    ]);
  });

  test("matches String.prototype.localeCompare on Unicode and diacritic strings", () => {
    const names = [
      "Éclair",
      "Eclair",
      "éclair",
      "cafe",
      "café",
      "Café",
      "Über",
      "Uber",
      "über",
      "Ångström",
      "Angstrom",
      "résumé",
      "resume",
      "naïve",
      "naive",
      "alpha-2",
      "alpha-10",
      "Beta",
      "beta",
    ];

    const hostEntries = names.flatMap((name, i) => [
      hostEntry(name, `id-${names[(i + 5) % names.length]!}`),
      hostEntry(name, `id-${names[(i + 1) % names.length]!}`),
    ]);
    expect([...hostEntries].sort(compareHosts)).toEqual(
      [...hostEntries].sort(baselineCompareHosts),
    );

    const summaries = names.flatMap((name, i) => [
      projectSummary(name, `vk-${names[(i + 7) % names.length]!}`),
      projectSummary(name, `vk-${names[(i + 2) % names.length]!}`),
    ]);
    expect([...summaries].sort(compareProjects)).toEqual(
      [...summaries].sort(baselineCompareProjects),
    );
  });

  test("handles duplicate projectId metadata/root overrides and hosts with no projects", () => {
    const input: BuildProjectsInput = {
      hosts: [
        {
          serverId: "empty-host",
          serverName: "Empty Host",
          isOnline: false,
          projects: [],
          workspaces: [workspace("ws-orphan", "prj_missing", "/orphan")],
        },
        {
          serverId: "host-dup",
          serverName: "Dup Host",
          isOnline: true,
          projects: [
            {
              ...descriptor("prj_dup", "dup-key", "/first/root"),
              projectDisplayName: "First Name",
              projectCustomName: "Custom First",
            },
            {
              ...descriptor("prj_dup", "dup-key", "/second/root"),
              projectDisplayName: "Second Name",
              projectCustomName: "Custom Second",
            },
          ],
          workspaces: [],
        },
      ],
    };

    const result = buildProjects(input);
    expect(result.projects).toEqual(baselineBuildProjects(input));
    expect(result.projects).toHaveLength(2);
    for (const project of result.projects) {
      expect(project.projectName).toBe("First Name");
      expect(project.projectCustomName).toBe("Custom First");
      expect(project.hosts[0]?.repoRoot).toBe("/second/root");
    }
  });

  test("buildProjects matches baseline exactly across multi-host Unicode projects with ties", () => {
    const unicodeNames = [
      "Éclair",
      "Eclair",
      "café",
      "cafe",
      "Über",
      "Uber",
      "Shared Repo",
      "Alpha",
      "beta",
      "Beta",
      "résumé",
      "Ångström",
    ];
    const hostNames = ["Prod EU", "Prod US", "Prod EU", "Café-Box", "Cafe-Box", "Éclair-Node"];

    let seed = 0x51a7f00d;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const hosts: BuildProjectsInput["hosts"] = hostNames.map((serverName, hostIndex) => {
      const serverId = `srv-${hostNames.length - hostIndex}-${hostIndex}`;
      const projects: ProjectDescriptor[] = [];
      const workspaces: WorkspaceDescriptor[] = [];

      if (hostIndex === hostNames.length - 1) {
        // Leave one host without projects to exercise the empty-placement path.
        return { serverId, serverName, isOnline: false, projects, workspaces };
      }

      for (let i = 0; i < 40; i += 1) {
        const r = nextRand();
        const isShared = r % 3 === 0;
        const keyIndex = isShared ? r % 15 : hostIndex * 100 + i;
        const displayName = unicodeNames[r % unicodeNames.length]!;
        const projectId = `prj-${hostIndex}-${i}`;
        const root = `/srv/${serverId}/repo-${i}`;
        projects.push({
          projectId,
          projectKey: isShared ? `remote:github.com/org/shared-${keyIndex}` : `local:${keyIndex}`,
          projectDisplayName: displayName,
          projectCustomName: r % 7 === 0 ? `Custom ${displayName}` : null,
          projectIconRevision: r % 2 === 0 ? `rev-${i}` : undefined,
          projectRootPath: root,
          projectKind: "git",
        });

        const wsCount = r % 4;
        for (let w = 0; w < wsCount; w += 1) {
          workspaces.push({
            ...workspace(
              `ws-${hostIndex}-${i}-${w}`,
              projectId,
              w === 1 ? root : `${root}/wt-${w}`,
            ),
            title: w === 0 ? `Title ${i}` : undefined,
            background: w === 2,
            gitRuntime: {
              currentBranch: w === 0 ? "HEAD" : `  feat/${w}  `,
            },
            githubRuntime:
              w === 0
                ? {
                    pullRequest: {
                      number: 100 + i,
                      url: `https://github.com/org/repo/pull/${100 + i}`,
                      title: "PR",
                      state: "open",
                      baseRefName: "main",
                      headRefName: "feat",
                      isMerged: false,
                    },
                  }
                : undefined,
          });
        }
      }

      return {
        serverId,
        serverName,
        isOnline: hostIndex % 2 === 0,
        projects,
        workspaces,
      };
    });

    const input: BuildProjectsInput = { hosts };
    expect(buildProjects(input).projects).toEqual(baselineBuildProjects(input));
  });

  test("matches baseline on large repeated-name datasets including NFD/NFC equivalent strings", () => {
    const names = [
      "Caf\u00e9",
      "Cafe\u0301",
      "Cafe",
      "\u00c9clair",
      "E\u0301clair",
      "Eclair",
      "Shared",
      "Alpha",
    ];
    const projects: ProjectDescriptor[] = [];
    for (let i = 0; i < 300; i += 1) {
      projects.push({
        projectId: `prj-${String(300 - i).padStart(4, "0")}`,
        projectKey: `local:${300 - i}`,
        projectDisplayName: names[i % names.length]!,
        projectCustomName: null,
        projectRootPath: `/repo/${i}`,
        projectKind: "git",
      });
    }
    const input: BuildProjectsInput = {
      hosts: [
        {
          serverId: "srv-b",
          serverName: "Host B",
          isOnline: true,
          projects: projects.slice(0, 150),
          workspaces: [],
        },
        {
          serverId: "srv-a",
          serverName: "Host A",
          isOnline: false,
          projects: projects.slice(150),
          workspaces: [],
        },
      ],
    };

    expect(buildProjects(input).projects).toEqual(baselineBuildProjects(input));
  });
});
