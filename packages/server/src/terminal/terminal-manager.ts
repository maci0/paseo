import {
  replayTerminal,
  type TerminalReplaySink,
  type TerminalReplayMetadata,
  type TerminalReplayOptions,
} from "./terminal-replay.js";
import { TerminalWorkspaceIndex } from "./terminal-workspace-index.js";
import type {
  LocalTerminalSession,
  TerminalActivityTransition,
  TerminalSession,
} from "./terminal.js";
import { type CaptureTerminalLinesResult } from "./terminal-capture.js";
import { randomBytes, randomUUID } from "node:crypto";
import { resolve, sep } from "node:path";
import { assertAbsolutePath, isSameOrDescendantPath } from "../server/path-utils.js";
import type { TerminalDefaultColors } from "@getpaseo/protocol/messages";
import type { TerminalActivity, TerminalActivityState } from "@getpaseo/protocol/terminal-activity";
import { deriveTerminalActivityStatusBucket } from "@getpaseo/protocol/terminal-activity";

let terminalModulePromise: Promise<typeof import("./terminal.js")> | undefined;

function loadTerminalModule(): Promise<typeof import("./terminal.js")> {
  terminalModulePromise ??= import("./terminal.js");
  return terminalModulePromise;
}

export interface TerminalListItem {
  id: string;
  name: string;
  cwd: string;
  workspaceId: string;
  title?: string;
  activity: TerminalActivity | null;
}

export interface TerminalsChangedEvent {
  cwd: string;
  workspaceId?: string;
  terminals: TerminalListItem[];
}

export type TerminalsChangedListener = (input: TerminalsChangedEvent) => void;

export interface TerminalActivityTransitionEvent {
  terminalId: string;
  name: string;
  cwd: string;
  workspaceId: string;
  activity: TerminalActivity | null;
  previous: TerminalActivity | null;
}

export type TerminalActivityListener = (event: TerminalActivityTransitionEvent) => void;

export interface TerminalWorkspaceContributionChangedEvent {
  terminalId: string;
  cwd: string;
  workspaceId: string;
}

export type TerminalWorkspaceContributionChangedListener = (
  event: TerminalWorkspaceContributionChangedEvent,
) => void;

/**
 * Who asked for a terminal: an agent's Paseo tool, a `paseo.json` script or service, or a
 * `paseo.json` worktree terminal; anything else is a client. `input` is the command Paseo types
 * into the shell once it starts.
 */
export interface TerminalOrigin {
  source: "client" | "agent" | "script" | "worktree";
  input?: string;
}

export interface TerminalManager {
  /**
   * Set when this host's terminals cannot be served at all (a worker from a newer Paseo holds
   * them). Callers that answer terminal requests report it instead of an empty list.
   */
  getUnavailableError?(): Error | null;
  getTerminals(cwd: string, options?: { workspaceId?: string }): Promise<TerminalSession[]>;
  createTerminal(options: {
    /** Where the terminal comes from, for plugins' `terminal.create.before` hooks. */
    origin?: TerminalOrigin;
    id?: string;
    cwd: string;
    workspaceId: string;
    name?: string;
    title?: string;
    env?: Record<string, string>;
    defaultColors?: TerminalDefaultColors;
    command?: string;
    args?: string[];
    rows?: number;
    cols?: number;
    activityToken?: string;
    activityUrl?: string | null;
    baseEnv?: Record<string, string>;
    paseoCliPath?: string | null;
  }): Promise<TerminalSession>;
  registerCwdEnv(options: { cwd: string; env: Record<string, string> }): void;
  validateTerminalActivityToken(terminalId: string, token: string): "valid" | "unknown" | "invalid";
  getTerminal(id: string): TerminalSession | undefined;
  replayTerminal(
    id: string,
    options: TerminalReplayOptions | undefined,
    sink: TerminalReplaySink,
  ): Promise<TerminalReplayMetadata | null>;
  setTerminalTitle(id: string, title: string): Promise<boolean>;
  setTerminalActivity(id: string, state: TerminalActivityState): Promise<boolean>;
  clearTerminalAttention(id: string): Promise<boolean>;
  killTerminal(id: string): void;
  killTerminalAndWait(
    id: string,
    options?: { gracefulTimeoutMs?: number; forceTimeoutMs?: number },
  ): Promise<void>;
  captureTerminal(
    id: string,
    options?: { start?: number; end?: number; stripAnsi?: boolean },
  ): Promise<CaptureTerminalLinesResult>;
  listDirectories(): string[];
  listTerminalSessions?(workspaceId?: string): TerminalSession[];
  terminalSessionCount?(): number;
  killAll(): void;
  subscribeTerminalsChanged(listener: TerminalsChangedListener): () => void;
  subscribeTerminalActivity(listener: TerminalActivityListener): () => void;
  subscribeTerminalWorkspaceContributionChanged(
    listener: TerminalWorkspaceContributionChangedListener,
  ): () => void;
}

export interface TerminalManagerOptions {
  getTerminalActivityUrl?: () => string | null;
}

/** The in-process manager the terminal worker runs: it owns each PTY, so it knows its pid. */
export interface LocalTerminalManager extends TerminalManager {
  createTerminal(
    options: Parameters<TerminalManager["createTerminal"]>[0],
  ): Promise<LocalTerminalSession>;
  getTerminal(id: string): LocalTerminalSession | undefined;
  getTerminalProcessId(id: string): number | null;
  getTerminalActivityToken(id: string): string | null;
}

/** Enumerate each terminal once, including terminals in nested directories. */
export async function listAllTerminalSessions(
  manager: Pick<TerminalManager, "listTerminalSessions" | "listDirectories" | "getTerminals">,
  workspaceId?: string,
): Promise<TerminalSession[]> {
  if (manager.listTerminalSessions) return manager.listTerminalSessions(workspaceId);
  const lists = await Promise.all(
    manager.listDirectories().map((cwd) => manager.getTerminals(cwd)),
  );
  const sessions = lists
    .flat()
    .filter((session) => workspaceId === undefined || session.workspaceId === workspaceId);
  return [...new Map(sessions.map((session) => [session.id, session])).values()];
}

function createActivityToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createTerminalManager(
  managerOptions: TerminalManagerOptions = {},
): LocalTerminalManager {
  const terminalsByCwd = new Map<string, TerminalSession[]>();
  const terminalsById = new Map<string, LocalTerminalSession>();
  const terminalsByWorkspace = new TerminalWorkspaceIndex();
  const terminalExitUnsubscribeById = new Map<string, () => void>();
  const terminalTitleUnsubscribeById = new Map<string, () => void>();
  const terminalActivityUnsubscribeById = new Map<string, () => void>();
  const terminalActivityTokenById = new Map<string, string>();
  const terminalsChangedListeners = new Set<TerminalsChangedListener>();
  const terminalActivityListeners = new Set<TerminalActivityListener>();
  const terminalWorkspaceContributionChangedListeners =
    new Set<TerminalWorkspaceContributionChangedListener>();
  const defaultEnvByRootCwd = new Map<string, Record<string, string>>();

  function removeSessionById(id: string, options: { kill: boolean }): void {
    const session = terminalsById.get(id);
    if (!session) {
      return;
    }

    const unsubscribeExit = terminalExitUnsubscribeById.get(id);
    if (unsubscribeExit) {
      unsubscribeExit();
      terminalExitUnsubscribeById.delete(id);
    }
    const unsubscribeTitle = terminalTitleUnsubscribeById.get(id);
    if (unsubscribeTitle) {
      unsubscribeTitle();
      terminalTitleUnsubscribeById.delete(id);
    }
    const unsubscribeActivity = terminalActivityUnsubscribeById.get(id);
    if (unsubscribeActivity) {
      unsubscribeActivity();
      terminalActivityUnsubscribeById.delete(id);
    }

    terminalsById.delete(id);
    terminalsByWorkspace.delete(session);
    terminalActivityTokenById.delete(id);

    const terminals = terminalsByCwd.get(session.cwd);
    if (terminals) {
      const index = terminals.findIndex((terminal) => terminal.id === id);
      if (index !== -1) {
        terminals.splice(index, 1);
      }
      if (terminals.length === 0) {
        terminalsByCwd.delete(session.cwd);
      }
    }

    if (options.kill) {
      session.kill();
    }

    const previousActivity = session.getActivity();
    const previousBucket = deriveTerminalActivityStatusBucket(previousActivity);
    if (previousBucket !== null) {
      emitTerminalWorkspaceContributionChanged({
        terminalId: session.id,
        cwd: session.cwd,
        workspaceId: session.workspaceId,
      });
    }

    emitTerminalsChanged({ cwd: session.cwd, workspaceId: session.workspaceId });
  }

  // Re-fetch the bucket at insert time: a concurrent create for this cwd may
  // have installed its own array while this one was spawning, and pushing
  // into a pre-await array would silently drop that terminal.
  function addSessionToBucket(cwd: string, session: LocalTerminalSession): void {
    const terminals = terminalsByCwd.get(cwd) ?? [];
    terminals.push(session);
    terminalsByCwd.set(cwd, terminals);
  }

  function resolveDefaultEnvForCwd(cwd: string): Record<string, string> | undefined {
    const normalizedCwd = resolve(cwd);
    let bestMatchRoot: string | null = null;

    for (const rootCwd of defaultEnvByRootCwd.keys()) {
      const matches = normalizedCwd === rootCwd || normalizedCwd.startsWith(`${rootCwd}${sep}`);
      if (!matches) {
        continue;
      }
      if (!bestMatchRoot || rootCwd.length > bestMatchRoot.length) {
        bestMatchRoot = rootCwd;
      }
    }

    return bestMatchRoot ? defaultEnvByRootCwd.get(bestMatchRoot) : undefined;
  }

  function registerSession(session: LocalTerminalSession): LocalTerminalSession {
    terminalsById.set(session.id, session);
    terminalsByWorkspace.add(session);
    const unsubscribeExit = session.onExit(() => {
      removeSessionById(session.id, { kill: false });
    });
    const unsubscribeTitle = session.onTitleChange(() => {
      emitTerminalsChanged({ cwd: session.cwd, workspaceId: session.workspaceId });
    });
    const unsubscribeActivity = session.onActivityChange((transition) => {
      emitTerminalActivityTransition({ session, transition });
      emitTerminalsChanged({ cwd: session.cwd, workspaceId: session.workspaceId });
      const previousBucket = deriveTerminalActivityStatusBucket(transition.previous);
      const nextBucket = deriveTerminalActivityStatusBucket(transition.activity);
      if (previousBucket !== nextBucket) {
        emitTerminalWorkspaceContributionChanged({
          terminalId: session.id,
          cwd: session.cwd,
          workspaceId: session.workspaceId,
        });
      }
    });
    terminalExitUnsubscribeById.set(session.id, unsubscribeExit);
    terminalTitleUnsubscribeById.set(session.id, unsubscribeTitle);
    terminalActivityUnsubscribeById.set(session.id, unsubscribeActivity);
    return session;
  }

  function toTerminalListItem(input: { session: TerminalSession }): TerminalListItem {
    return {
      id: input.session.id,
      name: input.session.name,
      cwd: input.session.cwd,
      workspaceId: input.session.workspaceId,
      title: input.session.getTitle(),
      activity: input.session.getActivity(),
    };
  }

  function emitTerminalsChanged(input: { cwd: string; workspaceId?: string }): void {
    if (terminalsChangedListeners.size === 0) {
      return;
    }

    const terminals = (terminalsByCwd.get(input.cwd) ?? []).map((session) =>
      toTerminalListItem({ session }),
    );
    const event: TerminalsChangedEvent = {
      ...input,
      terminals,
    };

    for (const listener of terminalsChangedListeners) {
      try {
        listener(event);
      } catch {
        // no-op
      }
    }
  }

  function emitTerminalActivityTransition(input: {
    session: TerminalSession;
    transition: TerminalActivityTransition;
  }): void {
    if (terminalActivityListeners.size === 0) {
      return;
    }
    const event: TerminalActivityTransitionEvent = {
      terminalId: input.session.id,
      name: input.session.name,
      cwd: input.session.cwd,
      workspaceId: input.session.workspaceId,
      activity: input.transition.activity,
      previous: input.transition.previous,
    };
    for (const listener of terminalActivityListeners) {
      try {
        listener(event);
      } catch {
        // no-op
      }
    }
  }

  function emitTerminalWorkspaceContributionChanged(
    event: TerminalWorkspaceContributionChangedEvent,
  ): void {
    for (const listener of terminalWorkspaceContributionChangedListeners) {
      try {
        listener(event);
      } catch {
        // no-op
      }
    }
  }

  return {
    async getTerminals(
      cwd: string,
      options?: { workspaceId?: string },
    ): Promise<TerminalSession[]> {
      assertAbsolutePath(cwd);
      if (options?.workspaceId !== undefined) {
        return terminalsByWorkspace
          .list(options.workspaceId)
          .filter((session) => isSameOrDescendantPath(cwd, session.cwd));
      }

      // Terminals are bucketed by exact cwd, but an agent can open a terminal in
      // a subdirectory of the workspace. A query for the workspace root must
      // surface those too, so aggregate every bucket at or below `cwd`.
      const sessions: TerminalSession[] = [];
      for (const [bucketCwd, bucketSessions] of terminalsByCwd) {
        if (isSameOrDescendantPath(cwd, bucketCwd)) {
          sessions.push(...bucketSessions);
        }
      }

      return sessions;
    },

    async createTerminal(options: {
      id?: string;
      cwd: string;
      workspaceId: string;
      name?: string;
      title?: string;
      env?: Record<string, string>;
      defaultColors?: TerminalDefaultColors;
      command?: string;
      args?: string[];
      rows?: number;
      cols?: number;
      activityToken?: string;
      activityUrl?: string | null;
      baseEnv?: Record<string, string>;
      paseoCliPath?: string | null;
    }): Promise<LocalTerminalSession> {
      assertAbsolutePath(options.cwd);

      const terminals = terminalsByCwd.get(options.cwd) ?? [];
      const defaultName = `Terminal ${terminals.length + 1}`;
      const inheritedEnv = resolveDefaultEnvForCwd(options.cwd);
      const mergedEnv =
        inheritedEnv || options.env ? { ...inheritedEnv, ...options.env } : undefined;
      const terminalId = options.id ?? randomUUID();
      const activityToken = options.activityToken ?? createActivityToken();
      const terminalActivityUrl =
        options.activityUrl === undefined
          ? (managerOptions.getTerminalActivityUrl?.() ?? null)
          : options.activityUrl;
      const activityEnv = {
        PASEO_TERMINAL_ID: terminalId,
        PASEO_ACTIVITY_TOKEN: activityToken,
        ...(terminalActivityUrl ? { PASEO_TERMINAL_ACTIVITY_URL: terminalActivityUrl } : {}),
      };
      terminalActivityTokenById.set(terminalId, activityToken);
      let session: LocalTerminalSession;
      try {
        const { createTerminal } = await loadTerminalModule();
        session = registerSession(
          await createTerminal({
            id: terminalId,
            cwd: options.cwd,
            workspaceId: options.workspaceId,
            defaultColors: options.defaultColors,
            name: options.name ?? defaultName,
            ...(options.title ? { title: options.title } : {}),
            ...(options.command ? { command: options.command } : {}),
            ...(options.args ? { args: options.args } : {}),
            ...(options.rows !== undefined ? { rows: options.rows } : {}),
            ...(options.cols !== undefined ? { cols: options.cols } : {}),
            ...(mergedEnv ? { env: mergedEnv } : {}),
            ...(options.baseEnv ? { baseEnv: options.baseEnv } : {}),
            ...(options.paseoCliPath === undefined ? {} : { paseoCliPath: options.paseoCliPath }),
            activityEnv,
          }),
        );
      } catch (error) {
        terminalActivityTokenById.delete(terminalId);
        throw error;
      }

      addSessionToBucket(options.cwd, session);
      emitTerminalsChanged({ cwd: options.cwd, workspaceId: session.workspaceId });

      return session;
    },

    registerCwdEnv(options: { cwd: string; env: Record<string, string> }): void {
      assertAbsolutePath(options.cwd);
      defaultEnvByRootCwd.set(resolve(options.cwd), { ...options.env });
    },

    validateTerminalActivityToken(
      terminalId: string,
      token: string,
    ): "valid" | "unknown" | "invalid" {
      const expected = terminalActivityTokenById.get(terminalId);
      if (!expected) {
        return "unknown";
      }
      return expected === token ? "valid" : "invalid";
    },

    getTerminal(id: string): LocalTerminalSession | undefined {
      return terminalsById.get(id);
    },

    getTerminalProcessId(id: string): number | null {
      return terminalsById.get(id)?.pid ?? null;
    },

    getTerminalActivityToken(id: string): string | null {
      return terminalActivityTokenById.get(id) ?? null;
    },

    async replayTerminal(id, options, sink) {
      const session = terminalsById.get(id);
      return session ? replayTerminal(session, options, sink) : null;
    },

    async setTerminalTitle(id: string, title: string): Promise<boolean> {
      const session = terminalsById.get(id);
      if (!session) {
        return false;
      }

      session.setTitle(title);
      return true;
    },

    async setTerminalActivity(id: string, state: TerminalActivityState): Promise<boolean> {
      const session = terminalsById.get(id);
      if (!session) {
        return false;
      }

      session.setActivity(state);
      return true;
    },

    async clearTerminalAttention(id: string): Promise<boolean> {
      const session = terminalsById.get(id);
      if (!session) {
        return false;
      }

      return session.clearActivityAttention();
    },

    killTerminal(id: string): void {
      removeSessionById(id, { kill: true });
    },

    async killTerminalAndWait(
      id: string,
      options?: { gracefulTimeoutMs?: number; forceTimeoutMs?: number },
    ): Promise<void> {
      const session = terminalsById.get(id);
      if (!session) {
        return;
      }
      try {
        await session.killAndWait(options);
      } finally {
        removeSessionById(id, { kill: false });
      }
    },

    async captureTerminal(
      id: string,
      options?: { start?: number; end?: number; stripAnsi?: boolean },
    ): Promise<CaptureTerminalLinesResult> {
      const session = terminalsById.get(id);
      if (!session) {
        return {
          lines: [],
          totalLines: 0,
        };
      }
      return session.captureLines(options);
    },

    listTerminalSessions(workspaceId?: string): TerminalSession[] {
      return workspaceId === undefined
        ? [...terminalsById.values()]
        : terminalsByWorkspace.list(workspaceId);
    },

    terminalSessionCount(): number {
      return terminalsById.size;
    },

    listDirectories(): string[] {
      return Array.from(terminalsByCwd.keys());
    },

    killAll(): void {
      for (const id of Array.from(terminalsById.keys())) {
        removeSessionById(id, { kill: true });
      }
    },

    subscribeTerminalsChanged(listener: TerminalsChangedListener): () => void {
      terminalsChangedListeners.add(listener);
      return () => {
        terminalsChangedListeners.delete(listener);
      };
    },

    subscribeTerminalActivity(listener: TerminalActivityListener): () => void {
      terminalActivityListeners.add(listener);
      return () => {
        terminalActivityListeners.delete(listener);
      };
    },

    subscribeTerminalWorkspaceContributionChanged(
      listener: TerminalWorkspaceContributionChangedListener,
    ): () => void {
      terminalWorkspaceContributionChangedListeners.add(listener);
      return () => {
        terminalWorkspaceContributionChangedListeners.delete(listener);
      };
    },
  };
}
