import { z } from "zod";
// oxlint-disable-next-line paseo/no-sync-io -- gates readFileSync on unchanged status.json
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { extractTextFromToolResult } from "../../tool-call-mapper.js";
import type { PiExtension, PiExtensionToolCall, PiExtensionToolMapping } from "../contract.js";

const Args = z
  .object({
    agent: z.string().trim().min(1).optional(),
    task: z.string().trim().min(1).optional(),
    async: z.boolean().optional(),
    action: z.unknown().optional(),
    message: z.string().optional(),
  })
  .passthrough();
const Row = z
  .object({
    index: z.number().int().nonnegative().optional(),
    agent: z.string().trim().min(1),
    exitCode: z.number().optional(),
    success: z.boolean().optional(),
    sessionFile: z.string().trim().min(1).optional(),
  })
  .passthrough();
const Completion = z
  .object({ runId: z.string().trim().min(1), results: z.array(Row) })
  .passthrough();
const Details = z
  .object({
    mode: z.string(),
    runId: z.string().optional(),
    asyncId: z.string().optional(),
    asyncDir: z.string().trim().min(1).optional(),
    results: z.array(Row),
    completions: z.array(Completion).optional(),
  })
  .passthrough();

interface AsyncStatusStep {
  agent: string;
  status?: string;
  sessionFile?: string;
}

interface AsyncStatusValue {
  state: string;
  steps: AsyncStatusStep[];
}

function readTrimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAsyncStatus(value: unknown): AsyncStatusValue | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.state !== "string" || !Array.isArray(record.steps)) return undefined;
  const steps: AsyncStatusStep[] = [];
  for (let i = 0; i < record.steps.length; i++) {
    const rawStep = record.steps[i];
    if (typeof rawStep !== "object" || rawStep === null || Array.isArray(rawStep)) return undefined;
    const stepRecord = rawStep as Record<string, unknown>;
    const agent = readTrimmedNonEmpty(stepRecord.agent);
    if (agent === undefined) return undefined;
    if (stepRecord.status !== undefined && typeof stepRecord.status !== "string") return undefined;
    let sessionFile: string | undefined;
    if (stepRecord.sessionFile !== undefined) {
      sessionFile = readTrimmedNonEmpty(stepRecord.sessionFile);
      if (sessionFile === undefined) return undefined;
    }
    steps.push({ agent, status: stepRecord.status, sessionFile });
  }
  return { state: record.state, steps };
}

interface AsyncRunEntry {
  owner: string;
  polling: boolean;
  lastStat?: { mtimeMs: number; size: number; ino: number };
}

function readAsyncStatusIfChanged(dir: string, run: AsyncRunEntry): AsyncStatusValue | undefined {
  const statusPath = join(dir, "status.json");
  let stat: { mtimeMs: number; size: number; ino: number };
  try {
    stat = statSync(statusPath);
  } catch {
    // File disappeared (ENOENT) or became unreadable; clear cache so a
    // recreated file at the same path is always re-read.
    run.lastStat = undefined;
    return undefined;
  }
  if (
    run.lastStat &&
    run.lastStat.mtimeMs === stat.mtimeMs &&
    run.lastStat.size === stat.size &&
    run.lastStat.ino === stat.ino
  ) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statusPath, "utf8"));
  } catch {
    // Clear cached stat so partial/truncated writes are retried next poll.
    run.lastStat = undefined;
    return undefined;
  }
  const parsed = parseAsyncStatus(raw);
  if (!parsed) {
    run.lastStat = undefined;
    return undefined;
  }
  run.lastStat = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  return parsed;
}

function asyncChildStatus(runState: string, stepStatus?: string) {
  if (!["complete", "failed", "stopped"].includes(runState)) return "running";
  if (runState === "stopped" || stepStatus === "stopped") return "canceled";
  if (runState === "failed" || stepStatus === "failed" || stepStatus === "error") return "failed";
  return "completed";
}

/** The `subagent-notify` header; a grouped notice reports every run as completed. */
function noticeStatus(header: string) {
  if (/^Background tasks completed \(\d+\):/.test(header)) return "completed";
  const outcome = header.match(
    /^(?:Background task|Detached foreground task) (completed|failed|stopped): \*\*/,
  )?.[1];
  if (outcome === "stopped") return "canceled";
  return outcome as "completed" | "failed" | undefined;
}

export const piSubagents: PiExtension = {
  id: "pi-subagents",
  createSession: () => {
    const callsByRun = new Map<string, string>();
    const readSessions = new Set<string>();
    // Pi resumes append to the source transcript, but each attempt has its own timeline reader.
    const rememberSession = (id: string, file: string) => {
      const key = JSON.stringify([id, file]);
      if (readSessions.has(key)) return false;
      readSessions.add(key);
      return true;
    };
    /** Keyed by async directory, which both status.json and the completion notice carry. */
    const asyncRuns = new Map<
      string,
      {
        owner: string;
        polling: boolean;
        lastStat?: { mtimeMs: number; size: number; ino: number };
      }
    >();
    const rememberAsyncRun = (details: z.infer<typeof Details>, call: PiExtensionToolCall) => {
      if (details.asyncDir && call.status !== "failed") {
        asyncRuns.set(details.asyncDir, { owner: call.callId, polling: true });
      }
    };
    const collectRows = (
      owner: string,
      rows: z.infer<typeof Row>[],
      description?: string,
      failed = false,
    ) => {
      const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
      const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
      for (const [index, row] of rows.entries()) {
        const id = rows.length === 1 ? owner : `${owner}:${row.index ?? index}`;
        subagents.push({
          type: "upsert",
          id,
          title: row.agent,
          description,
          toolCallId: owner,
          status:
            failed || row.success === false || (row.success !== true && row.exitCode !== 0)
              ? "failed"
              : "completed",
        });
        if (row.sessionFile && rememberSession(id, row.sessionFile)) {
          childSessions.push({ id, file: row.sessionFile });
        }
      }
      return { subagents, childSessions };
    };
    const mapWait = (call: PiExtensionToolCall) => {
      if (call.status === "running") return undefined;
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (!details.success || !details.data.completions) return undefined;
      const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
      const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
      for (const completion of details.data.completions) {
        const owner = callsByRun.get(completion.runId);
        if (!owner) continue;
        const mapped = collectRows(owner, completion.results);
        subagents.push(...mapped.subagents);
        childSessions.push(...mapped.childSessions);
      }
      return subagents.length ? { subagents, childSessions } : undefined;
    };
    const mapResume = (call: PiExtensionToolCall, description?: string) => {
      // A resume can reject or only reattach to existing work. Declare a new attempt only once
      // Pi confirms it launched an async single run; its new directory owns all later signals.
      if (call.status !== "completed") return undefined;
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (
        !details.success ||
        details.data.mode !== "single" ||
        !details.data.asyncId ||
        !details.data.asyncDir ||
        details.data.results.length !== 0
      )
        return undefined;
      callsByRun.set(details.data.runId ?? details.data.asyncId, call.callId);
      rememberAsyncRun(details.data, call);
      return {
        subagents: [
          {
            type: "upsert" as const,
            id: call.callId,
            title: "Subagent",
            description,
            toolCallId: call.callId,
            status: "running" as const,
          },
        ],
      };
    };
    const mapSpawn = (call: PiExtensionToolCall) => {
      const args = Args.safeParse(call.args);
      if (!args.success) return undefined;
      if (args.data.action === "resume")
        return mapResume(call, args.data.message ?? args.data.task);
      if (args.data.action !== undefined || !args.data.agent || !args.data.task) return undefined;
      const detail = {
        type: "sub_agent" as const,
        subAgentType: args.data.agent,
        description: args.data.task,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      const base = {
        type: "upsert" as const,
        id: call.callId,
        title: args.data.agent,
        description: args.data.task,
        toolCallId: call.callId,
      };
      if (call.status === "running")
        return { detail, subagents: [{ ...base, status: "running" as const }] };
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (!details.success || details.data.mode === "management")
        return call.status === "failed"
          ? { detail, subagents: [{ ...base, status: "failed" as const }] }
          : { detail };
      if (details.data.runId) callsByRun.set(details.data.runId, call.callId);
      if (details.data.results.length === 0 && (details.data.asyncId || args.data.async)) {
        rememberAsyncRun(details.data, call);
        return {
          detail,
          subagents: [
            {
              ...base,
              status: call.status === "failed" ? ("failed" as const) : ("running" as const),
            },
          ],
        };
      }
      if (details.data.results.length === 0 && call.status === "failed")
        return { detail, subagents: [{ ...base, status: "failed" as const }] };
      return {
        detail,
        ...collectRows(call.callId, details.data.results, args.data.task, call.status === "failed"),
      };
    };
    return {
      mapToolCall(call) {
        if (call.toolName === "bg_wait") return mapWait(call);
        if (call.toolName === "subagent") return mapSpawn(call);
        return undefined;
      },
      // The notice is the only completion Pi persists, so replay settles async runs from it.
      mapCustomMessage(message) {
        if (message.customType !== "subagent-notify") return undefined;
        const text =
          typeof message.content === "string"
            ? message.content
            : extractTextFromToolResult({ content: message.content });
        const lines = text?.split("\n") ?? [];
        const status = noticeStatus(lines[0] ?? "");
        if (!status) return undefined;
        const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
        const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
        // Each run's session line follows its async directory line; earlier lines are child output.
        let owner: string | undefined;
        for (const line of lines) {
          const dir = line.match(/^Retention-managed async directory: (.+)$/)?.[1];
          if (dir) {
            owner = asyncRuns.get(dir)?.owner;
            if (owner) subagents.push({ type: "upsert", id: owner, status });
            continue;
          }
          const file = owner ? line.match(/^Session file: (.+)$/)?.[1] : undefined;
          if (!owner || !file) continue;
          if (rememberSession(owner, file)) {
            childSessions.push({ id: owner, file });
          }
          owner = undefined;
        }
        return subagents.length ? { subagents, childSessions } : undefined;
      },
      poll() {
        const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
        const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
        for (const [dir, run] of asyncRuns) {
          if (!run.polling) continue;
          const parsed = readAsyncStatusIfChanged(dir, run);
          if (!parsed) continue;
          const terminal =
            parsed.state === "complete" || parsed.state === "failed" || parsed.state === "stopped";
          for (const [index, step] of parsed.steps.entries()) {
            const id = parsed.steps.length === 1 ? run.owner : `${run.owner}:${index}`;
            const status = asyncChildStatus(parsed.state, step.status);
            subagents.push({ type: "upsert", id, title: step.agent, status });
            if (step.sessionFile && rememberSession(id, step.sessionFile)) {
              childSessions.push({ id, file: step.sessionFile });
            }
          }
          if (terminal) {
            if (parsed.steps.length === 0) {
              subagents.push({
                type: "upsert",
                id: run.owner,
                status: parsed.state === "complete" ? "completed" : "failed",
              });
            }
            run.polling = false;
          }
        }
        return subagents.length || childSessions.length ? { subagents, childSessions } : undefined;
      },
    };
  },
};
