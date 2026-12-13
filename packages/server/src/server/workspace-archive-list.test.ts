import { scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { describe, expect, test, vi } from "vitest";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { ArchivedWorkspacePayload } from "./messages.js";
import {
  listArchivedWorkspaces,
  type WorkspaceArchiveListDependencies,
  type WorkspaceArchiveListQuery,
} from "./workspace-archive-list.js";
import {
  resolveProjectDisplayName,
  resolveWorkspaceDisplayName,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
} from "./workspace-registry.js";

const BASELINE_MATCHED_AGENT_LIMIT = 4;

type ArchivedRecord = PersistedWorkspaceRecord & { archivedAt: string };

async function baselineListArchivedWorkspaces({
  dependencies,
  request,
}: {
  dependencies: WorkspaceArchiveListDependencies;
  request: WorkspaceArchiveListQuery;
}): Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }> {
  const projectNames = new Map(
    (await dependencies.listProjects()).map((project) => [
      project.projectId,
      resolveProjectDisplayName(project),
    ]),
  );
  const candidates = (await dependencies.listWorkspaces())
    .filter((workspace): workspace is ArchivedRecord => workspace.archivedAt !== null)
    .filter(
      (workspace) =>
        projectNames.has(workspace.projectId) &&
        (request.includeBackground || !workspace.background) &&
        (!request.workspaceId || workspace.workspaceId === request.workspaceId),
    )
    .sort(
      (left, right) =>
        right.archivedAt.localeCompare(left.archivedAt) ||
        left.workspaceId.localeCompare(right.workspaceId),
    );

  const query = request.query?.trim();
  const workspaces: ArchivedWorkspacePayload[] = [];
  for (const workspace of candidates) {
    const projectName = projectNames.get(workspace.projectId)!;
    if (!query && workspaces.length === request.limit) return { workspaces, hasMore: true };
    const records = await dependencies.agentStorage.listByWorkspaces([workspace.workspaceId], {
      includeArchived: true,
    });
    const agents = records
      .filter((agent) => !agent.internal && (workspace.background || !agent.background))
      .sort((left, right) =>
        (right.lastUserMessageAt ?? right.createdAt).localeCompare(
          left.lastUserMessageAt ?? left.createdAt,
        ),
      );
    let match: { agents: StoredAgentRecord[] } | null = { agents: [] };
    if (query) {
      const names = [resolveWorkspaceDisplayName(workspace), projectName, workspace.branch ?? ""];
      const matches = (fields: string[]) =>
        scoreTextFields(query, fields, { typoTolerant: true }) !== null;
      if (matches(names)) {
        match = { agents: [] };
      } else {
        const matchedAgents = agents.filter((agent) => matches([...names, agent.title ?? ""]));
        match = matchedAgents.length > 0 ? { agents: matchedAgents } : null;
      }
    }
    if (!match) continue;
    if (workspaces.length === request.limit) return { workspaces, hasMore: true };
    const latest = agents.slice(0, 1);
    const matched = match.agents.filter((agent) => agent !== latest[0]);
    workspaces.push({
      workspaceId: workspace.workspaceId,
      projectId: workspace.projectId,
      projectName,
      name: resolveWorkspaceDisplayName(workspace),
      branch: workspace.branch,
      archivedAt: workspace.archivedAt,
      agents: [...latest, ...matched.slice(0, BASELINE_MATCHED_AGENT_LIMIT)].map((agent) => ({
        id: agent.id,
        title: agent.title ?? null,
        provider: agent.provider,
      })),
    });
  }
  return { workspaces, hasMore: false };
}

function makeProject(
  overrides: Partial<PersistedProjectRecord> & Pick<PersistedProjectRecord, "projectId">,
): PersistedProjectRecord {
  return {
    rootPath: `/repo/${overrides.projectId}`,
    kind: "git",
    displayName: `Project ${overrides.projectId}`,
    projectKey: null,
    customName: null,
    customIconRevision: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeWorkspace(
  overrides: Partial<PersistedWorkspaceRecord> &
    Pick<PersistedWorkspaceRecord, "workspaceId" | "projectId">,
): PersistedWorkspaceRecord {
  return {
    cwd: `/repo/${overrides.projectId}/${overrides.workspaceId}`,
    kind: "worktree",
    displayName: `Workspace ${overrides.workspaceId}`,
    title: null,
    branch: null,
    worktreeRoot: null,
    baseBranch: null,
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: "2026-05-01T00:00:00.000Z",
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<StoredAgentRecord> & Pick<StoredAgentRecord, "id" | "workspaceId">,
): StoredAgentRecord {
  return {
    provider: "codex",
    cwd: `/repo/${overrides.workspaceId}`,
    createdAt: "2026-04-01T00:00:00.000Z",
    updatedAt: "2026-04-01T00:00:00.000Z",
    lastUserMessageAt: null,
    title: null,
    labels: {},
    metadata: {},
    lastStatus: "closed",
    internal: false,
    background: false,
    archivedAt: "2026-05-01T00:00:00.000Z",
    ...overrides,
  };
}

function createDeps(input: {
  projects: PersistedProjectRecord[];
  workspaces: PersistedWorkspaceRecord[];
  agentsByWorkspace: Map<string, StoredAgentRecord[]>;
}): WorkspaceArchiveListDependencies {
  return {
    listProjects: async () => input.projects,
    listWorkspaces: async () => input.workspaces,
    agentStorage: {
      listByWorkspaces: async (workspaceIds) => {
        const out: StoredAgentRecord[] = [];
        for (const workspaceId of workspaceIds) {
          const rows = input.agentsByWorkspace.get(workspaceId);
          if (rows) out.push(...rows);
        }
        return out;
      },
    },
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("listArchivedWorkspaces", () => {
  test("matches baseline for !query across limit boundaries and archivedAt ties", async () => {
    const projects = [
      makeProject({ projectId: "p-1", displayName: "Alpha", customName: "Alpha Custom" }),
      makeProject({ projectId: "p-2", displayName: "Beta" }),
    ];
    const workspaces = [
      makeWorkspace({
        workspaceId: "ws-b",
        projectId: "p-1",
        archivedAt: "2026-05-10T10:00:00.000Z",
        title: "Billing",
      }),
      makeWorkspace({
        workspaceId: "ws-a",
        projectId: "p-1",
        archivedAt: "2026-05-10T10:00:00.000Z",
        title: "Accounting",
      }),
      makeWorkspace({
        workspaceId: "ws-c",
        projectId: "p-2",
        archivedAt: "2026-05-12T10:00:00.000Z",
        branch: "feat/cache",
      }),
      makeWorkspace({
        workspaceId: "ws-d",
        projectId: "p-2",
        archivedAt: "2026-05-08T10:00:00.000Z",
      }),
      makeWorkspace({
        workspaceId: "ws-active",
        projectId: "p-1",
        archivedAt: null,
      }),
      makeWorkspace({
        workspaceId: "ws-orphan",
        projectId: "p-missing",
        archivedAt: "2026-05-15T10:00:00.000Z",
      }),
      makeWorkspace({
        workspaceId: "ws-bg",
        projectId: "p-1",
        archivedAt: "2026-05-14T10:00:00.000Z",
        background: true,
      }),
    ];
    const agentsByWorkspace = new Map<string, StoredAgentRecord[]>([
      [
        "ws-c",
        [
          makeAgent({
            id: "a-internal",
            workspaceId: "ws-c",
            title: "Internal",
            lastUserMessageAt: "2026-05-12T09:59:00.000Z",
            internal: true,
          }),
          makeAgent({
            id: "a-bg",
            workspaceId: "ws-c",
            title: "Background",
            lastUserMessageAt: "2026-05-12T09:58:00.000Z",
            background: true,
          }),
          makeAgent({
            id: "a-tie-first",
            workspaceId: "ws-c",
            title: "First tie",
            lastUserMessageAt: "2026-05-11T08:00:00.000Z",
          }),
          makeAgent({
            id: "a-tie-second",
            workspaceId: "ws-c",
            title: "Second tie",
            lastUserMessageAt: "2026-05-11T08:00:00.000Z",
          }),
          makeAgent({
            id: "a-older",
            workspaceId: "ws-c",
            title: "Older",
            createdAt: "2026-05-10T08:00:00.000Z",
          }),
        ],
      ],
      [
        "ws-bg",
        [
          makeAgent({
            id: "a-bg-visible",
            workspaceId: "ws-bg",
            title: "Sweep",
            background: true,
            createdAt: "2026-05-13T00:00:00.000Z",
          }),
        ],
      ],
    ]);

    const dependencies = createDeps({ projects, workspaces, agentsByWorkspace });

    for (const includeBackground of [false, true]) {
      for (const limit of [0, 1, 2, 3, 4, 5, 10]) {
        const request: WorkspaceArchiveListQuery = {
          limit,
          includeBackground,
          query: limit % 2 === 0 ? "   " : undefined,
        };
        const [expected, actual] = await Promise.all([
          baselineListArchivedWorkspaces({ dependencies, request }),
          listArchivedWorkspaces({ dependencies, request }),
        ]);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("only fetches agents for top-K selected workspaces when !query", async () => {
    const projects = [makeProject({ projectId: "p-1" })];
    const workspaces = Array.from({ length: 50 }, (_, index) =>
      makeWorkspace({
        workspaceId: `ws-${String(index).padStart(3, "0")}`,
        projectId: "p-1",
        archivedAt: new Date(Date.parse("2026-05-01T00:00:00.000Z") + index * 1000).toISOString(),
      }),
    );
    const listByWorkspaces = vi.fn(async () => []);
    const dependencies: WorkspaceArchiveListDependencies = {
      listProjects: async () => projects,
      listWorkspaces: async () => workspaces,
      agentStorage: { listByWorkspaces },
    };

    const result = await listArchivedWorkspaces({ dependencies, request: { limit: 3 } });
    expect(result.hasMore).toBe(true);
    expect(result.workspaces.map((item) => item.workspaceId)).toEqual([
      "ws-049",
      "ws-048",
      "ws-047",
    ]);
    expect(listByWorkspaces).toHaveBeenCalledTimes(3);
  });

  test("matches baseline for query matching workspace names, agent titles, ties, and MATCHED_AGENT_LIMIT", async () => {
    const projects = [
      makeProject({ projectId: "p-1", displayName: "Payments", customName: "Billing Platform" }),
      makeProject({ projectId: "p-2", displayName: "Search Engine" }),
    ];
    const workspaces = [
      makeWorkspace({
        workspaceId: "ws-name-hit",
        projectId: "p-1",
        title: "Invoice Cleanup",
        branch: "fix/ledger",
        archivedAt: "2026-05-10T10:00:00.000Z",
      }),
      makeWorkspace({
        workspaceId: "ws-agent-many",
        projectId: "p-2",
        title: "General Maintenance",
        branch: "chore/deps",
        archivedAt: "2026-05-09T10:00:00.000Z",
      }),
      makeWorkspace({
        workspaceId: "ws-latest-also-matches",
        projectId: "p-2",
        title: "Other Work",
        branch: "main",
        archivedAt: "2026-05-08T10:00:00.000Z",
      }),
      makeWorkspace({
        workspaceId: "ws-cross-field",
        projectId: "p-1",
        title: "Ledger Sync",
        branch: "feat/webhook",
        archivedAt: "2026-05-07T10:00:00.000Z",
      }),
    ];
    const agentsByWorkspace = new Map<string, StoredAgentRecord[]>([
      [
        "ws-name-hit",
        [
          makeAgent({
            id: "nh-old",
            workspaceId: "ws-name-hit",
            title: "Audit invoice",
            createdAt: "2026-05-01T00:00:00.000Z",
          }),
          makeAgent({
            id: "nh-new",
            workspaceId: "ws-name-hit",
            title: "Unrelated latest",
            lastUserMessageAt: "2026-05-05T00:00:00.000Z",
          }),
        ],
      ],
      [
        "ws-agent-many",
        [
          makeAgent({
            id: "am-latest",
            workspaceId: "ws-agent-many",
            title: "Latest unrelated",
            lastUserMessageAt: "2026-05-09T09:00:00.000Z",
          }),
          makeAgent({
            id: "am-m1",
            workspaceId: "ws-agent-many",
            title: "Audit alpha",
            lastUserMessageAt: "2026-05-09T05:00:00.000Z",
          }),
          makeAgent({
            id: "am-m2-tie-a",
            workspaceId: "ws-agent-many",
            title: "Audit beta",
            lastUserMessageAt: "2026-05-09T07:00:00.000Z",
          }),
          makeAgent({
            id: "am-m3-tie-b",
            workspaceId: "ws-agent-many",
            title: "Audit gamma",
            lastUserMessageAt: "2026-05-09T07:00:00.000Z",
          }),
          makeAgent({
            id: "am-m4",
            workspaceId: "ws-agent-many",
            title: "Audit delta",
            lastUserMessageAt: "2026-05-09T08:00:00.000Z",
          }),
          makeAgent({
            id: "am-m5",
            workspaceId: "ws-agent-many",
            title: "Audit epsilon",
            lastUserMessageAt: "2026-05-09T06:00:00.000Z",
          }),
        ],
      ],
      [
        "ws-latest-also-matches",
        [
          makeAgent({
            id: "lam-latest",
            workspaceId: "ws-latest-also-matches",
            title: "Audit latest",
            lastUserMessageAt: "2026-05-08T09:00:00.000Z",
          }),
          makeAgent({
            id: "lam-1",
            workspaceId: "ws-latest-also-matches",
            title: "Audit 1",
            lastUserMessageAt: "2026-05-08T08:00:00.000Z",
          }),
          makeAgent({
            id: "lam-2",
            workspaceId: "ws-latest-also-matches",
            title: "Audit 2",
            lastUserMessageAt: "2026-05-08T07:00:00.000Z",
          }),
          makeAgent({
            id: "lam-3",
            workspaceId: "ws-latest-also-matches",
            title: "Audit 3",
            lastUserMessageAt: "2026-05-08T06:00:00.000Z",
          }),
          makeAgent({
            id: "lam-4",
            workspaceId: "ws-latest-also-matches",
            title: "Audit 4",
            lastUserMessageAt: "2026-05-08T05:00:00.000Z",
          }),
          makeAgent({
            id: "lam-5",
            workspaceId: "ws-latest-also-matches",
            title: "Audit 5",
            lastUserMessageAt: "2026-05-08T04:00:00.000Z",
          }),
        ],
      ],
      [
        "ws-cross-field",
        [
          makeAgent({
            id: "cf-1",
            workspaceId: "ws-cross-field",
            title: "Retry queue",
            lastUserMessageAt: "2026-05-07T08:00:00.000Z",
          }),
        ],
      ],
    ]);

    const dependencies = createDeps({ projects, workspaces, agentsByWorkspace });

    const queries = [
      "invoice",
      "audit",
      "aduit", // typo-tolerant match for "audit"
      "webhook retry", // cross-field: branch + agent title
      "billing", // project customName
      "no-match-anywhere",
    ];

    for (const query of queries) {
      for (const limit of [0, 1, 2, 3, 5]) {
        const request: WorkspaceArchiveListQuery = { query, limit };
        const [expected, actual] = await Promise.all([
          baselineListArchivedWorkspaces({ dependencies, request }),
          listArchivedWorkspaces({ dependencies, request }),
        ]);
        expect(actual).toEqual(expected);
      }
    }
  });

  test("matches baseline on randomized dataset with ties, filters, and queries", async () => {
    const rand = mulberry32(42);
    const projects = Array.from({ length: 8 }, (_, index) =>
      makeProject({
        projectId: `proj-${index}`,
        displayName: `Project ${["Apollo", "Billing", "Core", "Delta", "Edge", "Forge", "Grid", "Halo"][index]}`,
        customName: index % 3 === 0 ? `Custom ${index}` : null,
      }),
    );

    const words = [
      "billing",
      "invoice",
      "relay",
      "worker",
      "cache",
      "ledger",
      "audit",
      "export",
      "cleanup",
      "sync",
      "socket",
      "queue",
    ];
    const baseMs = Date.parse("2026-05-01T00:00:00.000Z");
    const workspaces: PersistedWorkspaceRecord[] = [];
    const agentsByWorkspace = new Map<string, StoredAgentRecord[]>();

    for (let i = 0; i < 250; i += 1) {
      const workspaceId = `ws-${String(i).padStart(4, "0")}-${words[i % words.length]}`;
      // Deliberately create frequent archivedAt ties (buckets of 20s)
      const archivedBucket = Math.floor(rand() * 40);
      const archivedAt =
        i % 17 === 0 ? null : new Date(baseMs + archivedBucket * 20_000).toISOString();
      const projectId =
        i % 29 === 0 ? "proj-removed" : `proj-${Math.floor(rand() * projects.length)}`;
      const background = i % 11 === 0;
      const w1 = words[Math.floor(rand() * words.length)]!;
      const w2 = words[Math.floor(rand() * words.length)]!;
      workspaces.push(
        makeWorkspace({
          workspaceId,
          projectId,
          displayName: `${w1} ${w2} ${i}`,
          title: i % 2 === 0 ? `${w2} ${w1}` : null,
          branch: i % 3 === 0 ? `feat/${w1}-${i}` : null,
          archivedAt,
          background,
        }),
      );

      const agentCount = Math.floor(rand() * 8);
      const agents: StoredAgentRecord[] = [];
      for (let a = 0; a < agentCount; a += 1) {
        const aw1 = words[Math.floor(rand() * words.length)]!;
        const aw2 = words[Math.floor(rand() * words.length)]!;
        const timeBucket = Math.floor(rand() * 4);
        const ts = new Date(baseMs + timeBucket * 10_000).toISOString();
        agents.push(
          makeAgent({
            id: `${workspaceId}-ag-${a}`,
            workspaceId,
            title: a % 5 === 0 ? null : `${aw1} ${aw2}`,
            createdAt: ts,
            lastUserMessageAt: a % 2 === 0 ? ts : null,
            internal: a === 0 && i % 7 === 0,
            background: background || (a === 1 && i % 5 === 0),
          }),
        );
      }
      agentsByWorkspace.set(workspaceId, agents);
    }

    const dependencies = createDeps({ projects, workspaces, agentsByWorkspace });
    const requests: WorkspaceArchiveListQuery[] = [
      { limit: 1 },
      { limit: 10 },
      { limit: 25, includeBackground: true },
      { limit: 250 },
      { limit: 10, workspaceId: workspaces[12]!.workspaceId },
      { limit: 5, workspaceId: workspaces[0]!.workspaceId }, // active workspace
      { limit: 10, query: "relay" },
      { limit: 15, query: "billing audit" },
      { limit: 20, query: "invoce" }, // typo-tolerant
      { limit: 5, query: "cache", includeBackground: true },
      { limit: 10, query: "nonexistent-token-xyz" },
    ];

    for (const request of requests) {
      const [expected, actual] = await Promise.all([
        baselineListArchivedWorkspaces({ dependencies, request }),
        listArchivedWorkspaces({ dependencies, request }),
      ]);
      expect(actual).toEqual(expected);
    }
  });
});
