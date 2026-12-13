import { afterEach, describe, expect, it, vi } from "vitest";

import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";

import {
  areServerCapabilitiesEqual,
  areServerInfoFeaturesEqual,
  getSessionAgentBase,
  isSessionServerInfoUnchanged,
  normalizeWorkspaceDescriptor,
  projectAgentMapWithOverlays,
  selectAgentLoadingWait,
  selectAgentOptimisticSteerContext,
  selectAgentSentMessages,
  selectAgentTurnPresentation,
  selectAgentTimelineState,
  useSessionStore,
  type Agent,
  type DaemonServerInfo,
  type WorkspaceDescriptor,
} from "./session-store";
import type { StreamItem } from "../types/stream";
import { reduceTurnLiveness, type TurnLivenessTransition } from "@/timeline/turn-liveness";

function createTestAgent(agentId: string): Agent {
  return {
    serverId: "test-server",
    id: agentId,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastUserMessageAt: null,
    lastActivityAt: new Date(0),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function applyTestTurn(
  serverId: string,
  agentId: string,
  transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
): void {
  useSessionStore.getState().setAgents(serverId, (agents) => {
    const agent = agents.get(agentId) ?? createTestAgent(agentId);
    const transitions = Array.isArray(transition) ? transition : [transition];
    const turn = transitions.reduce(reduceTurnLiveness, agent.turn);
    const next = new Map(agents);
    next.set(agentId, { ...agent, status: turn.phase === "open" ? "running" : "idle", turn });
    return next;
  });
}

function createWorkspace(
  input: Partial<WorkspaceDescriptor> & Pick<WorkspaceDescriptor, "id">,
): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId ?? "project-1",
    projectDisplayName: input.projectDisplayName ?? "Project 1",
    projectCustomName: input.projectCustomName ?? null,
    projectRootPath: input.projectRootPath ?? "/repo",
    workspaceDirectory: input.workspaceDirectory ?? "/repo",
    projectKind: input.projectKind ?? "git",
    workspaceKind: input.workspaceKind ?? "local_checkout",
    name: input.name ?? "main",
    status: input.status ?? "done",
    statusEnteredAt: input.statusEnteredAt ?? null,
    archivingAt: input.archivingAt ?? null,
    diffStat: input.diffStat ?? null,
    scripts: input.scripts ?? [],
  };
}

afterEach(() => {
  useSessionStore.getState().clearSession("test-server");
});

function initializeTestSession(): void {
  useSessionStore.getState().initializeSession("test-server", null as unknown as DaemonClient);
}

function getTestSessionReferences() {
  const state = useSessionStore.getState();
  const session = state.sessions["test-server"];
  if (!session) {
    throw new Error("test session is not initialized");
  }
  return {
    sessions: state.sessions,
    session,
    workspaces: session.workspaces,
  };
}

function submittedMessage(clientMessageId: string): Extract<StreamItem, { kind: "user_message" }> {
  return {
    kind: "user_message",
    id: clientMessageId,
    clientMessageId,
    text: clientMessageId,
    timestamp: new Date("2026-07-31T10:00:00.000Z"),
  };
}

function hasSubmittedMessage(items: readonly StreamItem[] | undefined, clientMessageId: string) {
  return items?.some(
    (item) => item.kind === "user_message" && item.clientMessageId === clientMessageId,
  );
}

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations([...values.slice(0, index), ...values.slice(index + 1)]).map((suffix) =>
      [value].concat(suffix),
    ),
  );
}

function taskTexts(tasks: ReadonlyArray<{ text: string }>): string[] {
  return tasks.map((task) => task.text);
}

describe("agent task state", () => {
  it("notifies the task subscriber only when its task snapshot changes", () => {
    initializeTestSession();
    const snapshots: string[][] = [];
    const unsubscribe = useSessionStore.subscribe(
      (state) => state.sessions["test-server"]?.agentTasks.get("agent-1") ?? [],
      (tasks) => snapshots.push(taskTexts(tasks)),
    );

    const tasks = [{ id: "1", text: "Inspect", status: "pending" as const, completed: false }];
    useSessionStore
      .getState()
      .setAgentStreamState("test-server", "agent-1", { taskSnapshot: tasks });
    useSessionStore.getState().setIsPlayingAudio("test-server", true);
    useSessionStore
      .getState()
      .setAgentStreamState("test-server", "agent-1", { taskSnapshot: [...tasks] });
    useSessionStore.getState().setAgentStreamState("test-server", "agent-1", {
      taskSnapshot: [{ ...tasks[0], status: "completed", completed: true }],
    });
    unsubscribe();

    expect(snapshots).toEqual([["Inspect"], ["Inspect"]]);
  });

  it("restores the latest task snapshot from an authoritative timeline", () => {
    initializeTestSession();
    const todo: StreamItem = {
      kind: "todo_list",
      id: "todo-1",
      provider: "codex",
      timestamp: new Date("2026-08-11T10:00:00.000Z"),
      activity: { type: "started", task: "Verify" },
      items: [{ text: "Verify", status: "in_progress", completed: false }],
    };

    useSessionStore.getState().applyAgentTimelineResponseState("test-server", "agent-1", {
      items: [todo],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    expect(useSessionStore.getState().sessions["test-server"]?.agentTasks.get("agent-1")).toEqual(
      todo.items,
    );
  });
});

describe("agent timeline state", () => {
  it("commits canonical items, range, and older availability as one synced state", () => {
    initializeTestSession();
    const items: StreamItem[] = [
      {
        kind: "assistant_message",
        id: "canonical-row",
        text: "canonical",
        timestamp: new Date("2026-07-27T10:00:00.000Z"),
      },
    ];

    useSessionStore.getState().applyAgentTimelineResponseState("test-server", "agent-1", {
      items,
      head: [],
      range: { epoch: "epoch-1", startSeq: 51, endSeq: 100 },
      older: "available",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions["test-server"], "agent-1"),
    ).toEqual({
      status: "synced",
      items,
      range: { epoch: "epoch-1", startSeq: 51, endSeq: 100 },
      older: "available",
      newer: "none",
    });
  });

  it("represents an empty authoritative timeline without inventing a range", () => {
    initializeTestSession();
    useSessionStore.getState().applyAgentTimelineResponseState("test-server", "agent-1", {
      items: [],
      head: [],
      range: null,
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions["test-server"], "agent-1"),
    ).toEqual({ status: "synced", items: [], range: null, older: "none", newer: "none" });
  });

  it("lists sent messages newest first, including the live head", () => {
    initializeTestSession();
    const sent = (id: string, text: string) => ({ ...submittedMessage(id), text });
    useSessionStore.getState().applyAgentTimelineResponseState("test-server", "agent-1", {
      items: [sent("m1", "fix the auth bug"), sent("m2", "add tests"), sent("m3", "add tests")],
      head: [sent("m4", "  "), sent("m5", "refactor the wrong module")],
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 5 },
      older: "none",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    expect(
      selectAgentSentMessages(useSessionStore.getState().sessions["test-server"], "agent-1"),
    ).toEqual(["refactor the wrong module", "add tests", "fix the auth bug"]);
    expect(selectAgentSentMessages(undefined, "agent-1")).toEqual([]);
  });

  it("preserves older availability when an applied response leaves it unchanged", () => {
    initializeTestSession();
    const store = useSessionStore.getState();
    store.applyAgentTimelineResponseState("test-server", "agent-1", {
      items: [],
      head: [],
      range: { epoch: "epoch-1", startSeq: 200, endSeq: 240 },
      older: "available",
      newer: false,
      synchronized: true,
      acknowledgedClientMessageIds: [],
    });

    store.applyAgentTimelineResponseState("test-server", "agent-1", {
      items: [],
      head: [],
      range: { epoch: "epoch-1", startSeq: 200, endSeq: 240 },
      older: "unchanged",
      newer: false,
      synchronized: false,
      acknowledgedClientMessageIds: [],
    });

    expect(
      selectAgentTimelineState(useSessionStore.getState().sessions["test-server"], "agent-1"),
    ).toEqual({
      status: "synced",
      items: [],
      range: { epoch: "epoch-1", startSeq: 200, endSeq: 240 },
      older: "available",
      newer: "none",
    });
  });

  it("stores turn liveness transitions without duplicating their policy", () => {
    initializeTestSession();
    const store = useSessionStore.getState();
    applyTestTurn("test-server", "agent-1", {
      type: "snapshot",
      activeTurn: { turnId: "turn-1", startedAt: null },
    });
    expect(store.getSession("test-server")?.agents.get("agent-1")?.turn).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt: null,
      cancellationRequestId: null,
    });

    applyTestTurn("test-server", "agent-1", {
      type: "snapshot",
      activeTurn: null,
    });
    expect(store.getSession("test-server")?.agents.get("agent-1")?.turn).toEqual({
      phase: "idle",
      cancellationRequestId: null,
    });
  });
});

describe("what a loading agent pane waits on", () => {
  const session = () => useSessionStore.getState().sessions["test-server"];
  const wait = (agentId = "agent-1") => selectAgentLoadingWait(session(), agentId);

  it("waits on the cache for an agent until the cached directory is read", () => {
    initializeTestSession();

    expect(wait()).toEqual({ waitingFor: "agent", source: "cache" });
  });

  it("waits on the host for an agent the cached directory did not have", () => {
    initializeTestSession();
    useSessionStore.getState().markCachedDirectoryRestored("test-server");

    expect(wait()).toEqual({ waitingFor: "agent", source: "host" });
  });

  it("waits on the history cache for a cached agent once the directory is read", () => {
    initializeTestSession();
    useSessionStore
      .getState()
      .setAgents("test-server", new Map([["agent-1", createTestAgent("agent-1")]]));
    useSessionStore.getState().markCachedDirectoryRestored("test-server");

    expect(wait()).toEqual({ waitingFor: "history", source: "cache" });
  });

  it("waits on the host for history the cache did not have", () => {
    initializeTestSession();
    useSessionStore
      .getState()
      .setAgents("test-server", new Map([["agent-1", createTestAgent("agent-1")]]));
    useSessionStore.getState().markCachedTimelineRestored("test-server", "agent-1");

    expect(wait()).toEqual({ waitingFor: "history", source: "host" });
  });
});

describe("message submission ordering", () => {
  const agentId = "agent-1";
  const clientMessageId = "client-1";
  const startedAt = new Date("2026-07-31T10:00:01.000Z");
  const steps = [
    "accept",
    "canonical-row",
    "stream-open",
    "snapshot-idle",
    "snapshot-open",
    "stream-close",
  ] as const;

  function applyStep(step: (typeof steps)[number]): void {
    const store = useSessionStore.getState();
    if (step === "accept") {
      store.acceptAgentMessageSubmission("test-server", agentId, clientMessageId);
      return;
    }
    if (step === "canonical-row") {
      store.setAgentStreamState("test-server", agentId, {
        acknowledgedClientMessageIds: [clientMessageId],
      });
      return;
    }
    if (step === "stream-open") {
      applyTestTurn("test-server", agentId, {
        type: "stream_open",
        turn: { turnId: "turn-1", startedAt },
      });
      return;
    }
    if (step === "snapshot-open") {
      applyTestTurn("test-server", agentId, {
        type: "snapshot",
        activeTurn: { turnId: "turn-1", startedAt },
      });
      return;
    }
    if (step === "snapshot-idle") {
      applyTestTurn("test-server", agentId, {
        type: "snapshot",
        activeTurn: null,
      });
      return;
    }
    applyTestTurn("test-server", agentId, {
      type: "stream_close",
      turnId: "turn-1",
    });
  }

  it("keeps every ordering active until its canonical row and settles at quiescence", () => {
    const continuityViolations: string[] = [];
    const settlementViolations: string[] = [];

    for (const ordering of permutations(steps)) {
      useSessionStore.getState().clearSession("test-server");
      initializeTestSession();
      useSessionStore
        .getState()
        .beginAgentMessageSubmission("test-server", agentId, submittedMessage(clientMessageId));
      let canonicalObserved = false;

      for (const step of ordering) {
        applyStep(step);
        canonicalObserved ||= step === "canonical-row";
        const presentation = selectAgentTurnPresentation(
          useSessionStore.getState().sessions["test-server"],
          agentId,
        );
        if (!canonicalObserved && !presentation.isActive) {
          continuityViolations.push(`${ordering.join(" → ")}: inactive after ${step}`);
        }
      }

      const store = useSessionStore.getState();
      store.acceptAgentMessageSubmission("test-server", agentId, clientMessageId);
      store.setAgentStreamState("test-server", agentId, {
        acknowledgedClientMessageIds: [clientMessageId],
      });
      applyTestTurn("test-server", agentId, [
        { type: "stream_close", turnId: "turn-1" },
        { type: "snapshot", activeTurn: null },
      ]);
      const settled = selectAgentTurnPresentation(
        useSessionStore.getState().sessions["test-server"],
        agentId,
      );
      if (settled.isActive) settlementViolations.push(ordering.join(" → "));
    }

    expect({ continuityViolations, settlementViolations }).toEqual({
      continuityViolations: [],
      settlementViolations: [],
    });
  });

  it("publishes the optimistic row and active presentation in one store notification", () => {
    initializeTestSession();
    const notifications: Array<{ hasOptimisticRow: boolean; isActive: boolean }> = [];
    const unsubscribe = useSessionStore.subscribe((state) => {
      const session = state.sessions["test-server"];
      notifications.push({
        hasOptimisticRow:
          hasSubmittedMessage(session?.agentStreamTail.get(agentId), clientMessageId) === true,
        isActive: selectAgentTurnPresentation(session, agentId).isActive,
      });
    });

    useSessionStore
      .getState()
      .beginAgentMessageSubmission("test-server", agentId, submittedMessage(clientMessageId));
    unsubscribe();

    expect(notifications).toEqual([{ hasOptimisticRow: true, isActive: true }]);
  });

  it("keeps another unacknowledged submission active after one row is acknowledged", () => {
    initializeTestSession();
    const store = useSessionStore.getState();
    store.beginAgentMessageSubmission("test-server", agentId, submittedMessage(clientMessageId));
    store.beginAgentMessageSubmission("test-server", agentId, submittedMessage("client-2"));
    store.acceptAgentMessageSubmission("test-server", agentId, clientMessageId);
    store.setAgentStreamState("test-server", agentId, {
      acknowledgedClientMessageIds: [clientMessageId],
    });

    expect(
      selectAgentTurnPresentation(useSessionStore.getState().sessions["test-server"], agentId)
        .isActive,
    ).toBe(true);
  });

  it("reconciles a created-agent row without creating a submission transaction", () => {
    initializeTestSession();
    const message = submittedMessage(clientMessageId);

    const handedOff = useSessionStore
      .getState()
      .handoffCreatedAgentUserMessage("test-server", agentId, message);

    const session = useSessionStore.getState().sessions["test-server"];
    expect({
      handedOff,
      tail: session?.agentStreamTail.get(agentId),
      head: session?.agentStreamHead.get(agentId) ?? [],
      submissions: session?.messageSubmissions.get(agentId) ?? [],
    }).toEqual({
      handedOff: true,
      tail: [message],
      head: [],
      submissions: [],
    });
  });
});

describe("normalizeWorkspaceDescriptor", () => {
  it("normalizes workspace scripts and invalid activity timestamps", () => {
    const scripts = [
      {
        scriptName: "web",
        type: "service" as const,
        hostname: "web.paseo.localhost",
        port: 3000,
        proxyUrl: "http://web.paseo.localhost:6767",
        lifecycle: "running" as const,
        health: "healthy" as const,
        exitCode: null,
        terminalId: null,
      },
    ];
    const workspace = normalizeWorkspaceDescriptor({
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      archivingAt: null,
      status: "running",
      statusEnteredAt: null,
      activityAt: "not-a-date",
      diffStat: null,
      scripts,
    });

    expect(workspace.scripts).toEqual([
      {
        scriptName: "web",
        type: "service",
        hostname: "web.paseo.localhost",
        port: 3000,
        proxyUrl: "http://web.paseo.localhost:6767",
        lifecycle: "running",
        health: "healthy",
        exitCode: null,
        terminalId: null,
      },
    ]);
    expect(workspace.scripts).not.toBe(scripts);
  });

  it("canonicalizes the workspace directory and treats a blank one as empty", () => {
    const canonical = normalizeWorkspaceDescriptor({
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo/app/",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
    });
    expect(canonical.workspaceDirectory).toBe("/repo/app");

    const blank = normalizeWorkspaceDescriptor({
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "   ",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
    });
    expect(blank.workspaceDirectory).toBe("");
  });

  it("preserves informational workspace parentage", () => {
    const payload = {
      id: "child",
      parentWorkspaceId: "parent",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
    } as WorkspaceDescriptorPayload;

    const workspace = normalizeWorkspaceDescriptor(payload);

    expect(workspace.parentWorkspaceId).toBe("parent");
    expect(
      normalizeWorkspaceDescriptor({ ...payload, parentWorkspaceId: undefined }).parentWorkspaceId,
    ).toBeUndefined();
  });

  it("defaults missing scripts to an empty array", () => {
    const payload = {
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
    } as WorkspaceDescriptorPayload;

    const workspace = normalizeWorkspaceDescriptor(payload);

    expect(workspace.scripts).toEqual([]);
  });

  it("defaults missing archivingAt to null", () => {
    const payload = {
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      status: "done",
      activityAt: null,
      diffStat: null,
      scripts: [],
    } as unknown as WorkspaceDescriptorPayload;

    const workspace = normalizeWorkspaceDescriptor(payload);

    expect(workspace.archivingAt).toBeNull();
  });

  it("normalizes statusEnteredAt strings to Date and missing or null values to null", () => {
    const basePayload = {
      id: "1",
      projectId: "1",
      projectDisplayName: "Project 1",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "checkout",
      name: "main",
      status: "running",
      activityAt: null,
      diffStat: null,
      scripts: [],
    } satisfies Omit<WorkspaceDescriptorPayload, "statusEnteredAt" | "archivingAt">;

    const withString = normalizeWorkspaceDescriptor({
      ...basePayload,
      archivingAt: null,
      statusEnteredAt: "2026-05-12T09:30:00.000Z",
    });
    const withNull = normalizeWorkspaceDescriptor({
      ...basePayload,
      archivingAt: null,
      statusEnteredAt: null,
    });
    const missing = normalizeWorkspaceDescriptor({
      ...basePayload,
      archivingAt: null,
    } as unknown as WorkspaceDescriptorPayload);

    expect(withString.statusEnteredAt).toEqual(new Date("2026-05-12T09:30:00.000Z"));
    expect(withNull.statusEnteredAt).toBeNull();
    expect(missing.statusEnteredAt).toBeNull();
  });

  it("preserves project placement from workspace descriptor payloads", () => {
    const workspace = normalizeWorkspaceDescriptor({
      id: "1",
      projectId: "remote:github.com/acme/app",
      projectDisplayName: "acme/app",
      projectRootPath: "/repo/app",
      workspaceDirectory: "/repo/app",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      archivingAt: null,
      status: "done",
      statusEnteredAt: null,
      activityAt: null,
      diffStat: null,
      scripts: [],
      project: {
        projectKey: "remote:github.com/acme/app",
        projectName: "acme/app",
        checkout: {
          cwd: "/repo/app",
          isGit: true,
          currentBranch: "main",
          remoteUrl: "https://github.com/acme/app.git",
          worktreeRoot: "/repo/app",
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        },
      },
    });

    expect(workspace.project).toEqual({
      projectKey: "remote:github.com/acme/app",
      projectName: "acme/app",
      checkout: {
        cwd: "/repo/app",
        isGit: true,
        currentBranch: "main",
        remoteUrl: "https://github.com/acme/app.git",
        worktreeRoot: "/repo/app",
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      },
    });
  });
});

describe("mergeWorkspaces", () => {
  it("preserves scripts on merged workspace entries", () => {
    const store = useSessionStore.getState();
    store.initializeSession("test-server", null as unknown as DaemonClient);
    store.setWorkspaces(
      "test-server",
      new Map([["/repo/main", createWorkspace({ id: "/repo/main", scripts: [] })]]),
    );

    store.mergeWorkspaces("test-server", [
      createWorkspace({
        id: "/repo/main",
        scripts: [
          {
            scriptName: "web",
            type: "service",
            hostname: "web.paseo.localhost",
            port: 3000,
            proxyUrl: "http://web.paseo.localhost:6767",
            lifecycle: "running",
            health: "healthy",
            exitCode: null,
            terminalId: null,
          },
        ],
      }),
    ]);

    expect(store.getSession("test-server")?.workspaces.get("/repo/main")?.scripts).toEqual([
      {
        scriptName: "web",
        type: "service",
        hostname: "web.paseo.localhost",
        port: 3000,
        proxyUrl: "http://web.paseo.localhost:6767",
        lifecycle: "running",
        health: "healthy",
        exitCode: null,
        terminalId: null,
      },
    ]);
  });

  it("preserves identity when merging content-equal workspace descriptors", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const workspace = createWorkspace({ id: "/repo/main" });

    store.mergeWorkspaces("test-server", [workspace]);
    const first = getTestSessionReferences();

    const iterate = vi.spyOn(first.workspaces, Symbol.iterator);
    try {
      store.mergeWorkspaces("test-server", [{ ...workspace, scripts: [...workspace.scripts] }]);
      expect(iterate).not.toHaveBeenCalled();
    } finally {
      iterate.mockRestore();
    }
    const second = getTestSessionReferences();

    expect(second.sessions).toBe(first.sessions);
    expect(second.session).toBe(first.session);
    expect(second.workspaces).toBe(first.workspaces);
    expect(second.workspaces.get("/repo/main")).toBe(first.workspaces.get("/repo/main"));
  });

  it("preserves unaffected workspace entry identity when one workspace changes", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const workspaceA = createWorkspace({ id: "/repo/a", name: "main" });
    const workspaceB = createWorkspace({ id: "/repo/b", name: "feature" });

    store.mergeWorkspaces("test-server", [workspaceA, workspaceB]);
    const before = getTestSessionReferences();
    const beforeA = before.workspaces.get("/repo/a");
    const beforeB = before.workspaces.get("/repo/b");

    store.mergeWorkspaces("test-server", [{ ...workspaceA, status: "running" }]);
    const after = getTestSessionReferences();

    expect(after.sessions).not.toBe(before.sessions);
    expect(after.session).not.toBe(before.session);
    expect(after.workspaces).not.toBe(before.workspaces);
    expect(after.workspaces.get("/repo/a")).not.toBe(beforeA);
    expect(after.workspaces.get("/repo/b")).toBe(beforeB);
  });

  it("uses incoming null diff stat as authoritative", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const workspace = createWorkspace({
      id: "/repo/main",
      diffStat: { additions: 2, deletions: 1 },
    });
    store.mergeWorkspaces("test-server", [workspace]);
    const before = getTestSessionReferences();

    store.mergeWorkspaces("test-server", [{ ...workspace, diffStat: null }]);
    const after = getTestSessionReferences();

    expect(after.sessions).not.toBe(before.sessions);
    expect(after.session).not.toBe(before.session);
    expect(after.workspaces).not.toBe(before.workspaces);
    expect(after.workspaces.get(workspace.id)?.diffStat).toBeNull();
  });
});

describe("setWorkspaces", () => {
  it("keeps the equal prefix and follows incoming order after a change", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const first = createWorkspace({ id: "/repo/a" });
    const second = createWorkspace({ id: "/repo/b" });
    const third = createWorkspace({ id: "/repo/c" });
    store.setWorkspaces("test-server", new Map([first, second, third].map((row) => [row.id, row])));
    const renamed = { ...second, name: "new name" };
    store.setWorkspaces(
      "test-server",
      new Map([
        [first.id, { ...first }],
        [third.id, { ...third }],
        [second.id, renamed],
      ]),
    );
    const { workspaces } = getTestSessionReferences();
    expect([...workspaces.keys()]).toEqual([first.id, third.id, second.id]);
    expect(workspaces.get(first.id)).toBe(first);
    expect(workspaces.get(third.id)).toBe(third);
    expect(workspaces.get(second.id)).toBe(renamed);
  });

  it("preserves identity when replacing workspaces with content-equal entries", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const workspace = createWorkspace({ id: "/repo/main" });
    store.setWorkspaces("test-server", new Map([[workspace.id, workspace]]));
    const before = getTestSessionReferences();

    store.setWorkspaces(
      "test-server",
      new Map([[workspace.id, { ...workspace, scripts: [...workspace.scripts] }]]),
    );
    const after = getTestSessionReferences();

    expect(after.sessions).toBe(before.sessions);
    expect(after.session).toBe(before.session);
    expect(after.workspaces).toBe(before.workspaces);
    expect(after.workspaces.get(workspace.id)).toBe(before.workspaces.get(workspace.id));
  });
});

describe("removeWorkspace", () => {
  it("preserves identity when removing a missing workspace", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const workspace = createWorkspace({ id: "/repo/main" });
    store.setWorkspaces("test-server", new Map([[workspace.id, workspace]]));
    const before = getTestSessionReferences();

    store.removeWorkspace("test-server", "/repo/missing");
    const after = getTestSessionReferences();

    expect(after.sessions).toBe(before.sessions);
    expect(after.session).toBe(before.session);
    expect(after.workspaces).toBe(before.workspaces);
  });
});

describe("setAgentOverlay", () => {
  it("rolls back cleanly when an overlaid agent moves from agentDetails to agents mid-write", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const initial = { ...createTestAgent("agent-1"), thinkingOptionId: "low" };
    store.setAgentDetails("test-server", new Map([["agent-1", initial]]));

    // User edits thinking while the agent is only in agentDetails.
    store.setAgentOverlay("test-server", "agent-1", (agent) => ({
      ...agent,
      thinkingOptionId: "high",
    }));
    expect(
      useSessionStore.getState().sessions["test-server"]?.agentDetails.get("agent-1")
        ?.thinkingOptionId,
    ).toBe("high");

    // Directory accept promotes the agent into `agents`, then clears `agentDetails`.
    store.setAgents("test-server", new Map([["agent-1", initial]]));
    store.setAgentDetails("test-server", new Map());
    expect(
      useSessionStore.getState().sessions["test-server"]?.agents.get("agent-1")?.thinkingOptionId,
    ).toBe("high");

    // Write fails -> clearing the overlay rolls `agents` back to the daemon value ("low").
    store.setAgentOverlay("test-server", "agent-1", null);
    expect(
      useSessionStore.getState().sessions["test-server"]?.agents.get("agent-1")?.thinkingOptionId,
    ).toBe("low");
  });
});

describe("updateSessionServerInfo", () => {
  it("preserves and updates password status, auth mode, and permissions", () => {
    const store = useSessionStore.getState();
    initializeTestSession();

    store.updateSessionServerInfo("test-server", {
      serverId: "srv-1",
      hostname: "devbox",
      version: "0.19.0",
      passwordConfigured: false,
      passwordManagedByEnv: false,
      localCredentialAuth: true,
      permissions: ["daemon.manage", "access.manage"],
      features: { daemonPasswordManagement: true },
    });

    const first = useSessionStore.getState().sessions["test-server"]?.serverInfo;
    expect(first?.passwordConfigured).toBe(false);
    expect(first?.passwordManagedByEnv).toBe(false);
    expect(first?.localCredentialAuth).toBe(true);
    expect(first?.permissions).toEqual(["daemon.manage", "access.manage"]);

    // Content-equal update keeps session identity stable.
    const beforeSame = getTestSessionReferences();
    store.updateSessionServerInfo("test-server", {
      serverId: "srv-1",
      hostname: "devbox",
      version: "0.19.0",
      passwordConfigured: false,
      passwordManagedByEnv: false,
      localCredentialAuth: true,
      permissions: ["daemon.manage", "access.manage"],
      features: { daemonPasswordManagement: true },
    });
    expect(getTestSessionReferences().session).toBe(beforeSame.session);

    // Live password change propagates immediately.
    store.updateSessionServerInfo("test-server", {
      serverId: "srv-1",
      hostname: "devbox",
      version: "0.19.0",
      passwordConfigured: true,
      passwordManagedByEnv: false,
      localCredentialAuth: true,
      permissions: ["daemon.manage", "access.manage"],
      features: { daemonPasswordManagement: true },
    });
    const updated = useSessionStore.getState().sessions["test-server"]?.serverInfo;
    expect(updated?.passwordConfigured).toBe(true);
    expect(updated?.localCredentialAuth).toBe(true);
  });

  it("selects activeTurnId and supportsActiveTurnSteering for steer sends from agents and agentDetails", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const runningTurn = {
      phase: "open" as const,
      turnId: "turn-1",
      startedAt: new Date("2026-04-20T00:00:00.000Z"),
      cancellationRequestId: null,
    };
    const acpAgent: Agent = {
      ...createTestAgent("acp-agent"),
      status: "running",
      turn: runningTurn,
      capabilities: {
        ...createTestAgent("acp-agent").capabilities,
        supportsActiveTurnSteering: false,
      },
    };
    const detailAgent: Agent = {
      ...createTestAgent("detail-agent"),
      status: "running",
      turn: { ...runningTurn, turnId: "turn-detail" },
      capabilities: {
        ...createTestAgent("detail-agent").capabilities,
        supportsActiveTurnSteering: true,
      },
    };
    store.setAgents("test-server", new Map([[acpAgent.id, acpAgent]]));
    store.setAgentDetails("test-server", new Map([[detailAgent.id, detailAgent]]));

    const session = useSessionStore.getState().sessions["test-server"];
    expect(selectAgentOptimisticSteerContext(session, acpAgent.id, "steer")).toEqual({
      activeTurnId: "turn-1",
      supportsActiveTurnSteering: false,
    });
    expect(selectAgentOptimisticSteerContext(session, detailAgent.id, "steer")).toEqual({
      activeTurnId: "turn-detail",
      supportsActiveTurnSteering: true,
    });
    expect(selectAgentOptimisticSteerContext(session, acpAgent.id, "interrupt")).toEqual({});
  });
});

describe("overlay projection optimization and reference semantics", () => {
  it("preserves overlaid agent identity and avoids re-running overlays on unrelated changedAgentId updates", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const overlaidBase: Agent = { ...createTestAgent("agent-overlay"), thinkingOptionId: "low" };
    const other: Agent = { ...createTestAgent("agent-other"), title: "initial" };
    store.setAgents(
      "test-server",
      new Map<string, Agent>([
        [overlaidBase.id, overlaidBase],
        [other.id, other],
      ]),
    );

    const overlayFn = vi.fn((agent: Agent) => ({ ...agent, thinkingOptionId: "high" }));
    store.setAgentOverlay("test-server", overlaidBase.id, overlayFn);
    expect(overlayFn).toHaveBeenCalledTimes(1);

    const before = useSessionStore.getState().sessions["test-server"]!;
    const overlaidBefore = before.agents.get(overlaidBase.id);

    let returnedMap: Map<string, Agent> | null = null;
    store.setAgents(
      "test-server",
      (prev) => {
        const next = new Map(prev);
        next.set(other.id, { ...prev.get(other.id)!, title: "updated" });
        returnedMap = next;
        return next;
      },
      other.id,
    );

    const after = useSessionStore.getState().sessions["test-server"]!;
    expect(after.agents).toBe(returnedMap);
    expect(after.agents.get(overlaidBase.id)).toBe(overlaidBefore);
    expect(after.agents.get(overlaidBase.id)?.thinkingOptionId).toBe("high");
    expect(after.agents.get(other.id)?.title).toBe("updated");
    expect(after.agentOverlays).toBe(before.agentOverlays);
    expect(after.agentOverlayBases).toBe(before.agentOverlayBases);
    expect(getSessionAgentBase("test-server", overlaidBase.id)).toBe(overlaidBase);
    expect(overlayFn).toHaveBeenCalledTimes(1);
  });

  it("uses cached base view for updater without changedAgentId and avoids copying on no-op", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const overlaidBase: Agent = { ...createTestAgent("agent-overlay"), thinkingOptionId: "low" };
    const other: Agent = { ...createTestAgent("agent-other"), title: "initial" };
    store.setAgents(
      "test-server",
      new Map<string, Agent>([
        [overlaidBase.id, overlaidBase],
        [other.id, other],
      ]),
    );

    const overlayFn = vi.fn((agent: Agent) => ({ ...agent, thinkingOptionId: "high" }));
    store.setAgentOverlay("test-server", overlaidBase.id, overlayFn);
    const before = useSessionStore.getState().sessions["test-server"]!;

    // No-op updater sees the un-overlaid base value and does not copy `before.agents`.
    const iterateSpy = vi.spyOn(before.agents, Symbol.iterator);
    try {
      store.setAgents("test-server", (prev) => {
        expect(prev.get(overlaidBase.id)).toBe(overlaidBase);
        return prev;
      });
      expect(iterateSpy).not.toHaveBeenCalled();
    } finally {
      iterateSpy.mockRestore();
    }
    expect(useSessionStore.getState().sessions["test-server"]).toBe(before);

    // Unrelated update without changedAgentId sees base view, keeps overlaid entry identity, and skips overlay re-run.
    const overlaidBefore = before.agents.get(overlaidBase.id);
    store.setAgents("test-server", (prev) => {
      expect(prev.get(overlaidBase.id)).toBe(overlaidBase);
      const next = new Map(prev);
      next.set(other.id, { ...other, title: "v2" });
      return next;
    });

    const after = useSessionStore.getState().sessions["test-server"]!;
    expect(after.agents.get(overlaidBase.id)).toBe(overlaidBefore);
    expect(after.agents.get(other.id)?.title).toBe("v2");
    expect(after.agentOverlays).toBe(before.agentOverlays);
    expect(after.agentOverlayBases).toBe(before.agentOverlayBases);
    expect(overlayFn).toHaveBeenCalledTimes(1);
  });

  it("updates base and re-applies overlay when the overlaid agent itself changes", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const overlaidBase = {
      ...createTestAgent("agent-overlay"),
      thinkingOptionId: "low",
      title: "v1",
    };
    store.setAgents("test-server", new Map([[overlaidBase.id, overlaidBase]]));
    store.setAgentOverlay("test-server", overlaidBase.id, (agent) => ({
      ...agent,
      thinkingOptionId: "high",
    }));

    const updatedServerAgent = { ...overlaidBase, title: "v2" };
    store.setAgents(
      "test-server",
      (prev) => {
        // Even with changedAgentId === overlaidBase.id, updater must see the un-overlaid base.
        expect(prev.get(overlaidBase.id)).toBe(overlaidBase);
        const next = new Map(prev);
        next.set(overlaidBase.id, updatedServerAgent);
        return next;
      },
      overlaidBase.id,
    );

    const session = useSessionStore.getState().sessions["test-server"]!;
    expect(session.agents.get(overlaidBase.id)?.title).toBe("v2");
    expect(session.agents.get(overlaidBase.id)?.thinkingOptionId).toBe("high");
    expect(session.agentOverlayBases.get(overlaidBase.id)).toBe(updatedServerAgent);
  });

  it("drops overlay when an overlaid agent is removed, archived, or switches provider", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const a1 = { ...createTestAgent("a1"), thinkingOptionId: "low" };
    const a2 = { ...createTestAgent("a2"), thinkingOptionId: "low" };
    const a3 = { ...createTestAgent("a3"), thinkingOptionId: "low" };
    store.setAgents(
      "test-server",
      new Map([
        [a1.id, a1],
        [a2.id, a2],
        [a3.id, a3],
      ]),
    );
    for (const id of [a1.id, a2.id, a3.id]) {
      store.setAgentOverlay("test-server", id, (agent) => ({
        ...agent,
        thinkingOptionId: "high",
      }));
    }

    // Remove a1
    store.setAgents(
      "test-server",
      (prev) => {
        const next = new Map(prev);
        next.delete(a1.id);
        return next;
      },
      a1.id,
    );
    expect(useSessionStore.getState().sessions["test-server"]?.agentOverlays.has(a1.id)).toBe(
      false,
    );
    expect(useSessionStore.getState().sessions["test-server"]?.agentOverlayBases.has(a1.id)).toBe(
      false,
    );

    // Archive a2
    store.setAgents("test-server", (prev) => {
      const next = new Map(prev);
      next.set(a2.id, { ...prev.get(a2.id)!, archivedAt: new Date(1000) });
      return next;
    });
    const afterArchive = useSessionStore.getState().sessions["test-server"]!;
    expect(afterArchive.agentOverlays.has(a2.id)).toBe(false);
    expect(afterArchive.agents.get(a2.id)?.thinkingOptionId).toBe("low");

    // Provider switch on a3
    store.setAgents("test-server", (prev) => {
      const next = new Map(prev);
      next.set(a3.id, { ...prev.get(a3.id)!, provider: "claude" });
      return next;
    });
    const afterSwitch = useSessionStore.getState().sessions["test-server"]!;
    expect(afterSwitch.agentOverlays.has(a3.id)).toBe(false);
    expect(afterSwitch.agents.get(a3.id)?.provider).toBe("claude");
    expect(afterSwitch.agents.get(a3.id)?.thinkingOptionId).toBe("low");
  });

  it("does not mutate caller-provided Map when applying overlays directly", () => {
    const store = useSessionStore.getState();
    initializeTestSession();
    const base = { ...createTestAgent("a1"), thinkingOptionId: "low" };
    store.setAgents("test-server", new Map([[base.id, base]]));
    store.setAgentOverlay("test-server", base.id, (agent) => ({
      ...agent,
      thinkingOptionId: "high",
    }));

    const replacement = { ...base, title: "server-title" };
    const callerMap = new Map([[base.id, replacement]]);
    store.setAgents("test-server", callerMap);

    // Caller's Map must remain un-mutated.
    expect(callerMap.get(base.id)).toBe(replacement);
    expect(callerMap.get(base.id)?.thinkingOptionId).toBe("low");

    // Store's Map has the overlay applied.
    const session = useSessionStore.getState().sessions["test-server"]!;
    expect(session.agents).not.toBe(callerMap);
    expect(session.agents.get(base.id)?.title).toBe("server-title");
    expect(session.agents.get(base.id)?.thinkingOptionId).toBe("high");
  });

  it("reuses direct Map without copying when no overlay applies to it", () => {
    const a1 = createTestAgent("a1");
    const a2 = createTestAgent("a2");
    const overlays = new Map([["a1", (agent: Agent) => ({ ...agent, title: "overlaid" })]]);
    const bases = new Map([["a1", a1]]);
    const otherMap = new Map([["a1", a1]]);
    const incoming = new Map([["a2", a2]]);

    const result = projectAgentMapWithOverlays({
      current: new Map(),
      otherMap,
      updater: incoming,
      overlays,
      bases,
    });

    expect(result).not.toBeNull();
    expect(result!.agents).toBe(incoming);
    expect(result!.overlays).toBe(overlays);
    expect(result!.bases).toBe(bases);
  });
});

describe("server-info structural equality", () => {
  it("compares ServerCapabilities deeply with key-order and undefined tolerance", () => {
    expect(areServerCapabilitiesEqual(undefined, undefined)).toBe(true);
    expect(areServerCapabilitiesEqual(undefined, {})).toBe(false);
    expect(areServerCapabilitiesEqual({}, undefined)).toBe(false);
    expect(areServerCapabilitiesEqual({}, {})).toBe(true);

    const capsA = {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: false, reason: "missing api key" },
      },
      extraFlag: true,
      extraList: ["a", { nested: 1 }],
    };
    const capsSameDifferentOrder = {
      extraList: ["a", { nested: 1 }],
      extraFlag: true,
      voice: {
        voice: { reason: "missing api key", enabled: false },
        dictation: { reason: "", enabled: true },
      },
      omitted: undefined,
    };
    expect(areServerCapabilitiesEqual(capsA, capsA)).toBe(true);
    expect(areServerCapabilitiesEqual(capsA, capsSameDifferentOrder)).toBe(true);

    expect(
      areServerCapabilitiesEqual(capsA, {
        ...capsA,
        voice: {
          ...capsA.voice,
          dictation: { enabled: false, reason: "" },
        },
      }),
    ).toBe(false);
    expect(areServerCapabilitiesEqual(capsA, { ...capsA, extraFlag: false })).toBe(false);
    expect(areServerCapabilitiesEqual(capsA, { ...capsA, extraList: ["a", { nested: 2 }] })).toBe(
      false,
    );
    expect(areServerCapabilitiesEqual({ a: null }, { a: undefined })).toBe(false);
    expect(areServerCapabilitiesEqual({ a: [1, 2] }, { a: { "0": 1, "1": 2 } })).toBe(false);
  });

  it("compares ServerInfo features deeply including frameCodecs arrays", () => {
    expect(areServerInfoFeaturesEqual(undefined, undefined)).toBe(true);
    expect(areServerInfoFeaturesEqual(undefined, {})).toBe(false);
    expect(areServerInfoFeaturesEqual({}, undefined)).toBe(false);

    const featuresA = {
      plugins: true,
      tailscale: false,
      frameCodecs: ["zstd", "gzip"],
      workspaceLabels: true,
    };
    const featuresEqual = {
      workspaceLabels: true,
      frameCodecs: ["zstd", "gzip"],
      tailscale: false,
      plugins: true,
      networkTunnel: undefined,
    };
    expect(areServerInfoFeaturesEqual(featuresA, featuresA)).toBe(true);
    expect(areServerInfoFeaturesEqual(featuresA, featuresEqual)).toBe(true);
    expect(areServerInfoFeaturesEqual(featuresA, { ...featuresA, plugins: false })).toBe(false);
    expect(areServerInfoFeaturesEqual(featuresA, { ...featuresA, networkTunnel: true })).toBe(
      false,
    );
    expect(
      areServerInfoFeaturesEqual(featuresA, { ...featuresA, frameCodecs: ["gzip", "zstd"] }),
    ).toBe(false);
    expect(areServerInfoFeaturesEqual(featuresA, { ...featuresA, frameCodecs: ["zstd"] })).toBe(
      false,
    );
  });

  it("evaluates isSessionServerInfoUnchanged across all fields", () => {
    const currentServerInfo: DaemonServerInfo = {
      serverId: "srv-1",
      hostname: " devbox ",
      version: " 0.20.0 ",
      machineKind: " laptop ",
      desktopManaged: true,
      passwordConfigured: true,
      passwordManagedByEnv: false,
      localCredentialAuth: true,
      permissions: ["daemon.manage", "access.manage"],
      capabilities: {
        voice: {
          dictation: { enabled: true, reason: "" },
          voice: { enabled: false, reason: "disabled" },
        },
      },
      features: {
        plugins: true,
        frameCodecs: ["zstd", "gzip"],
      },
    };

    const baseInput = {
      currentServerInfo,
      nextServerId: "srv-1",
      nextHostname: "devbox",
      nextVersion: "0.20.0",
      nextMachineKind: "laptop",
      nextDesktopManaged: true,
      nextPasswordConfigured: true,
      nextPasswordManagedByEnv: false,
      nextLocalCredentialAuth: true,
      nextPermissions: ["daemon.manage", "access.manage"] as DaemonServerInfo["permissions"],
      nextCapabilities: {
        voice: {
          dictation: { enabled: true, reason: "" },
          voice: { enabled: false, reason: "disabled" },
        },
      },
      nextFeatures: {
        frameCodecs: ["zstd", "gzip"],
        plugins: true,
      },
    };

    expect(isSessionServerInfoUnchanged(baseInput)).toBe(true);
    expect(isSessionServerInfoUnchanged({ ...baseInput, currentServerInfo: null })).toBe(false);
    expect(isSessionServerInfoUnchanged({ ...baseInput, nextVersion: "0.20.1" })).toBe(false);
    expect(isSessionServerInfoUnchanged({ ...baseInput, nextPermissions: ["daemon.manage"] })).toBe(
      false,
    );
    expect(
      isSessionServerInfoUnchanged({
        ...baseInput,
        nextCapabilities: {
          voice: {
            dictation: { enabled: false, reason: "off" },
            voice: { enabled: false, reason: "disabled" },
          },
        },
      }),
    ).toBe(false);
    expect(
      isSessionServerInfoUnchanged({
        ...baseInput,
        nextFeatures: { plugins: true, frameCodecs: ["zstd"] },
      }),
    ).toBe(false);
  });
});
