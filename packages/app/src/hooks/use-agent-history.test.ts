import { describe, expect, it } from "vitest";
import type {
  DaemonClient,
  FetchAgentHistoryEntry,
  FetchAgentHistoryOptions,
} from "@getpaseo/client/internal/daemon-client";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import type { AgentHistoryClient, AgentHistoryHost } from "./use-agent-history";
import { allAgentHistoryQueryKey } from "./agent-history-query-key";

(
  globalThis as unknown as {
    __DEV__: boolean;
  }
).__DEV__ = false;

const {
  fetchAgentHistoryBatch,
  fetchAgentHistoryPage,
  collectAgentHistoryHostErrors,
  mergeAgentHistoryPages,
} = await import("./use-agent-history");

type FetchAgentHistory = DaemonClient["fetchAgentHistory"];
type FetchAgentHistoryResult = Awaited<ReturnType<FetchAgentHistory>>;

interface FakeAgentHistoryClient extends AgentHistoryClient {
  calls: FetchAgentHistoryOptions[];
}

function createClient(pages: FetchAgentHistoryResult[]): FakeAgentHistoryClient {
  const calls: FetchAgentHistoryOptions[] = [];
  let index = 0;
  return {
    calls,
    fetchAgentHistory: async (options) => {
      calls.push(options ?? {});
      const page = pages[index] ?? pages[pages.length - 1];
      index += 1;
      if (!page) {
        throw new Error("No more history pages configured");
      }
      return page;
    },
  };
}

function createFailingClient(): FakeAgentHistoryClient {
  const calls: FetchAgentHistoryOptions[] = [];
  return {
    calls,
    fetchAgentHistory: async (options) => {
      calls.push(options ?? {});
      throw new Error("Host history failed");
    },
  };
}

function historyPayload(input: {
  entries: FetchAgentHistoryEntry[];
  hasMore?: boolean;
  nextCursor?: string | null;
  searchTruncated?: boolean;
}): FetchAgentHistoryResult {
  return {
    requestId: "req_history",
    entries: input.entries,
    pageInfo: {
      nextCursor: input.nextCursor ?? null,
      prevCursor: null,
      hasMore: input.hasMore ?? false,
    },
    ...(input.searchTruncated === undefined ? {} : { searchTruncated: input.searchTruncated }),
  };
}

function historyEntry(input: {
  id: string;
  cwd: string;
  updatedAt: string;
  title?: string | null;
  archivedAt?: string | null;
  searchScore?: number;
}): FetchAgentHistoryEntry {
  return {
    agent: {
      id: input.id,
      provider: "codex",
      status: "closed",
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
      lastUserMessageAt: null,
      lastError: undefined,
      runtimeInfo: {
        provider: "codex",
        sessionId: null,
      },
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: input.title ?? null,
      cwd: input.cwd,
      model: null,
      thinkingOptionId: null,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: input.archivedAt ?? null,
      labels: {},
    },
    project: {
      projectKey: input.cwd,
      projectName: "workspace",
      checkout: {
        cwd: input.cwd,
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    },
    ...(input.searchScore === undefined ? {} : { searchScore: input.searchScore }),
  };
}

describe("fetchAgentHistoryPage", () => {
  it("builds the all-host query key independent of host order", () => {
    expect(allAgentHistoryQueryKey(["server-b", "server-a"])).toEqual(
      allAgentHistoryQueryKey(["server-a", "server-b"]),
    );
  });

  it("requests the first page with the default limit and updated_at descending sort", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "history-1",
            cwd: "/repo",
            updatedAt: "2026-04-02T10:00:00.000Z",
            title: "History one",
          }),
        ],
        hasMore: true,
        nextCursor: "cursor-2",
      }),
    ]);

    const page = await fetchAgentHistoryPage({ client, serverId: "server-1", cursor: null });

    expect(client.calls).toEqual([
      {
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 200 },
      } satisfies FetchAgentHistoryOptions,
    ]);
    expect(page.agents.map((agent) => agent.id)).toEqual(["history-1"]);
    expect(page.pageInfo).toEqual({
      nextCursor: "cursor-2",
      prevCursor: null,
      hasMore: true,
    });
  });

  it("passes the cursor when fetching subsequent pages", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "history-2",
            cwd: "/repo",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "History two",
          }),
        ],
      }),
    ]);

    await fetchAgentHistoryPage({ client, serverId: "server-1", cursor: "cursor-2" });

    expect(client.calls.at(-1)).toEqual({
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200, cursor: "cursor-2" },
    } satisfies FetchAgentHistoryOptions);
  });

  it("maps daemon history entries into aggregated agents tagged with the requested server", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "history-1",
            cwd: "/repo",
            updatedAt: "2026-04-02T10:00:00.000Z",
            title: "History one",
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryPage({ client, serverId: "server-1", cursor: null });

    expect(page.agents).toEqual([
      expect.objectContaining({
        id: "history-1",
        serverId: "server-1",
        serverLabel: "server-1",
        title: "History one",
        cwd: "/repo",
        provider: "codex",
        archivedAt: null,
      }),
    ]);
  });

  it("carries archived entries through with their archivedAt timestamp", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "history-archived",
            cwd: "/repo",
            updatedAt: "2026-04-01T10:00:00.000Z",
            archivedAt: "2026-04-01T10:05:00.000Z",
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryPage({ client, serverId: "server-1", cursor: null });

    expect(page.agents[0]?.archivedAt).toEqual(new Date("2026-04-01T10:05:00.000Z"));
  });

  it("fetches and sorts history across hosts with host labels", async () => {
    const serverAClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "older-a",
            cwd: "/repo/a",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Older A",
          }),
        ],
      }),
    ]);
    const serverBClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "newer-b",
            cwd: "/repo/b",
            updatedAt: "2026-04-02T10:00:00.000Z",
            title: "Newer B",
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: serverAClient },
        { serverId: "server-b", serverLabel: "Linux box", client: serverBClient },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
    });

    expect(page.agents.map((agent) => `${agent.serverLabel}:${agent.id}`)).toEqual([
      "Linux box:newer-b",
      "MacBook:older-a",
    ]);
  });

  it("passes History cancellation to every host and preserves its abort", async () => {
    const client = createFailingClient();
    const controller = new AbortController();
    const pending = fetchAgentHistoryBatch({
      hosts: [{ client, serverId: "server-a", serverLabel: "A" }],
      cursorByServerId: null,
      search: "old search",
      searchGroup: "history-tab",
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(client.calls[0]).toMatchObject({
      searchGroup: "history-tab",
      signal: controller.signal,
    });
  });

  it("sends the query to the daemon rather than filtering the page locally", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "match",
            cwd: "/repo/a",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Add Stripe billing",
            searchScore: 1000,
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryPage({
      client,
      serverId: "server-1",
      cursor: null,
      search: "stripe",
    });

    expect(client.calls[0]?.search).toBe("stripe");
    expect(page.agents.map((agent) => agent.id)).toEqual(["match"]);
  });

  it("keeps sessions with the same id on different hosts and sorts by recency", async () => {
    const sharedId = "collision";
    const serverAClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: sharedId,
            cwd: "/repo/a",
            updatedAt: "2026-04-09T10:00:00.000Z",
            title: "Weak match on A",
            searchScore: 4000,
          }),
        ],
      }),
    ]);
    const serverBClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: sharedId,
            cwd: "/repo/b",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Strong match on B",
            searchScore: 1000,
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: serverAClient },
        { serverId: "server-b", serverLabel: "Linux box", client: serverBClient },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
      search: "match",
    });

    expect(page.agents.map((agent) => agent.title)).toEqual([
      "Weak match on A",
      "Strong match on B",
    ]);
  });

  it("reports truncation when a host had more matches than its page could hold", async () => {
    const client = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "top",
            cwd: "/repo/a",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Top match",
            searchScore: 1000,
          }),
        ],
        searchTruncated: true,
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
      search: "match",
    });

    expect(page.isSearchTruncated).toBe(true);
    // A ranked response promises no next page, so nothing can ask for one.
    expect(page.pageInfoByServerId["server-a"]).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
    });
  });

  it("preserves every matching row when merging complete host pages", async () => {
    // Each host owns its cursor; merging must not discard rows already consumed.
    const buildHost = (serverId: string, count: number) =>
      createClient([
        historyPayload({
          entries: Array.from({ length: count }, (_, index) =>
            historyEntry({
              id: `${serverId}-${index}`,
              cwd: `/repo/${serverId}`,
              updatedAt: "2026-04-01T10:00:00.000Z",
              title: `Match ${index}`,
              searchScore: 1000 + index,
            }),
          ),
        }),
      ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: buildHost("server-a", 150) },
        { serverId: "server-b", serverLabel: "Linux box", client: buildHost("server-b", 150) },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
      search: "match",
    });

    expect(page.isSearchTruncated).toBe(false);
    expect(page.agents).toHaveLength(300);
  });

  it("names the host that failed instead of quietly shortening the list", async () => {
    const workingClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "reachable",
            cwd: "/repo/a",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Reachable match",
            searchScore: 1000,
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: workingClient },
        { serverId: "server-b", serverLabel: "Linux box", client: createFailingClient() },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
      search: "match",
    });

    expect(page.hostErrors).toEqual([{ serverId: "server-b", serverName: "Linux box" }]);
    expect(page.agents.map((agent) => agent.id)).toEqual(["reachable"]);
  });

  it("keeps naming a host that failed page one when another host loads page two", async () => {
    // A host that rejects the first page contributes no cursor, so it is never
    // asked again. Reading only the newest page would drop its error while its
    // history stays missing, so the projection has to see every page.
    const workingClient = createClient([
      historyPayload({
        entries: [
          historyEntry({ id: "page-1", cwd: "/repo/a", updatedAt: "2026-04-02T10:00:00.000Z" }),
        ],
        hasMore: true,
        nextCursor: "cursor-2",
      }),
      historyPayload({
        entries: [
          historyEntry({ id: "page-2", cwd: "/repo/a", updatedAt: "2026-04-01T10:00:00.000Z" }),
        ],
      }),
    ]);
    const hosts = [
      { serverId: "server-a", serverLabel: "MacBook", client: workingClient },
      { serverId: "server-b", serverLabel: "Linux box", client: createFailingClient() },
    ] satisfies AgentHistoryHost[];

    const firstPage = await fetchAgentHistoryBatch({ hosts, cursorByServerId: null });
    const secondPage = await fetchAgentHistoryBatch({
      hosts,
      cursorByServerId: { "server-a": "cursor-2" },
    });

    // Only the healthy host is re-fetched, so the second page carries no error
    // of its own. That is exactly why the screen cannot read the newest page.
    expect(secondPage.hostErrors).toEqual([]);
    expect(secondPage.agents.map((agent) => agent.id)).toEqual(["page-2"]);
    expect(
      collectAgentHistoryHostErrors({
        pages: [firstPage, secondPage],
        unreachableHosts: [],
      }),
    ).toEqual([{ serverId: "server-b", serverName: "Linux box" }]);
  });

  it("reports a host that is not connected alongside one whose request failed", () => {
    expect(
      collectAgentHistoryHostErrors({
        pages: [{ hostErrors: [{ serverId: "server-b", serverName: "Linux box" }] }],
        unreachableHosts: [{ serverId: "server-c", serverName: "Offline box" }],
      }),
    ).toEqual([
      { serverId: "server-c", serverName: "Offline box" },
      { serverId: "server-b", serverName: "Linux box" },
    ]);
  });

  it("names a host once when it is both unreachable and failed", () => {
    expect(
      collectAgentHistoryHostErrors({
        pages: [{ hostErrors: [{ serverId: "server-b", serverName: "Linux box" }] }],
        unreachableHosts: [{ serverId: "server-b", serverName: "Linux box" }],
      }),
    ).toEqual([{ serverId: "server-b", serverName: "Linux box" }]);
  });
  it("orders searched history chronologically regardless of match strength", async () => {
    const serverAClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "newer-weak-match",
            cwd: "/repo/a",
            updatedAt: "2026-04-09T10:00:00.000Z",
            title: "Unbilled usage report",
            searchScore: 4000,
          }),
        ],
      }),
    ]);
    const serverBClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "older-strong-match",
            cwd: "/repo/b",
            updatedAt: "2026-04-01T10:00:00.000Z",
            title: "Bill the customer",
            searchScore: 1000,
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: serverAClient },
        { serverId: "server-b", serverLabel: "Linux box", client: serverBClient },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
      search: "bill",
    });

    expect(page.agents.map((agent) => agent.id)).toEqual([
      "newer-weak-match",
      "older-strong-match",
    ]);
  });

  it("fetches only hosts with a cursor when loading the next all-host page", async () => {
    const serverAClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "next-a",
            cwd: "/repo/a",
            updatedAt: "2026-04-01T10:00:00.000Z",
          }),
        ],
      }),
    ]);
    const serverBClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "next-b",
            cwd: "/repo/b",
            updatedAt: "2026-04-02T10:00:00.000Z",
          }),
        ],
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "server-a", serverLabel: "MacBook", client: serverAClient },
        { serverId: "server-b", serverLabel: "Linux box", client: serverBClient },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: { "server-b": "cursor-b" },
      search: "match",
    });

    expect(page.agents.map((agent) => agent.id)).toEqual(["next-b"]);
    expect(serverAClient.calls).toEqual([]);
    expect(serverBClient.calls).toEqual([
      {
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 200, cursor: "cursor-b" },
        search: "match",
      } satisfies FetchAgentHistoryOptions,
    ]);
  });

  it("keeps fulfilled host history when another host fails", async () => {
    const failedClient = createFailingClient();
    const healthyClient = createClient([
      historyPayload({
        entries: [
          historyEntry({
            id: "healthy-history",
            cwd: "/repo/healthy",
            updatedAt: "2026-04-02T10:00:00.000Z",
          }),
        ],
        hasMore: true,
        nextCursor: "healthy-cursor",
      }),
    ]);

    const page = await fetchAgentHistoryBatch({
      hosts: [
        { serverId: "failed-host", serverLabel: "Failed", client: failedClient },
        { serverId: "healthy-host", serverLabel: "Healthy", client: healthyClient },
      ] satisfies AgentHistoryHost[],
      cursorByServerId: null,
    });

    expect(page.agents.map((agent) => `${agent.serverLabel}:${agent.id}`)).toEqual([
      "Healthy:healthy-history",
    ]);
    expect(page.pageInfoByServerId).toEqual({
      "healthy-host": {
        nextCursor: "healthy-cursor",
        prevCursor: null,
        hasMore: true,
      },
    });
  });

  it("throws when every requested host history fetch fails", async () => {
    await expect(
      fetchAgentHistoryBatch({
        hosts: [
          { serverId: "failed-a", serverLabel: "Failed A", client: createFailingClient() },
          { serverId: "failed-b", serverLabel: "Failed B", client: createFailingClient() },
        ] satisfies AgentHistoryHost[],
        cursorByServerId: null,
      }),
    ).rejects.toThrow("No connected hosts could load agent history");
  });
});

function makeAggregatedAgent(input: {
  id: string;
  serverId?: string;
  serverLabel?: string;
  lastActivityMs: number;
}): AggregatedAgent {
  const timestamp = new Date(input.lastActivityMs);
  return {
    id: input.id,
    serverId: input.serverId ?? "server-a",
    serverLabel: input.serverLabel ?? "Server A",
    title: input.id,
    status: "closed",
    turn: { phase: "idle", cancellationRequestId: null },
    lastActivityAt: timestamp,
    cwd: "/repo",
    provider: "codex",
    pendingPermissionCount: 0,
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    createdAt: timestamp,
    labels: {},
  };
}

function baselineMergeAgentHistoryPages(
  pages: readonly { agents: AggregatedAgent[] }[],
  serverLabelById: ReadonlyMap<string, string>,
): AggregatedAgent[] {
  const rows = pages.flatMap((page) =>
    page.agents.map((agent) => {
      const serverLabel = serverLabelById.get(agent.serverId) ?? agent.serverLabel;
      return agent.serverLabel === serverLabel ? agent : { ...agent, serverLabel };
    }),
  );
  return pages.length > 1
    ? rows.sort((a, b) => {
        const left = a.lastActivityAt.getTime();
        const right = b.lastActivityAt.getTime();
        return (Number.isNaN(right) ? -Infinity : right) - (Number.isNaN(left) ? -Infinity : left);
      })
    : rows;
}

describe("mergeAgentHistoryPages", () => {
  it("returns an empty array for empty pages or pages with no agents", () => {
    expect(mergeAgentHistoryPages([], new Map())).toEqual([]);
    expect(mergeAgentHistoryPages([{ agents: [] }], new Map())).toEqual([]);
    expect(mergeAgentHistoryPages([{ agents: [] }, { agents: [] }], new Map())).toEqual([]);
  });

  it("handles a single page without sorting and preserves object identity when labels are unchanged", () => {
    const older = makeAggregatedAgent({
      id: "older",
      serverId: "s1",
      serverLabel: "Host 1",
      lastActivityMs: 100,
    });
    const newer = makeAggregatedAgent({
      id: "newer",
      serverId: "s2",
      serverLabel: "Host 2",
      lastActivityMs: 200,
    });
    const labels = new Map([
      ["s1", "Host 1"],
      ["s2", "Renamed Host 2"],
    ]);

    const merged = mergeAgentHistoryPages([{ agents: [older, newer] }], labels);
    expect(merged.map((agent) => `${agent.id}:${agent.serverLabel}`)).toEqual([
      "older:Host 1",
      "newer:Renamed Host 2",
    ]);
    expect(merged[0]).toBe(older);
    expect(merged[1]).not.toBe(newer);
    expect(merged).toEqual(baselineMergeAgentHistoryPages([{ agents: [older, newer] }], labels));
  });

  it("merges non-overlapping descending pages in linear order and reuses unchanged agent objects", () => {
    const a1 = makeAggregatedAgent({
      id: "a1",
      serverId: "s1",
      serverLabel: "Alpha",
      lastActivityMs: 500,
    });
    const a2 = makeAggregatedAgent({
      id: "a2",
      serverId: "s1",
      serverLabel: "Alpha",
      lastActivityMs: 400,
    });
    const b1 = makeAggregatedAgent({
      id: "b1",
      serverId: "s2",
      serverLabel: "Old Beta",
      lastActivityMs: 400,
    });
    const b2 = makeAggregatedAgent({
      id: "b2",
      serverId: "s2",
      serverLabel: "Old Beta",
      lastActivityMs: 200,
    });
    const c1 = makeAggregatedAgent({
      id: "c1",
      serverId: "s3",
      serverLabel: "Gamma",
      lastActivityMs: 100,
    });
    const pages = [{ agents: [a1, a2] }, { agents: [] }, { agents: [b1, b2] }, { agents: [c1] }];
    const labels = new Map([
      ["s1", "Alpha"],
      ["s2", "Beta"],
    ]);

    const merged = mergeAgentHistoryPages(pages, labels);
    expect(merged.map((agent) => `${agent.id}:${agent.serverLabel}`)).toEqual([
      "a1:Alpha",
      "a2:Alpha",
      "b1:Beta",
      "b2:Beta",
      "c1:Gamma",
    ]);
    expect(merged[0]).toBe(a1);
    expect(merged[1]).toBe(a2);
    expect(merged[2]).not.toBe(b1);
    expect(merged[3]).not.toBe(b2);
    expect(merged[4]).toBe(c1);
    expect(merged).toEqual(baselineMergeAgentHistoryPages(pages, labels));
  });

  it("merges interleaved multi-host pages for K <= 4 using linear scan with exact tie-breaking", () => {
    const pages = [
      {
        agents: [
          makeAggregatedAgent({
            id: "p0-0",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 500,
          }),
          makeAggregatedAgent({
            id: "p0-1",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 300,
          }),
          makeAggregatedAgent({
            id: "p0-2",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 100,
          }),
        ],
      },
      {
        agents: [
          makeAggregatedAgent({
            id: "p1-0",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 600,
          }),
          makeAggregatedAgent({
            id: "p1-1",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 300,
          }),
          makeAggregatedAgent({
            id: "p1-2",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 50,
          }),
        ],
      },
      {
        agents: [
          makeAggregatedAgent({
            id: "p2-0",
            serverId: "s2",
            serverLabel: "S2",
            lastActivityMs: 500,
          }),
          makeAggregatedAgent({
            id: "p2-1",
            serverId: "s2",
            serverLabel: "S2",
            lastActivityMs: 300,
          }),
        ],
      },
    ];
    const labels = new Map([["s1", "Host One"]]);

    const merged = mergeAgentHistoryPages(pages, labels);
    const baseline = baselineMergeAgentHistoryPages(pages, labels);

    expect(merged).toEqual(baseline);
    expect(merged.map((agent) => agent.id)).toEqual([
      "p1-0",
      "p0-0",
      "p2-0",
      "p0-1",
      "p1-1",
      "p2-1",
      "p0-2",
      "p1-2",
    ]);
    expect(merged[0]).not.toBe(pages[1].agents[0]);
    expect(merged[1]).toBe(pages[0].agents[0]);
  });

  it("merges interleaved multi-host pages for K > 4 using loser tree with exact tie-breaking", () => {
    const pages: { agents: AggregatedAgent[] }[] = [];
    for (let pageIndex = 0; pageIndex < 12; pageIndex += 1) {
      const agents: AggregatedAgent[] = [];
      for (let rowIndex = 0; rowIndex < 15; rowIndex += 1) {
        // Create overlapping windows and frequent timestamp ties across pages.
        const bucket = Math.floor((15 - rowIndex) / 2) * 100 + (pageIndex % 3) * 50;
        agents.push(
          makeAggregatedAgent({
            id: `p${pageIndex}-r${rowIndex}`,
            serverId: `host-${pageIndex % 4}`,
            serverLabel: `Host ${pageIndex % 4}`,
            lastActivityMs: bucket,
          }),
        );
      }
      pages.push({ agents });
    }
    const labels = new Map([
      ["host-1", "Renamed Host 1"],
      ["host-3", "Renamed Host 3"],
    ]);

    const merged = mergeAgentHistoryPages(pages, labels);
    const baseline = baselineMergeAgentHistoryPages(pages, labels);

    expect(merged).toEqual(baseline);
  });

  it("handles NaN timestamps consistently with compareLatestActivity across both linear and heap merges", () => {
    const buildPages = (count: number) =>
      Array.from({ length: count }, (_, pageIndex) => ({
        agents: [
          makeAggregatedAgent({
            id: `p${pageIndex}-valid-hi`,
            lastActivityMs: 1000 - pageIndex * 10,
          }),
          makeAggregatedAgent({
            id: `p${pageIndex}-valid-lo`,
            lastActivityMs: 500 + pageIndex * 5,
          }),
          makeAggregatedAgent({ id: `p${pageIndex}-nan-1`, lastActivityMs: Number.NaN }),
          makeAggregatedAgent({ id: `p${pageIndex}-nan-2`, lastActivityMs: Number.NaN }),
        ],
      }));

    const smallPages = buildPages(3);
    expect(mergeAgentHistoryPages(smallPages, new Map())).toEqual(
      baselineMergeAgentHistoryPages(smallPages, new Map()),
    );

    const largePages = buildPages(7);
    expect(mergeAgentHistoryPages(largePages, new Map())).toEqual(
      baselineMergeAgentHistoryPages(largePages, new Map()),
    );
  });

  it("falls back to stable sort when any page is internally unsorted", () => {
    const labels = new Map([["s1", "Renamed 1"]]);

    // Case 1: non-overlapping boundaries, but page 1 is internally unsorted.
    const nonOverlappingUnsorted = [
      {
        agents: [
          makeAggregatedAgent({
            id: "p0-0",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 500,
          }),
          makeAggregatedAgent({
            id: "p0-1",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 400,
          }),
        ],
      },
      {
        agents: [
          makeAggregatedAgent({
            id: "p1-0",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 100,
          }),
          makeAggregatedAgent({
            id: "p1-1",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 300,
          }),
          makeAggregatedAgent({
            id: "p1-2",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 300,
          }),
        ],
      },
    ];
    expect(mergeAgentHistoryPages(nonOverlappingUnsorted, labels)).toEqual(
      baselineMergeAgentHistoryPages(nonOverlappingUnsorted, labels),
    );

    // Case 2: overlapping boundaries AND an internally unsorted page.
    const overlappingUnsorted = [
      {
        agents: [
          makeAggregatedAgent({
            id: "p0-0",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 200,
          }),
          makeAggregatedAgent({
            id: "p0-1",
            serverId: "s0",
            serverLabel: "S0",
            lastActivityMs: 100,
          }),
        ],
      },
      {
        agents: [
          makeAggregatedAgent({
            id: "p1-0",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 400,
          }),
          makeAggregatedAgent({
            id: "p1-1",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 150,
          }),
          makeAggregatedAgent({
            id: "p1-2",
            serverId: "s1",
            serverLabel: "S1",
            lastActivityMs: 250,
          }),
        ],
      },
    ];
    expect(mergeAgentHistoryPages(overlappingUnsorted, labels)).toEqual(
      baselineMergeAgentHistoryPages(overlappingUnsorted, labels),
    );

    // Case 3: multiple pages where only one is non-empty and unsorted.
    const singleNonEmptyUnsorted = [
      { agents: [] },
      {
        agents: [
          makeAggregatedAgent({ id: "a", lastActivityMs: 100 }),
          makeAggregatedAgent({ id: "b", lastActivityMs: 300 }),
        ],
      },
    ];
    expect(mergeAgentHistoryPages(singleNonEmptyUnsorted, labels)).toEqual(
      baselineMergeAgentHistoryPages(singleNonEmptyUnsorted, labels),
    );
  });

  it("matches baseline across deterministic mixed workloads with empty pages, ties, and relabeling", () => {
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const labels = new Map([
      ["s0", "MacBook"],
      ["s2", "Linux Box"],
    ]);

    for (const pageCount of [2, 4, 5, 16]) {
      const pages: { agents: AggregatedAgent[] }[] = [];
      for (let p = 0; p < pageCount; p += 1) {
        if (p % 5 === 3) {
          pages.push({ agents: [] });
          continue;
        }
        let ts = 10_000 + Math.floor(nextRand() * 2000);
        const agents: AggregatedAgent[] = [];
        const len = 5 + Math.floor(nextRand() * 15);
        for (let i = 0; i < len; i += 1) {
          // Occasional ties (delta === 0)
          ts -= Math.floor(nextRand() * 4) * 10;
          const hostIndex = (p + i) % 4;
          agents.push(
            makeAggregatedAgent({
              id: `k${pageCount}-p${p}-i${i}`,
              serverId: `s${hostIndex}`,
              serverLabel: `Old ${hostIndex}`,
              lastActivityMs: ts,
            }),
          );
        }
        pages.push({ agents });
      }

      const merged = mergeAgentHistoryPages(pages, labels);
      const baseline = baselineMergeAgentHistoryPages(pages, labels);
      expect(merged).toEqual(baseline);
    }
  });
});
