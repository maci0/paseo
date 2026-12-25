import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Options, Query, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

import {
  createProviderEnvSpec,
  type ProviderRuntimeSettings,
} from "../../provider-launch-config.js";
import { buildSelfNodeCommand, createExternalProcessEnv } from "../../../paseo-env.js";
import { execCommand, spawnProcess } from "../../../../utils/spawn.js";
import { applyLaunchWrap } from "../../../../utils/launch-wrap.js";
import type { AgentLaunchContext } from "../../agent-sdk-types.js";

// Keep the raw SDK query import in this module only. Claude process launch behavior
// must stay shared between production and tests so Windows .cmd/.bat handling cannot
// diverge from the daemon path.

type ClaudeAgentSdkModule = typeof import("@anthropic-ai/claude-agent-sdk");

export type ClaudeOptions = Options;
export type ClaudeQueryInput = Parameters<ClaudeAgentSdkModule["query"]>[0] & {
  options: ClaudeOptions;
};
export type ClaudeQueryFactory = (input: ClaudeQueryInput) => Query;

let cachedSdkPromise: Promise<ClaudeAgentSdkModule> | null = null;
let cachedQueryFn: ClaudeQueryFactory | null = null;

function loadClaudeSdk(): Promise<ClaudeAgentSdkModule> {
  cachedSdkPromise ??= import("@anthropic-ai/claude-agent-sdk").then((mod) => {
    cachedQueryFn = mod.query as ClaudeQueryFactory;
    return mod;
  });
  return cachedSdkPromise;
}

/**
 * What one session starts every Claude process with. The keys are required so that a launch
 * cannot drop one by omission.
 */
export interface ClaudeSessionLaunch {
  runtimeSettings: ProviderRuntimeSettings | undefined;
  launchEnv: Record<string, string> | undefined;
  /** Start Claude Code as `[...wrap, command, ...args]`. */
  wrap: AgentLaunchContext["wrap"];
}

export interface ClaudeQueryContext extends ClaudeSessionLaunch {
  queryFactory?: ClaudeQueryFactory;
  /** Called with the spawned child process so the caller can tree-kill it on close. */
  onChildProcess?: (child: ChildProcess) => void;
}

function isChildProcessWithStreams(child: ChildProcess): child is ChildProcessWithoutNullStreams {
  return child.stdin !== null && child.stdout !== null && child.stderr !== null;
}

function resolveClaudeSpawnCommand(
  spawnOptions: Pick<SpawnOptions, "command" | "args">,
  runtimeSettings?: ProviderRuntimeSettings,
): { command: string; args: string[] } {
  const commandConfig = runtimeSettings?.command;
  if (!commandConfig || commandConfig.mode === "default") {
    return {
      command: spawnOptions.command,
      args: [...spawnOptions.args],
    };
  }

  if (commandConfig.mode === "append") {
    return {
      command: spawnOptions.command,
      args: [...spawnOptions.args, ...(commandConfig.args ?? [])],
    };
  }

  return {
    command: commandConfig.argv[0],
    args: [...commandConfig.argv.slice(1), ...spawnOptions.args],
  };
}

type ClaudeLaunchEnvironment = Pick<ClaudeSessionLaunch, "runtimeSettings" | "launchEnv">;

function createClaudeSpawnEnvSpec(
  baseEnv: SpawnOptions["env"],
  { runtimeSettings, launchEnv }: ClaudeLaunchEnvironment,
) {
  const spec = createProviderEnvSpec({ baseEnv, runtimeSettings, overlays: [launchEnv] });
  // Session-open hooks may supply a client identity. Clear inherited SDK/parent identities.
  spec.envOverlay.CLAUDE_CODE_ENTRYPOINT = launchEnv?.CLAUDE_CODE_ENTRYPOINT;
  return spec;
}

export interface ClaudeLaunchVersionProbe extends ClaudeSessionLaunch {
  executable: string;
  cwd: string;
  env: SpawnOptions["env"];
}

export function probeClaudeLaunchVersion(
  launch: ClaudeLaunchVersionProbe,
): Promise<{ stdout: string; stderr: string }> {
  // The probe runs in the workspace, so it goes behind the same wrap as the session.
  const { command, args } = applyLaunchWrap(
    resolveClaudeSpawnCommand(
      { command: launch.executable, args: ["--version"] },
      launch.runtimeSettings,
    ),
    launch.wrap,
  );
  return execCommand(command, args, {
    ...createClaudeSpawnEnvSpec(launch.env, launch),
    cwd: launch.cwd,
    shell: false,
    timeout: 5_000,
  });
}

function applyRuntimeSettingsToClaudeOptions(
  options: ClaudeOptions,
  context: ClaudeQueryContext,
): ClaudeOptions {
  const { runtimeSettings, onChildProcess, wrap } = context;
  return {
    ...options,
    spawnClaudeCodeProcess: (spawnOptions) => {
      const resolved = resolveClaudeSpawnCommand(spawnOptions, runtimeSettings);
      // When the SDK passes a default JS runtime ("node"/"bun"), replace it with
      // process.execPath — the actual node binary running the daemon. This avoids
      // PATH lookup failures in the managed runtime bundle.
      // When the SDK passes a native binary path (from pathToClaudeCodeExecutable)
      // or the user overrides the command via runtime settings, use that directly.
      // A Porffor binary is not a JS runtime, so it leaves the command to PATH.
      const isDefaultRuntime =
        process.versions.v8 !== "0.0.0" &&
        (resolved.command === "node" || resolved.command === "bun");
      const providerEnvSpec = createClaudeSpawnEnvSpec(spawnOptions.env, context);
      // Keep the SDK's own version marker. Without it and without an entrypoint, Claude Code
      // labels the process a bare `claude -p` run (`sdk-cli`) and never writes the automatic
      // chat title (`ai-title`) to the transcript. The SDK sets this to its own version on
      // every query, so the value never comes from a parent Claude Code session.
      providerEnvSpec.envOverlay.CLAUDE_AGENT_SDK_VERSION =
        spawnOptions.env.CLAUDE_AGENT_SDK_VERSION;
      const providerEnv = createExternalProcessEnv(spawnOptions.env, providerEnvSpec.envOverlay);
      const selfNodeCommand = isDefaultRuntime
        ? buildSelfNodeCommand(resolved.args, providerEnv)
        : null;
      const command = selfNodeCommand?.command ?? resolved.command;
      const args = selfNodeCommand?.args ?? resolved.args;
      const child = spawnProcess(command, args, {
        wrap,
        cwd: spawnOptions.cwd,
        ...(selfNodeCommand
          ? { env: selfNodeCommand.env, envMode: "internal" as const }
          : providerEnvSpec),
        signal: spawnOptions.signal,
        stdio: ["pipe", "pipe", "pipe"],
        // Bypass cmd.exe on Windows: the SDK passes --mcp-config with inline JSON
        // containing double quotes, which cmd.exe mangles (strips quotes, breaks parsing).
        // The command is always a resolved binary path, so shell routing is unnecessary.
        shell: false,
      });
      onChildProcess?.(child);
      if (typeof options.stderr === "function") {
        child.stderr?.on("data", (chunk: Buffer | string) => {
          options.stderr?.(chunk.toString());
        });
      }
      if (!isChildProcessWithStreams(child)) {
        throw new Error("Claude process was spawned without stdio streams");
      }
      return child;
    },
  };
}

function createLazyQuery(input: ClaudeQueryInput): Query {
  let closed = false;
  let resolvedQuery: Query | null = null;
  const queryPromise = loadClaudeSdk().then((sdk) => {
    const q = (sdk.query as ClaudeQueryFactory)(input);
    resolvedQuery = q;
    if (closed) {
      q.close();
    }
    return q;
  });

  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === Symbol.asyncIterator) {
          return () => proxy;
        }
        if (prop === "close") {
          return () => {
            closed = true;
            resolvedQuery?.close();
          };
        }
        if (prop === "return") {
          return async (value?: unknown) => {
            closed = true;
            const q = await queryPromise;
            return q.return(value as undefined);
          };
        }
        if (prop === "throw") {
          return async (err?: unknown) => {
            closed = true;
            const q = await queryPromise;
            return q.throw(err);
          };
        }
        if (prop === "next") {
          return async (value?: unknown) => {
            if (closed) {
              return { value: undefined, done: true as const };
            }
            const q = await queryPromise;
            if (closed) {
              return { value: undefined, done: true as const };
            }
            return q.next(value as undefined);
          };
        }
        return (...args: unknown[]) =>
          queryPromise.then((q) => {
            const member = (q as unknown as Record<PropertyKey, unknown>)[prop];
            if (typeof member !== "function") {
              throw new TypeError(`Claude Query member ${String(prop)} is not a function`);
            }
            return (member as (...callArgs: unknown[]) => unknown).apply(q, args);
          });
      },
    },
  );
  return proxy as unknown as Query;
}

export function claudeQuery(input: ClaudeQueryInput, context: ClaudeQueryContext): Query {
  const resolvedInput: ClaudeQueryInput = {
    ...input,
    options: applyRuntimeSettingsToClaudeOptions(input.options, context),
  };
  const launchQuery = context.queryFactory ?? cachedQueryFn;
  if (launchQuery) {
    return launchQuery(resolvedInput);
  }
  return createLazyQuery(resolvedInput);
}
