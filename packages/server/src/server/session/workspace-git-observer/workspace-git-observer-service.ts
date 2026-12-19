import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import type pino from "pino";
import type { ProjectConfigStore } from "../../../utils/paseo-config-file.js";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "../../workspace-git-service.js";

const RECONCILE_BATCH_SIZE = 256;

interface WorkspaceCwdTarget {
  workspaceIds: Set<string>;
  gitWorkspaceIds: Set<string>;
  unsubscribeConfig: () => void;
  unsubscribeGit: (() => void) | null;
}

interface WorkspaceWatchState {
  cwd: string;
  isGit: boolean;
  lastBranchName: string | null;
}

export interface WorkspaceGitObserverMetrics {
  watchedDirectoryCount: number;
  workspaceRecordCount: number;
  subscriptionCount: number;
  forgeObservationCount: number;
}

export type ObservedWorkspaceInput = Pick<
  WorkspaceDescriptorPayload,
  "id" | "workspaceDirectory" | "workspaceKind"
>;

/**
 * Observes a workspace's git state on disk (via WorkspaceGitService) and its paseo.json
 * (via ProjectConfigStore), driving live update fan-out: branch-change notifications,
 * workspace-card refreshes, and checkout status updates. Filesystem subscriptions are keyed by
 * cwd while descriptor and branch state remain keyed by workspace id, so same-directory
 * workspace records share one watch without sharing identity or teardown lifetime.
 *
 * Branch changes reach `onBranchChanged` from two paths that share `lastBranchName`: the
 * on-disk snapshot listener (handleBranchSnapshot) and the workspace-emit loop's Git runtime
 * projection (recordDescriptorState). Both stay inside this module so the shared state is coherent.
 *
 * Every workspace, Git or not, watches its paseo.json through the daemon's ProjectConfigStore
 * and refreshes its workspace cards when the effective config changes.
 */
export interface WorkspaceGitObserverService {
  syncObservers(workspaces: Iterable<WorkspaceDescriptorPayload>): void;
  reconcileObservers(
    workspaces: Iterable<ObservedWorkspaceInput>,
    options?: { forgePoll?: Iterable<ObservedWorkspaceInput>; signal?: AbortSignal },
  ): Promise<void>;
  recordDescriptorState(workspaceId: string, workspace: WorkspaceDescriptorPayload | null): void;
  handleBranchSnapshot(cwd: string, branchName: string | null): void;
  isObservingCwd(cwd: string): boolean;
  isObservingGitCwd(cwd: string): boolean;
  isObservingForgeCwd(cwd: string): boolean;
  getMetrics(): WorkspaceGitObserverMetrics;
  removeForWorkspaceId(workspaceId: string): void;
  dispose(): void;
}

export function createWorkspaceGitObserverService(deps: {
  workspaceGitService: Pick<WorkspaceGitService, "registerWorkspace" | "observeForge">;
  projectConfigStore: Pick<ProjectConfigStore, "observe">;
  emitWorkspaceUpdateForCwd: (cwd: string) => Promise<void>;
  emitStatusUpdate: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => void;
  onSnapshot?: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => void;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  logger: pino.Logger;
}): WorkspaceGitObserverService {
  const {
    workspaceGitService,
    projectConfigStore,
    emitWorkspaceUpdateForCwd,
    emitStatusUpdate,
    onSnapshot,
    onBranchChanged,
    logger,
  } = deps;

  const cwdTargets = new Map<string, WorkspaceCwdTarget>();
  const workspaces = new Map<string, WorkspaceWatchState>();
  const forgeSubscriptions = new Map<string, () => void>();
  let activeReconcile: { touched: Set<string> } | undefined;

  function rememberDescriptorState(
    workspaceId: string,
    workspace: WorkspaceDescriptorPayload | null,
  ): void {
    const state = workspaces.get(workspaceId);
    if (!state?.isGit) {
      return;
    }
    const currentBranch = workspace?.gitRuntime?.currentBranch;
    if (currentBranch !== undefined) {
      state.lastBranchName = currentBranch;
    }
  }

  function removeGitMembership(workspaceId: string, state: WorkspaceWatchState): void {
    if (!state.isGit) {
      return;
    }
    state.isGit = false;
    state.lastBranchName = null;
    const target = cwdTargets.get(state.cwd);
    if (!target) {
      return;
    }
    target.gitWorkspaceIds.delete(workspaceId);
    if (target.gitWorkspaceIds.size === 0 && target.unsubscribeGit) {
      const unsubscribe = target.unsubscribeGit;
      target.unsubscribeGit = null;
      unsubscribe();
    }
  }

  function removeForWorkspaceId(workspaceId: string): void {
    const state = workspaces.get(workspaceId);
    if (!state) {
      return;
    }
    removeGitMembership(workspaceId, state);
    workspaces.delete(workspaceId);
    const target = cwdTargets.get(state.cwd);
    if (!target) {
      return;
    }
    target.workspaceIds.delete(workspaceId);
    if (target.workspaceIds.size === 0) {
      cwdTargets.delete(state.cwd);
      target.unsubscribeConfig();
    }
  }

  function handleBranchSnapshot(cwd: string, branchName: string | null): void {
    const target = cwdTargets.get(resolve(cwd));
    if (!target) {
      return;
    }

    for (const workspaceId of target.gitWorkspaceIds) {
      const state = workspaces.get(workspaceId);
      if (!state?.isGit) {
        continue;
      }
      const previousBranchName = state.lastBranchName;
      if (branchName === previousBranchName) {
        continue;
      }
      state.lastBranchName = branchName;
      onBranchChanged?.(workspaceId, previousBranchName, branchName);
    }
  }

  function syncObserver(cwd: string, options: { isGit: boolean; workspaceId: string }): void {
    const normalizedCwd = resolve(cwd);
    const existingState = workspaces.get(options.workspaceId);
    if (existingState && existingState.cwd !== normalizedCwd) {
      removeForWorkspaceId(options.workspaceId);
    }

    let target = cwdTargets.get(normalizedCwd);
    if (!target) {
      const unsubscribeConfig = projectConfigStore.observe({
        repoRoot: normalizedCwd,
        onChange: () => {
          void emitWorkspaceUpdateForCwd(normalizedCwd).catch((error) => {
            logger.warn(
              { err: error, cwd: normalizedCwd },
              "Failed to emit workspace update after paseo.json change",
            );
          });
        },
      });
      target = {
        workspaceIds: new Set<string>(),
        gitWorkspaceIds: new Set<string>(),
        unsubscribeConfig,
        unsubscribeGit: null,
      };
      cwdTargets.set(normalizedCwd, target);
    }
    target.workspaceIds.add(options.workspaceId);

    let state = workspaces.get(options.workspaceId);
    if (!state) {
      state = {
        cwd: normalizedCwd,
        isGit: false,
        lastBranchName: null,
      };
      workspaces.set(options.workspaceId, state);
    }

    if (!options.isGit) {
      removeGitMembership(options.workspaceId, state);
      return;
    }

    state.isGit = true;
    target.gitWorkspaceIds.add(options.workspaceId);
    if (target.unsubscribeGit) {
      return;
    }

    let subscription: ReturnType<WorkspaceGitService["registerWorkspace"]>;
    try {
      subscription = workspaceGitService.registerWorkspace({ cwd: normalizedCwd }, (snapshot) => {
        handleBranchSnapshot(normalizedCwd, snapshot.git.currentBranch ?? null);
        onSnapshot?.(normalizedCwd, snapshot);
        void emitWorkspaceUpdateForCwd(normalizedCwd).catch((error) => {
          logger.warn(
            { err: error, cwd: normalizedCwd },
            "Failed to emit workspace update after git branch snapshot",
          );
        });
        emitStatusUpdate(normalizedCwd, snapshot);
      });
    } catch (error) {
      removeGitMembership(options.workspaceId, state);
      throw error;
    }
    target.unsubscribeGit = subscription.unsubscribe;
  }

  function ensureForgeObserver(normalizedCwd: string): void {
    if (forgeSubscriptions.has(normalizedCwd)) {
      return;
    }
    const subscription = workspaceGitService.observeForge({ cwd: normalizedCwd }, (snapshot) => {
      onSnapshot?.(normalizedCwd, snapshot);
      void emitWorkspaceUpdateForCwd(normalizedCwd).catch((error) => {
        logger.warn(
          { err: error, cwd: normalizedCwd },
          "Failed to emit workspace update after forge PR snapshot",
        );
      });
      emitStatusUpdate(normalizedCwd, snapshot);
    });
    forgeSubscriptions.set(normalizedCwd, subscription.unsubscribe);
  }

  function syncObservers(descriptors: Iterable<WorkspaceDescriptorPayload>): void {
    for (const workspace of descriptors) {
      activeReconcile?.touched.add(workspace.id);
      syncObserver(workspace.workspaceDirectory, {
        isGit: workspace.workspaceKind !== "directory",
        workspaceId: workspace.id,
      });
      rememberDescriptorState(workspace.id, workspace);
    }
  }

  function isObservingGitCwd(cwd: string): boolean {
    const target = cwdTargets.get(resolve(cwd));
    return Boolean(target?.unsubscribeGit);
  }

  function collectForgeCwds(
    forgePoll: Iterable<ObservedWorkspaceInput>,
    liveGitCwds: ReadonlySet<string>,
  ): Set<string> {
    const desiredForgeCwds = new Set<string>();
    for (const workspace of forgePoll) {
      if (workspace.workspaceKind === "directory") {
        continue;
      }
      const normalizedCwd = resolve(workspace.workspaceDirectory);
      if (!liveGitCwds.has(normalizedCwd)) {
        desiredForgeCwds.add(normalizedCwd);
      }
    }
    return desiredForgeCwds;
  }

  function pruneForgeObservers(desired: ReadonlySet<string>): void {
    for (const [cwd, unsubscribe] of forgeSubscriptions) {
      if (!desired.has(cwd)) {
        forgeSubscriptions.delete(cwd);
        unsubscribe();
      }
    }
  }

  function syncReconcileTarget(
    workspace: ObservedWorkspaceInput,
    touched: ReadonlySet<string>,
  ): void {
    if (touched.has(workspace.id)) return;
    syncObserver(workspace.workspaceDirectory, {
      isGit: workspace.workspaceKind !== "directory",
      workspaceId: workspace.id,
    });
  }

  return {
    async reconcileObservers(nextWorkspaces, options) {
      const signal = options?.signal;
      if (signal?.aborted) return;
      const run = { touched: new Set<string>() };
      activeReconcile = run;
      const isCurrent = () => activeReconcile === run && !signal?.aborted;
      let processed = 0;
      let deadline = 0;
      const shouldYield = () =>
        ++processed % RECONCILE_BATCH_SIZE === 0 && performance.now() >= deadline;
      const yieldAndCheck = async () => {
        await setImmediate();
        deadline = performance.now() + 8;
        return isCurrent();
      };
      try {
        const retainedLive = new Map<string, ObservedWorkspaceInput>();
        const liveGitCwds = new Set<string>();
        for (const workspace of nextWorkspaces) {
          retainedLive.set(workspace.id, workspace);
          if (workspace.workspaceKind !== "directory") {
            liveGitCwds.add(resolve(workspace.workspaceDirectory));
          }
          if (shouldYield() && !(await yieldAndCheck())) return;
        }
        const desiredForgeCwds = collectForgeCwds(options?.forgePoll ?? [], liveGitCwds);

        // Attach new live watches and Forge-only polls before releasing old ones so upgrades
        // (Forge-only -> full watch) and downgrades (full watch -> Forge-only) overlap briefly
        // and keep the underlying batched Forge PR poll uninterrupted.
        for (const workspace of retainedLive.values()) {
          syncReconcileTarget(workspace, run.touched);
          if (shouldYield() && !(await yieldAndCheck())) return;
        }
        for (const cwd of desiredForgeCwds) {
          ensureForgeObserver(cwd);
        }
        for (const workspaceId of workspaces.keys()) {
          if (!retainedLive.has(workspaceId) && !run.touched.has(workspaceId)) {
            removeForWorkspaceId(workspaceId);
          }
          if (shouldYield() && !(await yieldAndCheck())) return;
        }
        pruneForgeObservers(desiredForgeCwds);
      } finally {
        if (activeReconcile === run) activeReconcile = undefined;
      }
    },
    syncObservers,
    recordDescriptorState(workspaceId, nextWorkspace) {
      const state = workspaces.get(workspaceId);
      const newBranchName = nextWorkspace?.gitRuntime?.currentBranch;
      if (state?.isGit && onBranchChanged && newBranchName !== undefined) {
        if (newBranchName !== state.lastBranchName) {
          onBranchChanged(workspaceId, state.lastBranchName, newBranchName);
        }
      }
      rememberDescriptorState(workspaceId, nextWorkspace);
    },

    handleBranchSnapshot,

    isObservingCwd(cwd: string): boolean {
      return cwdTargets.has(resolve(cwd));
    },

    isObservingGitCwd,

    isObservingForgeCwd(cwd: string): boolean {
      const normalized = resolve(cwd);
      return forgeSubscriptions.has(normalized) || isObservingGitCwd(normalized);
    },

    getMetrics() {
      let watchedDirectoryCount = 0;
      let subscriptionCount = 0;
      for (const target of cwdTargets.values()) {
        if (target.gitWorkspaceIds.size > 0) watchedDirectoryCount += 1;
        if (target.unsubscribeGit) subscriptionCount += 1;
      }
      let workspaceRecordCount = 0;
      for (const state of workspaces.values()) {
        if (state.isGit) workspaceRecordCount += 1;
      }
      return {
        watchedDirectoryCount,
        workspaceRecordCount,
        subscriptionCount,
        forgeObservationCount: forgeSubscriptions.size,
      };
    },

    removeForWorkspaceId(workspaceId) {
      activeReconcile?.touched.add(workspaceId);
      removeForWorkspaceId(workspaceId);
    },

    dispose() {
      activeReconcile = undefined;
      for (const unsubscribe of forgeSubscriptions.values()) {
        unsubscribe();
      }
      forgeSubscriptions.clear();
      for (const target of cwdTargets.values()) {
        target.unsubscribeGit?.();
        target.unsubscribeConfig();
      }
      cwdTargets.clear();
      workspaces.clear();
    },
  };
}
