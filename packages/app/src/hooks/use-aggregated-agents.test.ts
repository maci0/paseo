import equal from "fast-deep-equal";
import { describe, expect, it } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  aggregateAgents,
  createAggregatedAgentsCache,
  type AggregatedAgent,
  type AggregatedAgentHost,
} from "./use-aggregated-agents";

const IDLE_TURN: Agent["turn"] = {
  phase: "idle",
  cancellationRequestId: null,
};

const OPEN_TURN: Agent["turn"] = {
  phase: "open",
  turnId: null,
  startedAt: null,
  cancellationRequestId: null,
};

function makeAgent(overrides: Partial<Agent> & { id: string; serverId: string }): Agent {
  const createdAt = overrides.createdAt ?? new Date(1_700_000_000_000);
  const lastActivityAt = overrides.lastActivityAt ?? createdAt;
  return {
    provider: "codex",
    status: "idle",
    turn: IDLE_TURN,
    createdAt,
    updatedAt: lastActivityAt,
    lastUserMessageAt: null,
    lastActivityAt,
    capabilities: {
      supportsStreaming: true,
      supportsPersistence: true,
      supportsModes: false,
      supportsThinking: false,
      supportsPermissions: true,
      supportsInterrupt: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: `Agent ${overrides.id}`,
    cwd: `/repo/${overrides.id}`,
    model: "gpt-5",
    parentAgentId: null,
    labels: { env: "dev" },
    ...overrides,
  } as Agent;
}

/** Exact pre-optimization baseline implementation for equivalence verification. */
function createBaselineAggregator() {
  let prevAgents = new Map<string, AggregatedAgent>();
  let prevSorted: AggregatedAgent[] = [];

  return (input: {
    sessionAgents: Record<string, Map<string, Agent> | undefined>;
    daemons: readonly AggregatedAgentHost[];
    includeArchived: boolean;
  }): AggregatedAgent[] => {
    const allAgents: AggregatedAgent[] = [];
    const serverLabelById = new Map(
      input.daemons.map((daemon) => [daemon.serverId, daemon.label] as const),
    );

    for (const [serverId, agents] of Object.entries(input.sessionAgents)) {
      if (!agents || agents.size === 0) {
        continue;
      }
      const serverLabel = serverLabelById.get(serverId) ?? serverId;
      for (const agent of agents.values()) {
        if (agent.background || (!input.includeArchived && agent.archivedAt)) {
          continue;
        }
        const nextAgent: AggregatedAgent = {
          id: agent.id,
          serverId,
          serverLabel,
          title: agent.title ?? null,
          status: agent.status,
          backgroundWork: agent.backgroundWork,
          turn: agent.turn,
          lastActivityAt: agent.lastActivityAt,
          cwd: agent.cwd,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          pendingPermissionCount: agent.pendingPermissions.length,
          requiresAttention: agent.requiresAttention,
          attentionReason: agent.attentionReason,
          attentionTimestamp: agent.attentionTimestamp,
          archivedAt: agent.archivedAt,
          createdAt: agent.createdAt,
          labels: agent.labels,
          projectPlacement: agent.projectPlacement,
        };
        const cacheKey = `${serverId}:${agent.id}`;
        const prev = prevAgents.get(cacheKey);
        allAgents.push(prev !== undefined && equal(prev, nextAgent) ? prev : nextAgent);
      }
    }

    allAgents.sort((left, right) => {
      const leftRunning = left.turn.phase === "open";
      const rightRunning = right.turn.phase === "open";
      if (leftRunning && !rightRunning) {
        return -1;
      }
      if (!leftRunning && rightRunning) {
        return 1;
      }
      const leftTime = left.lastActivityAt.getTime();
      const rightTime = right.lastActivityAt.getTime();
      return rightTime - leftTime;
    });

    const nextCache = new Map<string, AggregatedAgent>();
    for (const agent of allAgents) {
      nextCache.set(`${agent.serverId}:${agent.id}`, agent);
    }
    prevAgents = nextCache;

    const stableAgents =
      allAgents.length === prevSorted.length &&
      allAgents.every((agent, i) => agent === prevSorted[i])
        ? prevSorted
        : allAgents;
    prevSorted = stableAgents;
    return stableAgents;
  };
}

describe("aggregateAgents", () => {
  it("aggregates agents across multiple hosts, filters background/archived, and resolves labels", () => {
    const cache = createAggregatedAgentsCache();
    const hostA = new Map<string, Agent>([
      [
        "a1",
        makeAgent({
          id: "a1",
          serverId: "host-a",
          lastActivityAt: new Date(1000),
        }),
      ],
      [
        "a2",
        makeAgent({
          id: "a2",
          serverId: "host-a",
          background: true,
          lastActivityAt: new Date(9000),
        }),
      ],
      [
        "a3",
        makeAgent({
          id: "a3",
          serverId: "host-a",
          archivedAt: new Date(2000),
          lastActivityAt: new Date(5000),
        }),
      ],
    ]);
    const hostB = new Map<string, Agent>([
      [
        "b1",
        makeAgent({
          id: "b1",
          serverId: "host-b",
          turn: OPEN_TURN,
          lastActivityAt: new Date(500),
        }),
      ],
    ]);

    const daemons: AggregatedAgentHost[] = [{ serverId: "host-a", label: "Mac Studio" }];

    const excluded = aggregateAgents(
      {
        sessionAgents: { "host-a": hostA, "host-b": hostB, "host-empty": new Map() },
        daemons,
        includeArchived: false,
      },
      cache,
    );

    expect(excluded.map((a) => `${a.serverId}:${a.id}:${a.serverLabel}`)).toEqual([
      "host-b:b1:host-b",
      "host-a:a1:Mac Studio",
    ]);

    const included = aggregateAgents(
      {
        sessionAgents: { "host-a": hostA, "host-b": hostB },
        daemons,
        includeArchived: true,
      },
      cache,
    );

    expect(included.map((a) => `${a.serverId}:${a.id}`)).toEqual([
      "host-b:b1",
      "host-a:a3",
      "host-a:a1",
    ]);
  });

  it("sorts open turns before closed turns and by lastActivityAt descending with stable tie-breaking", () => {
    const cache = createAggregatedAgentsCache();
    const host1 = new Map<string, Agent>([
      ["c1", makeAgent({ id: "c1", serverId: "h1", lastActivityAt: new Date(3000) })],
      ["c2", makeAgent({ id: "c2", serverId: "h1", lastActivityAt: new Date(3000) })],
      [
        "o1",
        makeAgent({
          id: "o1",
          serverId: "h1",
          turn: OPEN_TURN,
          lastActivityAt: new Date(1000),
        }),
      ],
    ]);
    const host2 = new Map<string, Agent>([
      ["c3", makeAgent({ id: "c3", serverId: "h2", lastActivityAt: new Date(3000) })],
      [
        "o2",
        makeAgent({
          id: "o2",
          serverId: "h2",
          turn: OPEN_TURN,
          lastActivityAt: new Date(1000),
        }),
      ],
      [
        "o3",
        makeAgent({
          id: "o3",
          serverId: "h2",
          turn: OPEN_TURN,
          lastActivityAt: new Date(2000),
        }),
      ],
    ]);

    const result = aggregateAgents(
      {
        sessionAgents: { h1: host1, h2: host2 },
        daemons: [
          { serverId: "h1", label: "H1" },
          { serverId: "h2", label: "H2" },
        ],
        includeArchived: false,
      },
      cache,
    );

    expect(result.map((a) => `${a.serverId}:${a.id}`)).toEqual([
      "h2:o3",
      "h1:o1",
      "h2:o2",
      "h1:c1",
      "h1:c2",
      "h2:c3",
    ]);
  });

  it("preserves exact array and object references when nothing changes or only unprojected fields change", () => {
    const cache = createAggregatedAgentsCache();
    const a1 = makeAgent({ id: "a1", serverId: "h1", lastActivityAt: new Date(2000) });
    const b1 = makeAgent({ id: "b1", serverId: "h2", lastActivityAt: new Date(1000) });
    const host1 = new Map<string, Agent>([["a1", a1]]);
    const host2 = new Map<string, Agent>([["b1", b1]]);
    const daemons: AggregatedAgentHost[] = [
      { serverId: "h1", label: "Host 1" },
      { serverId: "h2", label: "Host 2" },
    ];

    const first = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons, includeArchived: false },
      cache,
    );

    // Exact same Map references -> O(H) fast bail
    const second = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons: [...daemons], includeArchived: false },
      cache,
    );
    expect(second).toBe(first);

    // New Map + new Agent reference where only an unprojected field (updatedAt) changed
    const a1Clone: Agent = { ...a1, updatedAt: new Date(9999) };
    const host1Next = new Map<string, Agent>([["a1", a1Clone]]);
    const third = aggregateAgents(
      { sessionAgents: { h1: host1Next, h2: host2 }, daemons, includeArchived: false },
      cache,
    );
    expect(third).toBe(first);
    expect(third[0]).toBe(first[0]);
    expect(third[1]).toBe(first[1]);
  });

  it("preserves unchanged AggregatedAgent references on single-agent updates across all movement directions", () => {
    const cache = createAggregatedAgentsCache();
    const a1 = makeAgent({ id: "a1", serverId: "h1", lastActivityAt: new Date(5000) });
    const a2 = makeAgent({ id: "a2", serverId: "h1", lastActivityAt: new Date(3000) });
    const a3 = makeAgent({ id: "a3", serverId: "h1", lastActivityAt: new Date(1000) });
    const b1 = makeAgent({ id: "b1", serverId: "h2", lastActivityAt: new Date(4000) });
    const b2 = makeAgent({ id: "b2", serverId: "h2", lastActivityAt: new Date(2000) });

    let host1 = new Map<string, Agent>([
      ["a1", a1],
      ["a2", a2],
      ["a3", a3],
    ]);
    const host2 = new Map<string, Agent>([
      ["b1", b1],
      ["b2", b2],
    ]);
    const daemons: AggregatedAgentHost[] = [
      { serverId: "h1", label: "H1" },
      { serverId: "h2", label: "H2" },
    ];

    const r0 = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons, includeArchived: false },
      cache,
    );
    expect(r0.map((a) => a.id)).toEqual(["a1", "b1", "a2", "b2", "a3"]);

    // 1. Update title only (sort position unchanged)
    host1 = new Map(host1);
    host1.set("a2", { ...a2, title: "Updated a2" });
    const r1 = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons, includeArchived: false },
      cache,
    );
    expect(r1).not.toBe(r0);
    expect(r1.map((a) => a.id)).toEqual(["a1", "b1", "a2", "b2", "a3"]);
    expect(r1[0]).toBe(r0[0]);
    expect(r1[1]).toBe(r0[1]);
    expect(r1[2]).not.toBe(r0[2]);
    expect(r1[2].title).toBe("Updated a2");
    expect(r1[3]).toBe(r0[3]);
    expect(r1[4]).toBe(r0[4]);

    // 2. Move earlier (a3 becomes open -> jumps to index 0)
    host1 = new Map(host1);
    host1.set("a3", { ...a3, turn: OPEN_TURN });
    const r2 = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons, includeArchived: false },
      cache,
    );
    expect(r2.map((a) => a.id)).toEqual(["a3", "a1", "b1", "a2", "b2"]);
    expect(r2[0]).not.toBe(r1[4]);
    expect(r2[1]).toBe(r1[0]);
    expect(r2[2]).toBe(r1[1]);
    expect(r2[3]).toBe(r1[2]);
    expect(r2[4]).toBe(r1[3]);

    // 3. Move later (a1 gets older timestamp -> moves to end)
    host1 = new Map(host1);
    host1.set("a1", { ...a1, lastActivityAt: new Date(500) });
    const r3 = aggregateAgents(
      { sessionAgents: { h1: host1, h2: host2 }, daemons, includeArchived: false },
      cache,
    );
    expect(r3.map((a) => a.id)).toEqual(["a3", "b1", "a2", "b2", "a1"]);
    expect(r3[0]).toBe(r2[0]);
    expect(r3[1]).toBe(r2[2]);
    expect(r3[2]).toBe(r2[3]);
    expect(r3[3]).toBe(r2[4]);
    expect(r3[4]).not.toBe(r2[1]);
  });

  it("invalidates only the renamed host on serverLabel change while preserving other hosts' references", () => {
    const cache = createAggregatedAgentsCache();
    const host1 = new Map<string, Agent>([
      ["a1", makeAgent({ id: "a1", serverId: "h1", lastActivityAt: new Date(2000) })],
    ]);
    const host2 = new Map<string, Agent>([
      ["b1", makeAgent({ id: "b1", serverId: "h2", lastActivityAt: new Date(1000) })],
    ]);

    const r0 = aggregateAgents(
      {
        sessionAgents: { h1: host1, h2: host2 },
        daemons: [
          { serverId: "h1", label: "Old Label" },
          { serverId: "h2", label: "Host Two" },
        ],
        includeArchived: false,
      },
      cache,
    );

    const r1 = aggregateAgents(
      {
        sessionAgents: { h1: host1, h2: host2 },
        daemons: [
          { serverId: "h1", label: "New Label" },
          { serverId: "h2", label: "Host Two" },
        ],
        includeArchived: false,
      },
      cache,
    );

    expect(r1).not.toBe(r0);
    expect(r1[0]).not.toBe(r0[0]);
    expect(r1[0].serverLabel).toBe("New Label");
    expect(r1[1]).toBe(r0[1]);
    expect(r1[1].serverLabel).toBe("Host Two");
  });

  it("matches baseline identically across a multi-tick sequence of mixed mutations", () => {
    const cache = createAggregatedAgentsCache();
    const baseline = createBaselineAggregator();

    const hostIds = ["h0", "h1", "h2", "h3"];
    let daemons: AggregatedAgentHost[] = hostIds.map((id, idx) => ({
      serverId: id,
      label: `Host ${idx}`,
    }));

    const sessionAgents: Record<string, Map<string, Agent>> = {};
    for (let h = 0; h < hostIds.length; h++) {
      const map = new Map<string, Agent>();
      for (let i = 0; i < 20; i++) {
        const id = `agent-${h}-${i}`;
        map.set(
          id,
          makeAgent({
            id,
            serverId: hostIds[h],
            turn: i % 5 === 0 ? OPEN_TURN : IDLE_TURN,
            // Include deliberate timestamp ties across and within hosts
            lastActivityAt: new Date(1_700_000_000_000 + (i % 7) * 1000),
            archivedAt: i === 19 ? new Date(1_700_000_000_000) : null,
            background: i === 18,
          }),
        );
      }
      sessionAgents[hostIds[h]] = map;
    }

    const assertTick = (includeArchived = false) => {
      const input = {
        sessionAgents: { ...sessionAgents },
        daemons,
        includeArchived,
      };
      const expected = baseline(input);
      const actual = aggregateAgents(input, cache);
      expect(actual).toEqual(expected);
      expect(actual.map((a) => `${a.serverId}:${a.id}`)).toEqual(
        expected.map((a) => `${a.serverId}:${a.id}`),
      );
      return actual;
    };

    // Tick 0: initial load
    let prev = assertTick();

    // Tick 1: no-op
    let next = assertTick();
    expect(next).toBe(prev);
    prev = next;

    // Tick 2: single agent timestamp bump (ties with another agent)
    {
      const map = new Map(sessionAgents.h1);
      const target = map.get("agent-1-3")!;
      map.set("agent-1-3", { ...target, lastActivityAt: new Date(1_700_000_005_000) });
      sessionAgents.h1 = map;
      next = assertTick();
      expect(next).not.toBe(prev);
      prev = next;
    }

    // Tick 3: toggle open -> idle
    {
      const map = new Map(sessionAgents.h0);
      const target = map.get("agent-0-5")!;
      map.set("agent-0-5", { ...target, turn: IDLE_TURN });
      sessionAgents.h0 = map;
      prev = assertTick();
    }

    // Tick 4: add a new agent
    {
      const map = new Map(sessionAgents.h2);
      map.set(
        "agent-2-new",
        makeAgent({
          id: "agent-2-new",
          serverId: "h2",
          turn: OPEN_TURN,
          lastActivityAt: new Date(1_700_000_010_000),
        }),
      );
      sessionAgents.h2 = map;
      prev = assertTick();
    }

    // Tick 5: delete an agent
    {
      const map = new Map(sessionAgents.h3);
      map.delete("agent-3-0");
      sessionAgents.h3 = map;
      prev = assertTick();
    }

    // Tick 6: rename a host label
    {
      daemons = daemons.map((d) => ({
        serverId: d.serverId,
        label: d.serverId === "h2" ? "Renamed H2" : d.label,
      }));
      prev = assertTick();
    }

    // Tick 7: toggle includeArchived
    {
      prev = assertTick(true);
      prev = assertTick(false);
    }

    // Tick 8: invalid Date timestamp fallback
    {
      const map = new Map(sessionAgents.h0);
      const target = map.get("agent-0-1")!;
      map.set("agent-0-1", { ...target, lastActivityAt: new Date(Number.NaN) });
      sessionAgents.h0 = map;
      prev = assertTick();
    }
  });
});
