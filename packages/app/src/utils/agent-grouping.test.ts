import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveDateGroup,
  deriveProjectDisplayName,
  deriveProjectKey,
  deriveProjectName,
  deriveRemoteProjectKey,
  groupAgents,
  type DateGroup,
  type GroupedAgents,
  type ProjectGroup,
} from "./agent-grouping";
import { isSidebarActiveAgent } from "./sidebar-agent-state";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";

function makeAgent(overrides: Partial<AggregatedAgent> = {}): AggregatedAgent {
  const now = new Date();
  return {
    id: overrides.id ?? "a1",
    serverId: overrides.serverId ?? "s1",
    serverLabel: (overrides as { serverLabel?: string }).serverLabel ?? "server",
    title: overrides.title ?? null,
    status: overrides.status ?? ("running" as AggregatedAgent["status"]),
    backgroundWork: overrides.backgroundWork,
    turn:
      overrides.turn ??
      ({
        phase: "open",
        turnId: null,
        startedAt: null,
        cancellationRequestId: null,
      } as const),
    lastActivityAt: overrides.lastActivityAt ?? now,
    archivedAt: overrides.archivedAt ?? null,
    cwd: overrides.cwd ?? "/tmp/repo",
    provider: overrides.provider ?? ("openai" as AggregatedAgent["provider"]),
    requiresAttention: overrides.requiresAttention ?? false,
    attentionReason: overrides.attentionReason ?? null,
    attentionTimestamp: overrides.attentionTimestamp ?? null,
  } as AggregatedAgent;
}

function makeIdleAgent(overrides: Partial<AggregatedAgent> = {}): AggregatedAgent {
  return makeAgent({
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    ...overrides,
  });
}

describe("deriveRemoteProjectKey", () => {
  it("normalizes GitHub SSH and HTTPS to the same key", () => {
    const ssh = "git@github.com:owner/repo.git";
    const https = "https://github.com/owner/repo";
    expect(deriveRemoteProjectKey(ssh)).toBe("remote:github.com/owner/repo");
    expect(deriveRemoteProjectKey(https)).toBe("remote:github.com/owner/repo");
  });

  it("includes host for non-GitHub remotes", () => {
    const gitlab = "git@gitlab.example.com:group/repo.git";
    expect(deriveRemoteProjectKey(gitlab)).toBe("remote:gitlab.example.com/group/repo");
  });
});

describe("deriveProjectDisplayName", () => {
  it("shows owner/repo for GitHub remote keys", () => {
    expect(
      deriveProjectDisplayName({
        projectKey: "remote:github.com/getpaseo/paseo",
        projectName: "paseo",
      }),
    ).toBe("getpaseo/paseo");
  });

  it("shows remote path for non-GitHub remote keys", () => {
    expect(
      deriveProjectDisplayName({
        projectKey: "remote:gitlab.example.com/group/repo",
        projectName: "repo",
      }),
    ).toBe("group/repo");
  });

  it("falls back to projectName for local keys", () => {
    expect(
      deriveProjectDisplayName({
        projectKey: "/Users/me/dev/paseo",
        projectName: "paseo",
      }),
    ).toBe("paseo");
  });
});

describe("deriveDateGroup", () => {
  it("classifies exact calendar day boundaries", () => {
    // Fixed local noon on 2026-06-15 to avoid DST transitions
    const now = new Date(2026, 5, 15, 12, 0, 0, 0);

    expect(deriveDateGroup(new Date(2026, 5, 16, 1, 0, 0, 0), now)).toBe("Recent");
    expect(deriveDateGroup(new Date(2026, 5, 15, 23, 59, 59, 999), now)).toBe("Recent");
    expect(deriveDateGroup(new Date(2026, 5, 15, 0, 0, 0, 0), now)).toBe("Recent");

    expect(deriveDateGroup(new Date(2026, 5, 14, 23, 59, 59, 999), now)).toBe("Yesterday");
    expect(deriveDateGroup(new Date(2026, 5, 14, 0, 0, 0, 0), now)).toBe("Yesterday");

    expect(deriveDateGroup(new Date(2026, 5, 13, 23, 59, 59, 999), now)).toBe("This week");
    expect(deriveDateGroup(new Date(2026, 5, 8, 0, 0, 0, 0), now)).toBe("This week");

    expect(deriveDateGroup(new Date(2026, 5, 7, 23, 59, 59, 999), now)).toBe("This month");
    expect(deriveDateGroup(new Date(2026, 4, 16, 0, 0, 0, 0), now)).toBe("This month");

    expect(deriveDateGroup(new Date(2026, 4, 15, 23, 59, 59, 999), now)).toBe("Older");
    expect(deriveDateGroup(new Date(2020, 0, 1, 0, 0, 0, 0), now)).toBe("Older");
    expect(deriveDateGroup(new Date(Number.NaN), now)).toBe("Older");
  });
});

describe("groupAgents", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns empty groups for empty input", () => {
    expect(groupAgents([])).toEqual({ activeGroups: [], inactiveGroups: [] });
  });

  it("keeps an idle agent with long-running background work in the active group", () => {
    const agent = makeIdleAgent({
      lastActivityAt: new Date("2020-01-01T00:00:00.000Z"),
      backgroundWork: { count: 1 },
    });
    expect(
      groupAgents([agent])
        .activeGroups.flatMap((group) => group.agents)
        .map((item) => item.id),
    ).toEqual([agent.id]);
  });

  it("uses turn liveness instead of protocol status for active grouping", () => {
    const old = new Date("2020-01-01T00:00:00.000Z");
    const open = makeAgent({ id: "open", status: "idle", lastActivityAt: old });
    const idle = makeAgent({
      id: "idle",
      status: "running",
      lastActivityAt: old,
      turn: { phase: "idle", cancellationRequestId: null },
    });

    const grouped = groupAgents([open, idle]);

    const activeIds = grouped.activeGroups
      .flatMap((group) => group.agents)
      .map((agent) => agent.id);
    const inactiveIds = grouped.inactiveGroups
      .flatMap((group) => group.agents)
      .map((agent) => agent.id);
    expect(activeIds).toEqual(["open"]);
    expect(inactiveIds).toEqual(["idle"]);
  });

  it("groups active agents by remote URL when available", () => {
    const agents = [
      makeAgent({ id: "a1", cwd: "/Users/me/dev/paseo" }),
      makeAgent({ id: "a2", cwd: "/Users/me/dev/paseo-fix/worktree" }),
    ];

    const { activeGroups } = groupAgents(agents, {
      getRemoteUrl: () => "git@github.com:getpaseo/paseo.git",
    });

    expect(activeGroups).toHaveLength(1);
    expect(activeGroups[0]?.agents.map((a) => a.id).sort()).toEqual(["a1", "a2"]);
  });

  it("falls back to cwd grouping when remote URL is unavailable", () => {
    const agents = [
      makeAgent({ id: "a1", cwd: "/Users/me/dev/paseo" }),
      makeAgent({ id: "a2", cwd: "/Users/me/dev/paseo-fix/worktree" }),
    ];

    const { activeGroups } = groupAgents(agents, {
      getRemoteUrl: () => null,
    });

    expect(activeGroups).toHaveLength(2);
  });

  it("caps recently active agents per project at 5 while preserving all truly active agents and totalCount", () => {
    const now = new Date(2026, 5, 15, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const cwd = "/repo/alpha";
    const agents: AggregatedAgent[] = [
      // 7 recently active (idle, within 2-day grace) in unsorted order
      makeIdleAgent({ id: "r1", cwd, lastActivityAt: new Date(now.getTime() - 70_000) }),
      makeIdleAgent({ id: "r2", cwd, lastActivityAt: new Date(now.getTime() - 20_000) }),
      makeIdleAgent({ id: "r3", cwd, lastActivityAt: new Date(now.getTime() - 60_000) }),
      makeIdleAgent({ id: "r4", cwd, lastActivityAt: new Date(now.getTime() - 10_000) }),
      makeIdleAgent({ id: "r5", cwd, lastActivityAt: new Date(now.getTime() - 50_000) }),
      makeIdleAgent({ id: "r6", cwd, lastActivityAt: new Date(now.getTime() - 30_000) }),
      makeIdleAgent({ id: "r7", cwd, lastActivityAt: new Date(now.getTime() - 40_000) }),
      // 2 truly active agents
      makeAgent({ id: "a1", cwd, lastActivityAt: new Date(now.getTime() - 25_000) }),
      makeAgent({ id: "a2", cwd, lastActivityAt: new Date(now.getTime() - 80_000) }),
    ];

    const { activeGroups, inactiveGroups } = groupAgents(agents);
    expect(inactiveGroups).toHaveLength(0);
    expect(activeGroups).toHaveLength(1);

    const group = activeGroups[0]!;
    expect(group.activeCount).toBe(2);
    expect(group.totalCount).toBe(9);
    // Top 5 recent: r4(-10s), r2(-20s), r6(-30s), r7(-40s), r5(-50s) merged with a1(-25s), a2(-80s)
    expect(group.agents.map((a) => a.id)).toEqual(["r4", "r2", "a1", "r6", "r7", "r5", "a2"]);
  });

  it("preserves stable tie-breaking in two-pointer merge and bounded top-5 selection", () => {
    const now = new Date(2026, 5, 15, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const cwd = "/repo/ties";
    const tHigh = new Date(now.getTime() - 10_000);
    const tMid = new Date(now.getTime() - 20_000);
    const tLow = new Date(now.getTime() - 30_000);

    const agents: AggregatedAgent[] = [
      // Interleave recently active and truly active with identical timestamps
      makeIdleAgent({ id: "r-mid-1", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-high-1", cwd, lastActivityAt: tHigh }),
      makeAgent({ id: "a-mid-1", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-mid-2", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-mid-3", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-mid-4", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-mid-5", cwd, lastActivityAt: tMid }),
      makeIdleAgent({ id: "r-low-1", cwd, lastActivityAt: tLow }),
      makeAgent({ id: "a-high-1", cwd, lastActivityAt: tHigh }),
      makeAgent({ id: "a-mid-2", cwd, lastActivityAt: tMid }),
    ];

    const { activeGroups } = groupAgents(agents);
    expect(activeGroups).toHaveLength(1);
    const group = activeGroups[0]!;
    expect(group.activeCount).toBe(3);
    expect(group.totalCount).toBe(10);
    // Top 5 recent by stable order: r-high-1, r-mid-1, r-mid-2, r-mid-3, r-mid-4
    // Merged with trulyActive [a-high-1, a-mid-1, a-mid-2] where trulyActive wins timestamp ties:
    expect(group.agents.map((a) => a.id)).toEqual([
      "a-high-1",
      "r-high-1",
      "a-mid-1",
      "a-mid-2",
      "r-mid-1",
      "r-mid-2",
      "r-mid-3",
      "r-mid-4",
    ]);
  });

  it("buckets inactive and archived agents into canonical date groups sorted descending", () => {
    const now = new Date(2026, 5, 15, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const agents: AggregatedAgent[] = [
      makeIdleAgent({
        id: "archived-today-older",
        archivedAt: now,
        lastActivityAt: new Date(2026, 5, 15, 8, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "archived-today-newer",
        archivedAt: now,
        lastActivityAt: new Date(2026, 5, 15, 10, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "archived-yesterday",
        archivedAt: now,
        lastActivityAt: new Date(2026, 5, 14, 15, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "this-week-1",
        lastActivityAt: new Date(2026, 5, 10, 12, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "this-week-2",
        lastActivityAt: new Date(2026, 5, 12, 12, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "this-month",
        lastActivityAt: new Date(2026, 5, 1, 12, 0, 0, 0),
      }),
      makeIdleAgent({
        id: "older",
        lastActivityAt: new Date(2026, 3, 1, 12, 0, 0, 0),
      }),
    ];

    const { activeGroups, inactiveGroups } = groupAgents(agents);
    expect(activeGroups).toHaveLength(0);
    const summarized = inactiveGroups.map((group) => {
      const ids: string[] = [];
      for (const agent of group.agents) {
        ids.push(agent.id);
      }
      return { label: group.label, ids };
    });
    expect(summarized).toEqual([
      { label: "Recent", ids: ["archived-today-newer", "archived-today-older"] },
      { label: "Yesterday", ids: ["archived-yesterday"] },
      { label: "This week", ids: ["this-week-2", "this-week-1"] },
      { label: "This month", ids: ["this-month"] },
      { label: "Older", ids: ["older"] },
    ]);
  });

  it("matches baseline groupAgents output exactly across mixed projects, caps, ties, and date buckets", () => {
    const now = new Date(2026, 5, 15, 12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);

    const ACTIVE_GRACE_PERIOD_MS = 2 * 24 * 60 * 60 * 1000;
    const MAX_INACTIVE_PER_PROJECT = 5;

    function baselineDeriveDateGroup(lastActivityAt: Date): string {
      const current = new Date();
      const today = new Date(current.getFullYear(), current.getMonth(), current.getDate());
      const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
      const activityDate = new Date(
        lastActivityAt.getFullYear(),
        lastActivityAt.getMonth(),
        lastActivityAt.getDate(),
      );
      if (activityDate.getTime() >= today.getTime()) return "Recent";
      if (activityDate.getTime() >= yesterday.getTime()) return "Yesterday";
      const diffDays = Math.floor(
        (today.getTime() - activityDate.getTime()) / (1000 * 60 * 60 * 24),
      );
      if (diffDays <= 7) return "This week";
      if (diffDays <= 30) return "This month";
      return "Older";
    }

    function baselineGroupAgents(
      input: AggregatedAgent[],
      getRemoteUrl?: (agent: AggregatedAgent) => string | null,
    ): GroupedAgents {
      const nowMs = Date.now();
      const getActivityStatus = (agent: AggregatedAgent): AggregatedAgent["status"] => {
        if (agent.turn.phase === "open") return "running";
        return agent.status === "running" ? "idle" : agent.status;
      };
      const isTrulyActive = (agent: AggregatedAgent) =>
        isSidebarActiveAgent({
          status: getActivityStatus(agent),
          backgroundWork: agent.backgroundWork,
          requiresAttention: agent.requiresAttention,
          attentionReason: agent.attentionReason,
          pendingPermissionCount: agent.pendingPermissionCount,
        });
      const byDesc = (a: AggregatedAgent, b: AggregatedAgent) =>
        b.lastActivityAt.getTime() - a.lastActivityAt.getTime();

      const activeAgents: AggregatedAgent[] = [];
      const inactiveAgents: AggregatedAgent[] = [];
      for (const agent of input) {
        if (agent.archivedAt) {
          inactiveAgents.push(agent);
          continue;
        }
        const isRecent = nowMs - agent.lastActivityAt.getTime() < ACTIVE_GRACE_PERIOD_MS;
        if (isTrulyActive(agent) || isRecent) {
          activeAgents.push(agent);
        } else {
          inactiveAgents.push(agent);
        }
      }

      const projectMap = new Map<
        string,
        { trulyActive: AggregatedAgent[]; recentlyActive: AggregatedAgent[] }
      >();
      for (const agent of activeAgents) {
        const remoteKey = deriveRemoteProjectKey(getRemoteUrl?.(agent) ?? null);
        const projectKey = remoteKey ?? deriveProjectKey(agent.cwd);
        const existing = projectMap.get(projectKey) || { trulyActive: [], recentlyActive: [] };
        if (isTrulyActive(agent)) {
          existing.trulyActive.push(agent);
        } else {
          existing.recentlyActive.push(agent);
        }
        projectMap.set(projectKey, existing);
      }

      const activeGroups: ProjectGroup[] = [];
      for (const [projectKey, { trulyActive, recentlyActive }] of projectMap) {
        trulyActive.sort(byDesc);
        recentlyActive.sort(byDesc);
        const limited = recentlyActive.slice(0, MAX_INACTIVE_PER_PROJECT);
        const combined = [...trulyActive, ...limited];
        combined.sort(byDesc);
        activeGroups.push({
          projectKey,
          projectName: deriveProjectName(projectKey),
          agents: combined,
          activeCount: trulyActive.length,
          totalCount: trulyActive.length + recentlyActive.length,
        });
      }
      activeGroups.sort(
        (a, b) =>
          (b.agents[0]?.lastActivityAt.getTime() ?? 0) -
          (a.agents[0]?.lastActivityAt.getTime() ?? 0),
      );

      const dateMap = new Map<string, AggregatedAgent[]>();
      for (const agent of inactiveAgents) {
        const label = baselineDeriveDateGroup(agent.lastActivityAt);
        const list = dateMap.get(label) || [];
        list.push(agent);
        dateMap.set(label, list);
      }
      const inactiveGroups: DateGroup[] = [];
      for (const label of ["Recent", "Yesterday", "This week", "This month", "Older"]) {
        const list = dateMap.get(label);
        if (list && list.length > 0) {
          list.sort(byDesc);
          inactiveGroups.push({ label, agents: list });
        }
      }
      return { activeGroups, inactiveGroups };
    }

    let seed = 42;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const HOUR = 60 * 60 * 1000;
    const DAY = 24 * HOUR;
    const agents: AggregatedAgent[] = [];
    for (let i = 0; i < 400; i++) {
      const r = nextRand();
      const proj = r % 12;
      const cwd =
        r % 3 === 0
          ? `/Users/dev/proj-${proj}/.paseo/worktrees/wt-${r % 4}`
          : `/Users/dev/proj-${proj}`;
      const kind = (r >>> 8) % 10;
      const isOpen = kind < 2;
      const archivedAt = kind === 2 ? new Date(now.getTime() - HOUR) : null;
      let ageMs: number;
      if (kind < 6) {
        // Frequent timestamp ties within 2d grace
        ageMs = (r % 12) * HOUR;
      } else if (kind === 6) {
        ageMs = (2 + (r % 6)) * DAY;
      } else if (kind === 7) {
        ageMs = (8 + (r % 22)) * DAY;
      } else {
        ageMs = (31 + (r % 90)) * DAY;
      }

      agents.push(
        isOpen
          ? makeAgent({ id: `a-${i}`, cwd, lastActivityAt: new Date(now.getTime() - ageMs) })
          : makeIdleAgent({
              id: `a-${i}`,
              cwd,
              archivedAt,
              lastActivityAt: new Date(now.getTime() - ageMs),
            }),
      );
    }

    const getRemoteUrl = (agent: AggregatedAgent) =>
      agent.cwd.includes("proj-0") || agent.cwd.includes("proj-1")
        ? `git@github.com:org/${deriveProjectName(deriveProjectKey(agent.cwd))}.git`
        : null;

    expect(groupAgents(agents)).toEqual(baselineGroupAgents(agents));
    expect(groupAgents(agents, { getRemoteUrl })).toEqual(
      baselineGroupAgents(agents, getRemoteUrl),
    );
  });
});
