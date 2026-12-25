import type { PiChildSessionFile, PiExtension } from "../contract.js";
import type { ProviderSubagentInputEvent } from "../../../../provider-subagents/store.js";

type RunStatus = "started" | "completed" | "failed" | "cancelled" | "pinged";
type CompletionStatus = "completed" | "failed" | "cancelled" | "pinged";

interface ParsedRun {
  id: string;
  name: string;
  agent?: string;
  task?: string;
  status: RunStatus;
  sessionFile?: string;
}

interface ParsedCompletion {
  id: string;
  status?: CompletionStatus;
  error?: string;
  sessionFile?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalTrimmedNonEmpty(
  record: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  return readTrimmedNonEmpty(value) ?? null;
}

function isCompletionStatus(value: unknown): value is CompletionStatus {
  return value === "completed" || value === "failed" || value === "cancelled" || value === "pinged";
}

function isRunStatus(value: unknown): value is RunStatus {
  return value === "started" || isCompletionStatus(value);
}

function parseRun(value: unknown): ParsedRun | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = readTrimmedNonEmpty(value.id);
  if (id === undefined) return undefined;
  const name = readTrimmedNonEmpty(value.name);
  if (name === undefined) return undefined;
  const agent = readOptionalTrimmedNonEmpty(value, "agent");
  if (agent === null) return undefined;
  const task = value.task;
  if (task !== undefined && typeof task !== "string") return undefined;
  const status = value.status;
  if (!isRunStatus(status)) return undefined;
  const sessionFile = readOptionalTrimmedNonEmpty(value, "sessionFile");
  if (sessionFile === null) return undefined;
  return { id, name, agent, task, status, sessionFile };
}

function parseArgs(value: unknown): { task?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const task = value.task;
  if (task !== undefined && typeof task !== "string") return undefined;
  return { task };
}

function parseBatch(
  value: unknown,
): { status: "started" | "batch"; children: ParsedRun[] } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const status = value.status;
  if (status !== "started" && status !== "batch") return undefined;
  const rawChildren = value.children;
  if (!Array.isArray(rawChildren) || rawChildren.length === 0) return undefined;
  const children: ParsedRun[] = [];
  for (let i = 0; i < rawChildren.length; i++) {
    const child = parseRun(rawChildren[i]);
    if (!child) return undefined;
    children.push(child);
  }
  return { status, children };
}

function parseCompletion(value: unknown): ParsedCompletion | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = readTrimmedNonEmpty(value.id);
  if (id === undefined) return undefined;
  const status = value.status;
  if (status !== undefined && !isCompletionStatus(status)) return undefined;
  const error = value.error;
  if (error !== undefined && typeof error !== "string") return undefined;
  const sessionFile = readOptionalTrimmedNonEmpty(value, "sessionFile");
  if (sessionFile === null) return undefined;
  return { id, status, error, sessionFile };
}

function parsePing(value: unknown): (ParsedCompletion & { message: string }) | undefined {
  const base = parseCompletion(value);
  if (!base) return undefined;
  const message = (value as Record<string, unknown>).message;
  if (typeof message !== "string") return undefined;
  return { ...base, message };
}

function childStatus(status: RunStatus) {
  if (status === "started") return "running";
  // A ping ends the child process and needs a new resume run. It is not success.
  if (status === "cancelled" || status === "pinged") return "canceled";
  return status;
}

export const edxethPiSubagents: PiExtension = {
  id: "edxeth/pi-subagents",
  createSession: () => {
    const callsByRun = new Map<string, string>();
    const completions = new Map<string, ParsedCompletion>();
    const readSessions = new Map<string, string>();
    const childSession = (id: string, file: string | undefined): PiChildSessionFile[] => {
      if (!file || readSessions.get(id) === file) return [];
      readSessions.set(id, file);
      return [{ id, file }];
    };
    const completeRun = (result: ParsedCompletion) => {
      const status = result.status ?? (result.error === undefined ? undefined : "failed");
      if (!status) return undefined;
      // A fast child can finish before the tool returns its run id. Keep the
      // terminal outcome so a later "started" acknowledgement cannot regress it.
      completions.set(result.id, { ...result, status });
      const id = callsByRun.get(result.id);
      if (!id) return undefined;
      const subagents: ProviderSubagentInputEvent[] = [
        {
          type: "upsert",
          id,
          status: childStatus(status),
          ...(status === "pinged" ? { subtitle: "Needs help" } : {}),
        },
      ];
      return { subagents, childSessions: childSession(id, result.sessionFile) };
    };
    return {
      mapToolCall(call) {
        const isLaunch = call.toolName === "subagent" || call.toolName === "subagent_resume";
        if (!isLaunch || call.status === "running") return undefined;
        const details = typeof call.result === "object" ? call.result?.details : null;
        const single = parseRun(details);
        let runs: ParsedRun[];
        if (single) {
          runs = [single];
        } else {
          const batch = parseBatch(details);
          if (!batch) return undefined;
          runs = batch.children;
        }
        const args = parseArgs(call.args);
        const description = args ? args.task : undefined;
        const subagents: ProviderSubagentInputEvent[] = [];
        const childSessions: PiChildSessionFile[] = [];
        for (const [index, run] of runs.entries()) {
          const id = runs.length === 1 ? call.callId : `${call.callId}:${index}`;
          const completion = completions.get(run.id);
          const status = completion?.status ?? run.status;
          callsByRun.set(run.id, id);
          subagents.push({
            type: "upsert",
            id,
            title: run.agent ?? run.name,
            description: run.task ?? description,
            toolCallId: call.callId,
            status: childStatus(status),
            ...(status === "pinged" ? { subtitle: "Needs help" } : {}),
          });
          childSessions.push(...childSession(id, completion?.sessionFile ?? run.sessionFile));
        }
        return {
          detail: {
            type: "sub_agent",
            description,
            // COMPAT(subagent-log): remove after 2027-04-30.
            log: "",
          },
          subagents,
          childSessions,
        };
      },
      mapCustomMessage(message) {
        if (message.customType === "subagent_ping") {
          const ping = parsePing(message.details);
          return ping ? completeRun({ ...ping, status: "pinged" }) : undefined;
        }
        if (message.customType !== "subagent_result") return undefined;
        const parsed = parseCompletion(message.details);
        return parsed ? completeRun(parsed) : undefined;
      },
    };
  },
};
