import { describe, expect, it } from "vitest";
import { resolveAgentLabel } from "@/panels/tab-labels";
import type { CommandCenterWorkspaceAgent } from "./results";
import { groupWorkspaceAgents, type GroupableWorkspaceAgent } from "./group-workspace-agents";

function baselineGroupWorkspaceAgents(
  agents: readonly GroupableWorkspaceAgent[],
): Map<string, CommandCenterWorkspaceAgent[]> {
  const byWorkspace = new Map<string, CommandCenterWorkspaceAgent[]>();
  const newestFirst = [...agents].sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
  for (const agent of newestFirst) {
    const title = resolveAgentLabel(agent.title);
    if (!agent.workspaceId || !title) continue;
    const key = `${agent.serverId}:${agent.workspaceId}`;
    const list = byWorkspace.get(key) ?? [];
    list.push({ id: agent.id, title, provider: agent.provider });
    byWorkspace.set(key, list);
  }
  return byWorkspace;
}

function makeAgent(
  overrides: Partial<GroupableWorkspaceAgent> & { id: string },
): GroupableWorkspaceAgent {
  return {
    serverId: "srv-1",
    workspaceId: "ws-1",
    title: `Agent ${overrides.id}`,
    provider: "codex",
    lastActivityAt: new Date(1_700_000_000_000),
    ...overrides,
  };
}

describe("groupWorkspaceAgents", () => {
  it("returns an empty map for empty input", () => {
    expect(groupWorkspaceAgents([])).toEqual(new Map());
  });

  it("filters out workspace-less and untitled agents and trims valid titles", () => {
    const agents: GroupableWorkspaceAgent[] = [
      makeAgent({ id: "no-ws-null", workspaceId: null }),
      makeAgent({ id: "no-ws-undef", workspaceId: undefined }),
      makeAgent({ id: "no-ws-empty", workspaceId: "" }),
      makeAgent({ id: "null-title", title: null }),
      makeAgent({ id: "undef-title", title: undefined }),
      makeAgent({ id: "empty-title", title: "" }),
      makeAgent({ id: "blank-title", title: "   \t\n " }),
      makeAgent({ id: "default-title", title: "New agent" }),
      makeAgent({ id: "default-title-case", title: "  new AGENT  " }),
      makeAgent({ id: "valid", title: "  Fix login  ", provider: "claude" }),
    ];

    const actual = groupWorkspaceAgents(agents);
    expect(actual).toEqual(
      new Map([["srv-1:ws-1", [{ id: "valid", title: "Fix login", provider: "claude" }]]]),
    );
    expect(actual).toEqual(baselineGroupWorkspaceAgents(agents));
  });

  it("handles 1-agent and multi-agent workspaces across multiple servers", () => {
    const agents: GroupableWorkspaceAgent[] = [
      makeAgent({
        id: "a1",
        serverId: "srv-1",
        workspaceId: "ws-solo",
        lastActivityAt: new Date(100),
      }),
      makeAgent({
        id: "a2",
        serverId: "srv-2",
        workspaceId: "ws-solo",
        lastActivityAt: new Date(200),
      }),
      makeAgent({
        id: "b1",
        serverId: "srv-1",
        workspaceId: "ws-two",
        lastActivityAt: new Date(100),
      }),
      makeAgent({
        id: "b2",
        serverId: "srv-1",
        workspaceId: "ws-two",
        lastActivityAt: new Date(300),
      }),
      makeAgent({
        id: "c1",
        serverId: "srv-1",
        workspaceId: "ws-two-sorted",
        lastActivityAt: new Date(500),
      }),
      makeAgent({
        id: "c2",
        serverId: "srv-1",
        workspaceId: "ws-two-sorted",
        lastActivityAt: new Date(400),
      }),
    ];

    const actual = groupWorkspaceAgents(agents);
    expect(actual.get("srv-1:ws-solo")).toEqual([
      { id: "a1", title: "Agent a1", provider: "codex" },
    ]);
    expect(actual.get("srv-2:ws-solo")).toEqual([
      { id: "a2", title: "Agent a2", provider: "codex" },
    ]);
    expect(actual.get("srv-1:ws-two")?.map((a) => a.id)).toEqual(["b2", "b1"]);
    expect(actual.get("srv-1:ws-two-sorted")?.map((a) => a.id)).toEqual(["c1", "c2"]);
    expect(actual).toEqual(baselineGroupWorkspaceAgents(agents));
  });

  it("preserves exact tie-breaking order for equal timestamps in 2-agent, small, and large groups", () => {
    const sameTime = new Date(1_700_000_000_000);
    const newerTime = new Date(1_700_000_005_000);
    const olderTime = new Date(1_699_999_995_000);

    const agents: GroupableWorkspaceAgent[] = [
      // 2-agent tie
      makeAgent({ id: "t2-first", workspaceId: "ws-tie-2", lastActivityAt: sameTime }),
      makeAgent({ id: "t2-second", workspaceId: "ws-tie-2", lastActivityAt: sameTime }),
      // Small group with ties and out-of-order timestamps
      makeAgent({ id: "s-old-1", workspaceId: "ws-small", lastActivityAt: olderTime }),
      makeAgent({ id: "s-mid-1", workspaceId: "ws-small", lastActivityAt: sameTime }),
      makeAgent({ id: "s-new-1", workspaceId: "ws-small", lastActivityAt: newerTime }),
      makeAgent({ id: "s-mid-2", workspaceId: "ws-small", lastActivityAt: sameTime }),
      makeAgent({ id: "s-old-2", workspaceId: "ws-small", lastActivityAt: olderTime }),
      makeAgent({ id: "s-new-2", workspaceId: "ws-small", lastActivityAt: newerTime }),
    ];

    // Large group (> 24 agents) with heavy timestamp ties
    for (let i = 0; i < 40; i++) {
      agents.push(
        makeAgent({
          id: `lg-${i}`,
          workspaceId: "ws-large",
          lastActivityAt: new Date(1_700_000_000_000 + (i % 5) * 1000),
        }),
      );
    }

    const actual = groupWorkspaceAgents(agents);
    const expected = baselineGroupWorkspaceAgents(agents);

    expect(actual.get("srv-1:ws-tie-2")?.map((a) => a.id)).toEqual(["t2-first", "t2-second"]);
    expect(actual.get("srv-1:ws-small")?.map((a) => a.id)).toEqual([
      "s-new-1",
      "s-new-2",
      "s-mid-1",
      "s-mid-2",
      "s-old-1",
      "s-old-2",
    ]);
    expect(actual).toEqual(expected);
  });

  it("matches baseline even with Invalid Date (NaN) timestamps", () => {
    const agents: GroupableWorkspaceAgent[] = [
      makeAgent({ id: "nan-1", workspaceId: "ws-nan", lastActivityAt: new Date(Number.NaN) }),
      makeAgent({ id: "ok-1", workspaceId: "ws-nan", lastActivityAt: new Date(100) }),
      makeAgent({ id: "ok-2", workspaceId: "ws-nan", lastActivityAt: new Date(200) }),
    ];

    expect(groupWorkspaceAgents(agents)).toEqual(baselineGroupWorkspaceAgents(agents));
  });

  it("matches baseline across deterministic randomized multi-workspace datasets", () => {
    let seed = 0x51a7f3c9;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const titles = [
      null,
      undefined,
      "",
      "   ",
      "New agent",
      "new agent",
      "Fix bug",
      "  Refactor  ",
      "Ship PR",
    ];
    const providers = ["codex", "claude", "gemini"];
    const agents: GroupableWorkspaceAgent[] = [];

    for (let i = 0; i < 2000; i++) {
      const r = nextRand();
      const workspaceId = r % 6 === 0 ? null : `ws-${(r >>> 3) % 180}`;
      const serverId = `srv-${(r >>> 12) % 3}`;
      const title = titles[(r >>> 16) % titles.length];
      const provider = providers[(r >>> 20) % providers.length]!;
      // Mix of tied and distinct timestamps
      const ts = 1_700_000_000_000 + ((r >>> 22) % 64) * 1000;
      agents.push({
        id: `agent-${i}`,
        serverId,
        workspaceId,
        title,
        provider,
        lastActivityAt: new Date(ts),
      });
    }

    const actual = groupWorkspaceAgents(agents);
    const expected = baselineGroupWorkspaceAgents(agents);

    expect(actual.size).toBe(expected.size);
    for (const [key, expectedList] of expected) {
      expect(actual.get(key)).toEqual(expectedList);
    }
  });
});
