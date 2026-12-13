import { describe, expect, it, vi } from "vitest";

import { AGENT_LIFECYCLE_STATUSES } from "./agent-manager.js";
import {
  buildStoredAgentPayload,
  selectAgentListItems,
  toAgentPayload,
  toAgentListItemPayload,
  toRecentProviderSessionDescriptorPayload,
  toStoredAgentRecord,
  type ManagedAgent,
} from "./agent-projections.js";
import type { AgentListItemPayload, AgentSnapshotPayload } from "../messages.js";
import { isSameOrDescendantPath } from "../path-utils.js";
import type { AgentSession } from "./agent-sdk-types.js";
import type {
  AgentOptionControl,
  ImportableProviderSession,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

/** A provider with no defaults of its own: the effective options are the agent's own. */
const ownOptionsOnly = (_provider: string, own: Record<string, unknown> | undefined) => own ?? {};

type ManagedAgentOverrides = Omit<Partial<ManagedAgent>, "config" | "pendingPermissions"> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
};

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = new Date("2025-01-01T00:00:00.000Z");
  const baseConfig: AgentSessionConfig = {
    provider: "claude",
    cwd: "/tmp/project",
    modeId: "plan",
    model: "claude-3.5-sonnet",
    providerOptions: { allowedTools: ["Read"] },
  };

  const basePersistence: AgentPersistenceHandle = {
    provider: "claude",
    sessionId: "persist-1",
    metadata: { branch: "feature/refactor" },
  };

  const configOverrides = overrides.config ?? {};
  const {
    config: _ignoredConfig,
    pendingPermissions: pendingPermissionsOverride,
    lifecycle = "idle",
    ...restOverrides
  } = overrides;

  const sessionValue =
    lifecycle === "closed" ? null : (restOverrides.session ?? ({} as AgentSession));
  const activeForegroundTurnIdValue =
    restOverrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  const lastErrorValue =
    restOverrides.lastError ?? (lifecycle === "error" ? "encountered error" : undefined);

  const agent: ManagedAgent = {
    id: "agent-123",
    provider: "claude",
    cwd: "/tmp/project",
    session: sessionValue,
    sessionId: "session-123",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    config: { ...baseConfig, ...configOverrides },
    lifecycle,
    createdAt: now,
    updatedAt: now,
    availableModes: [
      { id: "plan", label: "Planning" },
      { id: "build", label: "Building", description: "Detailed" },
    ],
    currentModeId: "plan",
    pendingPermissions: pendingPermissionsOverride ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: activeForegroundTurnIdValue,
    activeTurnId: activeForegroundTurnIdValue,
    activeTurnStartedAt: lifecycle === "running" ? new Date("2025-01-01T00:00:01.000Z") : null,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: [],
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    },
    persistence: { ...basePersistence },
    lastUsage: undefined,
    lastError: lastErrorValue,
    lastUserMessageAt: now,
    attention: { requiresAttention: false },
  };

  return {
    ...agent,
    ...restOverrides,
    lifecycle,
    config: agent.config,
    pendingPermissions: agent.pendingPermissions,
  };
}

it("projects the daemon-owned active turn identity", () => {
  expect(toAgentPayload(createManagedAgent({ lifecycle: "running" })).activeTurn).toEqual({
    turnId: "test-turn-id",
    startedAt: "2025-01-01T00:00:01.000Z",
  });
});

function createPermission(overrides: Partial<AgentPermissionRequest> = {}): AgentPermissionRequest {
  const base: AgentPermissionRequest = {
    id: "perm-1",
    provider: "claude",
    name: "execute_command",
    kind: "tool",
    title: "Run command",
    description: "Execute shell command",
    input: { command: "ls", args: undefined },
    suggestions: [{ behavior: "allow" }],
    metadata: { requestedAt: new Date("2025-02-01T12:00:00.000Z") },
  };
  return { ...base, ...overrides };
}

describe("toStoredAgentRecord", () => {
  it("captures lifecycle metadata, config, and persistence", () => {
    const agent = createManagedAgent({
      currentModeId: "focus",
      persistence: {
        provider: "claude",
        sessionId: "persist-2",
        metadata: { resumedAt: new Date("2025-01-05T00:00:00.000Z"), note: "warm" },
      },
    });

    const record = toStoredAgentRecord(agent, { title: "Refactor Agent" });

    expect(record).toMatchObject({
      id: agent.id,
      provider: agent.provider,
      cwd: agent.cwd,
      title: "Refactor Agent",
      lastStatus: agent.lifecycle,
      lastModeId: "focus",
    });
    expect(record.createdAt).toBe(agent.createdAt.toISOString());
    expect(record.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastActivityAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(record.persistence).toEqual({
      provider: "claude",
      sessionId: "persist-2",
      metadata: {
        resumedAt: "2025-01-05T00:00:00.000Z",
        note: "warm",
      },
    });
    expect(record.runtimeInfo).toEqual({
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    });
    expect(record.config).toEqual({
      modeId: agent.config.modeId,
      model: agent.config.model,
      providerOptions: { allowedTools: ["Read"] },
    });

    record.config!.providerOptions!.allowedTools = ["Bash"];
    expect(agent.config.providerOptions!.allowedTools).toEqual(["Read"]);
    record.persistence!.sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-2");
  });

  it("falls back to config mode when current mode is null and handles null title", () => {
    const agent = createManagedAgent({
      currentModeId: null,
      config: { modeId: "auto" },
      lastUserMessageAt: null,
    });

    const record = toStoredAgentRecord(agent);
    expect(record.title).toBeNull();
    expect(record.lastModeId).toBe("auto");
    expect(record.lastUserMessageAt).toBeNull();
  });

  it("omits config when no serializable fields exist", () => {
    const agent = createManagedAgent({
      config: {
        modeId: undefined,
        model: undefined,
        providerOptions: undefined,
        toolPolicy: undefined,
      },
    });

    const record = toStoredAgentRecord(agent);
    expect(record.config).toBeNull();
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const record = toStoredAgentRecord(agent);
      expect(record.lastStatus).toBe(status);
    }
  });
});

describe("toAgentPayload", () => {
  it("serializes dates, clones arrays, and hides session", () => {
    const permissionA = createPermission({ id: "perm-a" });
    const permissionB = createPermission({
      id: "perm-b",
      provider: "codex",
      metadata: { requestedAt: new Date("2025-02-02T00:00:00.000Z"), extra: { flag: true } },
    });
    const pending = new Map([
      [permissionA.id, permissionA],
      [permissionB.id, permissionB],
    ]);
    const agent = createManagedAgent({
      pendingPermissions: pending,
      lastUsage: { inputTokens: 10, outputTokens: 20 },
      lastError: "boom",
    });

    const payload = toAgentPayload(agent, { title: "UI Payload" });

    expect(payload.createdAt).toBe(agent.createdAt.toISOString());
    expect(payload.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(payload.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(payload.title).toBe("UI Payload");
    expect(payload.model).toBe(agent.config.model);
    expect(payload.thinkingOptionId).toBeNull();
    expect(payload.pendingPermissions.map((item) => item.id)).toEqual(["perm-a", "perm-b"]);
    expect(payload.pendingPermissions[0]).not.toBe(permissionA);
    expect(payload.pendingPermissions[0].input).toEqual({ command: "ls" });
    expect(payload.pendingPermissions[1].metadata).toEqual({
      requestedAt: "2025-02-02T00:00:00.000Z",
      extra: { flag: true },
    });
    expect(payload.runtimeInfo).toEqual(agent.runtimeInfo);
    expect(payload.runtimeInfo).not.toBe(agent.runtimeInfo);
    expect(payload.availableModes).not.toBe(agent.availableModes);
    expect(payload.availableModes).toEqual(agent.availableModes);
    expect(payload.capabilities).not.toBe(agent.capabilities);
    expect(payload.capabilities).toEqual({
      ...agent.capabilities,
      supportsActiveTurnSteering: false,
    });
    expect(payload.lastUsage).toEqual(agent.lastUsage);
    expect(payload.lastUsage).not.toBe(agent.lastUsage);
    expect(payload.lastError).toBe("boom");
    expect((payload as unknown as { session?: unknown }).session).toBeUndefined();

    payload.availableModes[0].label = "Changed";
    expect(agent.availableModes[0].label).toBe("Planning");
    payload.capabilities.supportsStreaming = false;
    expect(agent.capabilities.supportsStreaming).toBe(true);
    payload.pendingPermissions[0].title = "Mutated title";
    expect(permissionA.title).toBe("Run command");
  });

  it("projects supportsActiveTurnSteering from the live session's steerActiveTurn", () => {
    const steeringSession = {
      steerActiveTurn: async () => ({ status: "accepted" as const }),
    } as unknown as AgentSession;
    const steeringAgent = createManagedAgent({ session: steeringSession });
    expect(toAgentPayload(steeringAgent).capabilities.supportsActiveTurnSteering).toBe(true);

    const nonSteeringAgent = createManagedAgent({ session: {} as AgentSession });
    expect(toAgentPayload(nonSteeringAgent).capabilities.supportsActiveTurnSteering).toBe(false);

    const closedAgent = createManagedAgent({ lifecycle: "closed" });
    expect(toAgentPayload(closedAgent).capabilities.supportsActiveTurnSteering).toBe(false);

    let canSteer = false;
    const dynamicSession = {
      get steerActiveTurn() {
        return canSteer ? async () => ({ status: "accepted" as const }) : undefined;
      },
    } as unknown as AgentSession;
    const dynamicAgent = createManagedAgent({ session: dynamicSession });
    expect(toAgentPayload(dynamicAgent).capabilities.supportsActiveTurnSteering).toBe(false);
    canSteer = true;
    expect(toAgentPayload(dynamicAgent).capabilities.supportsActiveTurnSteering).toBe(true);
  });

  it("changes the usage scope key when the harness session or its model changes", () => {
    function usageScopeKey(usageSession: ReturnType<NonNullable<AgentSession["usageSession"]>>) {
      const session = { usageSession: () => usageSession } as unknown as AgentSession;
      return toAgentPayload(createManagedAgent({ session })).usageScopeKey;
    }
    const scope = { provider: "claude", model: "opus", env: {}, sessionKey: "session-a" };

    expect(usageScopeKey(scope)).toBe(usageScopeKey({ ...scope }));
    expect(usageScopeKey({ ...scope, sessionKey: "session-b" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey({ ...scope, model: "sonnet" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey(null)).toBeUndefined();
  });

  it("omits usage when any numeric usage field is NaN", () => {
    const fields = [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "totalCostUsd",
      "contextWindowMaxTokens",
      "contextWindowUsedTokens",
    ] as const;

    for (const field of fields) {
      const agent = createManagedAgent({
        lastUsage: {
          inputTokens: 10,
          cachedInputTokens: 5,
          outputTokens: 20,
          totalCostUsd: 0.5,
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 100_000,
          [field]: Number.NaN,
        },
      });

      const payload = toAgentPayload(agent);
      expect(payload.lastUsage).toBeUndefined();
    }
  });

  it("produces null title and current mode even without overrides", () => {
    const agent = createManagedAgent({ currentModeId: null, lastUserMessageAt: null });
    const payload = toAgentPayload(agent);
    expect(payload.title).toBeNull();
    expect(payload.currentModeId).toBeNull();
    expect(payload.lastUserMessageAt).toBeNull();
    expect(payload.pendingPermissions).toEqual([]);
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const payload = toAgentPayload(agent);
      expect(payload.status).toBe(status);
    }
  });

  it("keeps persistence handles sanitized and detached", () => {
    const agent = createManagedAgent({
      persistence: {
        provider: "codex",
        sessionId: "persist-99",
        nativeHandle: { id: "native" } as unknown,
        metadata: {
          restored: new Date("2025-03-01T00:00:00.000Z"),
          paseoInstructionReceipt: { threadId: "persist-99", digest: "internal-digest" },
          claudePromptSnapshot: { sessionId: "persist-99", detached: true },
          empty: {},
          mcpServers: {
            hub: {
              type: "http",
              headers: { Authorization: "Bearer projection-secret" },
            },
          },
        },
      },
    });
    const payload = toAgentPayload(agent);
    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-99",
      nativeHandle: { id: "native" },
      metadata: { restored: "2025-03-01T00:00:00.000Z" },
    });
    (payload.persistence as AgentPersistenceHandle).sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-99");
  });

  it("removes empty persistence metadata after projecting MCP configuration", () => {
    const payload = toAgentPayload(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-mcp-only",
          metadata: { mcpServers: { hub: { type: "http", url: "https://hub.test/mcp" } } },
        },
      }),
    );

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-mcp-only",
    });
  });

  it("strips MCP metadata from stored wire payloads while preserving private persistence", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-stored",
          metadata: {
            conversationId: "conversation-stored",
            pluginAppendSystemPrompt: ["plugin instruction"],
            daemonAppendSystemPrompt: "daemon instruction",
            mcpServers: {
              hub: {
                type: "http",
                headers: { Authorization: "Bearer stored-projection-secret" },
              },
            },
          },
        },
      }),
    );

    const payload = buildStoredAgentPayload(record, ["codex"], ownOptionsOnly);

    expect(record.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
      pluginAppendSystemPrompt: ["plugin instruction"],
      daemonAppendSystemPrompt: "daemon instruction",
      mcpServers: {
        hub: {
          type: "http",
          headers: { Authorization: "Bearer stored-projection-secret" },
        },
      },
    });
    expect(payload.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
    });
  });

  it("projects a closed agent's stored controls and options", () => {
    const controls: AgentOptionControl[] = [
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "priority", label: "Fast" },
        ],
      },
    ];
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        lifecycle: "closed",
        controls,
        config: {
          provider: "codex",
          providerOptions: { service_tier: "priority", sandbox_mode: "read-only" },
        },
      }),
    );

    const payload = buildStoredAgentPayload(record, ["codex"], ownOptionsOnly);

    expect(payload.status).toBe("closed");
    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ service_tier: "priority", sandbox_mode: "read-only" });
    expect(payload.features).toEqual([
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "priority",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "priority", label: "Fast" },
        ],
      },
    ]);
  });

  it("projects a closed agent's options with the provider defaults under its own, like a live one", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        lifecycle: "closed",
        controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
        config: { provider: "claude", providerOptions: {} },
      }),
    );
    const withConfigDefaults = (_provider: string, own: Record<string, unknown> | undefined) => ({
      fast_mode: true,
      ...own,
    });

    const payload = buildStoredAgentPayload(record, ["claude"], withConfigDefaults);

    expect(payload.options).toEqual({ fast_mode: true });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast", value: true },
    ]);
  });

  it("carries a stored lastError onto the payload", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({ provider: "codex", config: { provider: "codex" }, lastError: "boom" }),
    );

    expect(buildStoredAgentPayload(record, ["codex"], ownOptionsOnly).lastError).toBe("boom");
    expect(
      buildStoredAgentPayload({ ...record, lastError: null }, ["codex"], ownOptionsOnly),
    ).not.toHaveProperty("lastError");
  });

  it("shows session metrics on a live agent and on the same agent once it is closed", () => {
    const sessionMetrics = [
      { label: "Cost", value: "$1.23" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    const agent = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      sessionMetrics,
    });

    const record = toStoredAgentRecord(agent);

    expect(toAgentPayload(agent).sessionMetrics).toEqual(sessionMetrics);
    expect(record.sessionMetrics).toEqual(sessionMetrics);
    expect(buildStoredAgentPayload(record, ["codex"], ownOptionsOnly).sessionMetrics).toEqual(
      sessionMetrics,
    );
  });

  it("omits session metrics for an agent whose provider reports none", () => {
    const agent = createManagedAgent({ provider: "codex", config: { provider: "codex" } });
    const record = toStoredAgentRecord(agent);

    expect(toAgentPayload(agent)).not.toHaveProperty("sessionMetrics");
    expect(record).not.toHaveProperty("sessionMetrics");
    expect(buildStoredAgentPayload(record, ["codex"], ownOptionsOnly)).not.toHaveProperty(
      "sessionMetrics",
    );
    expect(toAgentPayload({ ...agent, sessionMetrics: [] })).not.toHaveProperty("sessionMetrics");
  });

  it("omits lastUsage when not available", () => {
    const agent = createManagedAgent({ lastUsage: undefined });
    const payload = toAgentPayload(agent);
    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("preserves context window usage fields when they are valid numbers", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 42_000,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 42_000,
    });
  });

  it("omits lastUsage when context window usage fields are invalid", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: "200000" as unknown as number,
        contextWindowUsedTokens: NaN,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("keeps existing lastUsage behavior when context window fields are absent", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 1.25,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      totalCostUsd: 1.25,
    });
  });

  it("projects controls, effective options, and legacy features from the same source", () => {
    const controls: AgentOptionControl[] = [
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ];
    // `config.json` supplies fast_mode; the agent itself sets nothing for service_tier.
    // Options without a control are part of the snapshot too.
    const agent = createManagedAgent({
      controls,
      effectiveOptions: { fast_mode: true, sandbox_mode: "workspace-write" },
    });

    const payload = toAgentPayload(agent);

    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ fast_mode: true, sandbox_mode: "workspace-write" });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "default",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "fast", label: "Fast" },
        ],
      },
    ]);
  });
});

describe("toRecentProviderSessionDescriptorPayload", () => {
  it("projects provider import rows to provider-opaque public recent sessions", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "codex-custom",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
    };

    const payload = toRecentProviderSessionDescriptorPayload(session, {
      providerLabel: "Custom Codex",
    });

    expect(payload).toEqual({
      providerId: "codex-custom",
      providerLabel: "Custom Codex",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: "2026-04-30T12:34:56.000Z",
    });
    expect(payload).not.toHaveProperty("providerKind");
    expect(payload).not.toHaveProperty("sessionId");
    expect(payload).not.toHaveProperty("nativeHandle");
  });

  it("preserves null prompt previews", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "claude-custom",
      providerHandleId: "provider-session-id",
      cwd: "/tmp/project",
      title: null,
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
      firstPromptPreview: null,
      lastPromptPreview: null,
    };

    expect(
      toRecentProviderSessionDescriptorPayload(session, {
        providerLabel: "Custom Claude",
      }),
    ).toMatchObject({
      providerId: "claude-custom",
      providerLabel: "Custom Claude",
      providerHandleId: "provider-session-id",
      firstPromptPreview: null,
      lastPromptPreview: null,
    });
  });
});

it("omits unknown background work and preserves known summary in list items", () => {
  const snapshot = toAgentPayload(createManagedAgent());
  expect(toAgentListItemPayload(snapshot)).not.toHaveProperty("backgroundWork");
  expect(toAgentListItemPayload({ ...snapshot, backgroundWork: { count: 2 } })).toMatchObject({
    backgroundWork: { count: 2 },
  });
});

describe("selectAgentListItems", () => {
  const FIXED_NOW_MS = Date.parse("2026-05-01T12:00:00.000Z");

  function createSnapshot(overrides: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
    const base = toAgentPayload(createManagedAgent());
    return {
      ...base,
      createdAt: "2026-05-01T10:00:00.000Z",
      updatedAt: "2026-05-01T10:00:00.000Z",
      lastUserMessageAt: "2026-05-01T10:00:00.000Z",
      archivedAt: null,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      ...overrides,
    };
  }

  function baselineParseTimestamp(value: string | null | undefined): number {
    if (!value) {
      return 0;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }

  function baselineResolveActivityTime(agent: AgentListItemPayload): number {
    return Math.max(
      baselineParseTimestamp(agent.updatedAt),
      baselineParseTimestamp(agent.lastUserMessageAt),
      baselineParseTimestamp(agent.attentionTimestamp),
      baselineParseTimestamp(agent.archivedAt),
      baselineParseTimestamp(agent.createdAt),
    );
  }

  function baselineCompare(a: AgentListItemPayload, b: AgentListItemPayload): number {
    const attentionDelta =
      Number(b.requiresAttention ?? false) - Number(a.requiresAttention ?? false);
    if (attentionDelta !== 0) {
      return attentionDelta;
    }
    const statusOrder: Record<string, number> = {
      running: 0,
      initializing: 1,
      idle: 2,
      error: 3,
      closed: 4,
    };
    const statusDelta = (statusOrder[a.status] ?? 999) - (statusOrder[b.status] ?? 999);
    if (statusDelta !== 0) {
      return statusDelta;
    }
    return baselineResolveActivityTime(b) - baselineResolveActivityTime(a);
  }

  function baselineSelectAgentListItems(
    agents: readonly AgentSnapshotPayload[],
    options: {
      cwd?: string;
      statuses?: AgentSnapshotPayload["status"][];
      sinceHours?: number;
      limit?: number;
    } = {},
  ): AgentListItemPayload[] {
    const statusFilter = options.statuses?.length ? new Set(options.statuses) : null;
    const sinceMs = Date.now() - (options.sinceHours ?? 48) * 60 * 60 * 1000;
    return agents
      .map(toAgentListItemPayload)
      .filter((agent) => !options.cwd || isSameOrDescendantPath(options.cwd, agent.cwd))
      .filter((agent) => !statusFilter || statusFilter.has(agent.status))
      .filter((agent) => !agent.archivedAt || baselineResolveActivityTime(agent) >= sinceMs)
      .sort(baselineCompare)
      .slice(0, options.limit ?? 50);
  }

  it("filters by cwd for POSIX, trailing slashes, non-descendant siblings, and Windows paths", () => {
    const agents = [
      createSnapshot({ id: "exact-1", cwd: "/repo/app" }),
      createSnapshot({ id: "trail-2", cwd: "/repo/app/" }),
      createSnapshot({ id: "child-3", cwd: "/repo/app/packages/server" }),
      createSnapshot({ id: "sib-4", cwd: "/repo/app2" }),
      createSnapshot({ id: "other-5", cwd: "/other/app" }),
      createSnapshot({ id: "win-6", cwd: "C:\\Users\\Dev\\Project\\sub" }),
      createSnapshot({ id: "win-7", cwd: "c:/users/dev/project" }),
      createSnapshot({ id: "win-8", cwd: "D:\\Other" }),
    ];

    expect(selectAgentListItems(agents, { cwd: "/repo/app/" }).map((a) => a.id)).toEqual([
      "exact-1",
      "trail-2",
      "child-3",
    ]);

    expect(
      selectAgentListItems(agents, { cwd: "C:\\Users\\Dev\\Project" }).map((a) => a.id),
    ).toEqual(["win-6", "win-7"]);

    expect(selectAgentListItems(agents, { cwd: "" }).map((a) => a.id)).toHaveLength(agents.length);
  });

  it("filters by single status, multiple statuses, and treats empty statuses as unfiltered", () => {
    const agents = [
      createSnapshot({ id: "run-1", status: "running" }),
      createSnapshot({ id: "init-2", status: "initializing" }),
      createSnapshot({ id: "idle-3", status: "idle" }),
      createSnapshot({ id: "err-4", status: "error" }),
      createSnapshot({ id: "closed-5", status: "closed" }),
    ];

    expect(selectAgentListItems(agents, { statuses: ["idle"] }).map((a) => a.id)).toEqual([
      "idle-3",
    ]);
    expect(
      selectAgentListItems(agents, { statuses: ["error", "running"] }).map((a) => a.id),
    ).toEqual(["run-1", "err-4"]);
    expect(selectAgentListItems(agents, { statuses: [] }).map((a) => a.id)).toEqual([
      "run-1",
      "init-2",
      "idle-3",
      "err-4",
      "closed-5",
    ]);
  });

  it("applies sinceHours only to archived agents using the maximum of all 5 timestamp fields", () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
    try {
      const agents = [
        // Non-archived old agent is always retained
        createSnapshot({
          id: "active-old",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z",
          lastUserMessageAt: null,
          archivedAt: null,
        }),
        // Archived older than 24h on all timestamps -> excluded
        createSnapshot({
          id: "archived-stale",
          createdAt: "2026-04-28T00:00:00.000Z",
          updatedAt: "2026-04-28T00:00:00.000Z",
          lastUserMessageAt: "2026-04-28T00:00:00.000Z",
          archivedAt: "2026-04-29T00:00:00.000Z",
        }),
        // Archived exactly at cutoff via attentionTimestamp -> retained
        createSnapshot({
          id: "archived-boundary",
          createdAt: "2026-04-20T00:00:00.000Z",
          updatedAt: "2026-04-20T00:00:00.000Z",
          lastUserMessageAt: null,
          archivedAt: "2026-04-20T00:00:00.000Z",
          attentionTimestamp: "2026-04-30T12:00:00.000Z",
        }),
        // Archived recently via archivedAt -> retained
        createSnapshot({
          id: "archived-recent",
          createdAt: "2026-04-20T00:00:00.000Z",
          updatedAt: "2026-04-20T00:00:00.000Z",
          lastUserMessageAt: null,
          archivedAt: "2026-05-01T11:00:00.000Z",
        }),
      ];

      expect(selectAgentListItems(agents, { sinceHours: 24 }).map((a) => a.id)).toEqual([
        "archived-recent",
        "archived-boundary",
        "active-old",
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("handles limit edge cases: 0, 1, 50, >N, undefined, Infinity, and large limits", () => {
    const agents = Array.from({ length: 70 }, (_, i) =>
      createSnapshot({
        id: `agent-${String(i).padStart(3, "0")}`,
        updatedAt: new Date(FIXED_NOW_MS - i * 1000).toISOString(),
        lastUserMessageAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    expect(selectAgentListItems([], { limit: 10 })).toEqual([]);
    expect(selectAgentListItems(agents, { limit: 0 })).toEqual([]);
    expect(selectAgentListItems(agents, { limit: 1 }).map((a) => a.id)).toEqual(["agent-000"]);
    expect(selectAgentListItems(agents).length).toBe(50);
    expect(selectAgentListItems(agents, { limit: undefined }).length).toBe(50);
    expect(selectAgentListItems(agents, { limit: 50 }).length).toBe(50);
    expect(selectAgentListItems(agents, { limit: 60 }).length).toBe(60);
    expect(selectAgentListItems(agents, { limit: 100 }).length).toBe(70);
    expect(selectAgentListItems(agents, { limit: Number.POSITIVE_INFINITY }).length).toBe(70);
  });

  it("handles invalid, missing, and pre-1970 timestamps identically to baseline", () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
    try {
      const agents = [
        createSnapshot({
          id: "invalid-1",
          updatedAt: "not-a-date",
          lastUserMessageAt: "also-bad",
          createdAt: "",
        }),
        createSnapshot({
          id: "pre1970-with-null",
          updatedAt: "1969-01-01T00:00:00.000Z",
          lastUserMessageAt: null,
          attentionTimestamp: null,
          archivedAt: null,
          createdAt: "1969-01-01T00:00:00.000Z",
        }),
        createSnapshot({
          id: "pre1970-all",
          updatedAt: "1969-01-01T00:00:00.000Z",
          lastUserMessageAt: "1969-01-01T00:00:00.000Z",
          attentionTimestamp: "1969-01-01T00:00:00.000Z",
          archivedAt: "1969-01-01T00:00:00.000Z",
          createdAt: "1969-01-01T00:00:00.000Z",
        }),
        createSnapshot({
          id: "valid-recent",
          updatedAt: "2026-05-01T11:59:00.000Z",
          lastUserMessageAt: null,
          createdAt: "2026-05-01T11:00:00.000Z",
        }),
      ];

      expect(selectAgentListItems(agents, { limit: 2 })).toEqual(
        baselineSelectAgentListItems(agents, { limit: 2 }),
      );
      expect(selectAgentListItems(agents, { limit: 10 })).toEqual(
        baselineSelectAgentListItems(agents, { limit: 10 }),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves exact priority ordering and stable tie-breaking at the top-K boundary", () => {
    const sameTime = "2026-05-01T10:00:00.000Z";
    const agents = [
      createSnapshot({
        id: "closed-attn",
        status: "closed",
        requiresAttention: true,
        updatedAt: sameTime,
      }),
      createSnapshot({ id: "idle-tie-1", status: "idle", updatedAt: sameTime }),
      createSnapshot({ id: "idle-tie-2", status: "idle", updatedAt: sameTime }),
      createSnapshot({ id: "idle-tie-3", status: "idle", updatedAt: sameTime }),
      createSnapshot({
        id: "running-old",
        status: "running",
        updatedAt: "2026-04-01T00:00:00.000Z",
      }),
      createSnapshot({ id: "init-1", status: "initializing", updatedAt: sameTime }),
      createSnapshot({ id: "error-1", status: "error", updatedAt: sameTime }),
      createSnapshot({ id: "closed-1", status: "closed", updatedAt: sameTime }),
    ];

    for (const limit of [1, 2, 3, 4, 5, 8]) {
      expect(selectAgentListItems(agents, { limit })).toEqual(
        baselineSelectAgentListItems(agents, { limit }),
      );
    }
  });

  it("matches baseline identically across randomized datasets, filters, and limits", () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW_MS);
    try {
      let seed = 0x5eed1234;
      const nextRand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(nextRand() * items.length)];

      const cwds = [
        "/workspace/alpha",
        "/workspace/alpha/",
        "/workspace/alpha/sub",
        "/workspace/alpha2",
        "/workspace/beta",
        "C:\\Work\\Alpha\\Sub",
      ];
      const statuses: AgentSnapshotPayload["status"][] = [
        "running",
        "initializing",
        "idle",
        "error",
        "closed",
      ];
      const timestamps = [
        "2026-05-01T11:59:00.000Z",
        "2026-05-01T11:00:00.000Z",
        "2026-04-30T12:00:00.000Z",
        "2026-04-29T00:00:00.000Z",
        "2026-04-20T00:00:00.000Z",
        "invalid-ts",
        "",
      ];

      for (let trial = 0; trial < 30; trial++) {
        const n = 20 + Math.floor(nextRand() * 180);
        const agents: AgentSnapshotPayload[] = [];
        for (let i = 0; i < n; i++) {
          const archived = nextRand() < 0.35;
          const requiresAttention = nextRand() < 0.15;
          agents.push(
            createSnapshot({
              id: `t${trial}-a${i}`,
              cwd: pick(cwds),
              status: pick(statuses),
              requiresAttention,
              attentionReason: requiresAttention ? "permission" : null,
              attentionTimestamp: requiresAttention ? pick(timestamps) : null,
              archivedAt: archived ? pick(timestamps) : null,
              updatedAt: pick(timestamps),
              lastUserMessageAt: nextRand() < 0.5 ? pick(timestamps) : null,
              createdAt: pick(timestamps),
            }),
          );
        }

        const optionsList = [
          { limit: 0 },
          { limit: 1 },
          { limit: 5 },
          { limit: 50 },
          { limit: n + 10 },
          { cwd: "/workspace/alpha", limit: 15 },
          { statuses: ["idle"] as AgentSnapshotPayload["status"][], limit: 20 },
          {
            cwd: "/workspace/alpha",
            statuses: ["running", "idle", "closed"] as AgentSnapshotPayload["status"][],
            sinceHours: 24,
            limit: 12,
          },
          { sinceHours: 72, limit: Math.floor(n * 0.75) },
        ];

        for (const options of optionsList) {
          expect(selectAgentListItems(agents, options)).toEqual(
            baselineSelectAgentListItems(agents, options),
          );
        }
      }
    } finally {
      nowSpy.mockRestore();
    }
  });
});
