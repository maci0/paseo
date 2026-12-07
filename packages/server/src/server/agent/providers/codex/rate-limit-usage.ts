import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  windowFromReportedDuration,
  type UsageBalance,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

/** The usage source id the built-in `plugins/codex-usage-source` registers. */
export const CODEX_USAGE_SOURCE_ID = "codex";

export interface ObservedCodexUsage {
  windows: UsageWindow[];
  balances: UsageBalance[];
  planLabel?: string;
}

const RateLimitWindowSchema = z.object({
  usedPercent: z.number().finite(),
  windowDurationMins: z.number().finite().nullish(),
  resetsAt: z.number().finite().nullish(),
});

const IndividualLimitSchema = z.object({
  usedPercent: z.number().finite().nullish(),
  remainingPercent: z.number().finite().nullish(),
  resetsAt: z.number().finite().nullish(),
});

const CreditsSchema = z.object({
  balance: z.union([z.number().finite(), z.string()]).nullish(),
});

const RateLimitSnapshotSchema = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  planType: z.string().nullish(),
  primary: z.unknown().optional(),
  secondary: z.unknown().optional(),
  individualLimit: z.unknown().optional(),
  credits: z.unknown().optional(),
});

type RateLimitSnapshot = z.infer<typeof RateLimitSnapshotSchema>;

function epochSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds == null) return null;
  // A finite but out-of-range epoch (e.g. 1e18) would make toISOString() throw RangeError
  // and abort the whole usage observation; drop the timestamp instead.
  const ms = seconds * 1000;
  const date = new Date(ms);
  return Number.isFinite(ms) && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function readSlotWindows(
  data: RateLimitSnapshot,
  scope: { id: string; label: string } | undefined,
  summary: boolean,
): UsageWindow[] {
  const slots = [
    ["primary", data.primary],
    ["secondary", data.secondary],
  ] as const;
  const windows: UsageWindow[] = [];
  for (const [slot, raw] of slots) {
    const parsed = RateLimitWindowSchema.safeParse(raw);
    if (!parsed.success) continue;
    const isPrimary = slot === "primary";
    const durationSeconds =
      parsed.data.windowDurationMins != null ? parsed.data.windowDurationMins * 60 : null;
    const usedPct = clampPct(parsed.data.usedPercent);
    windows.push(
      windowFromReportedDuration({
        durationSeconds,
        unknown: {
          id: isPrimary ? "unknown_primary" : "unknown_secondary",
          label: isPrimary ? "Primary limit" : "Secondary limit",
          shortLabel: "",
        },
        scope,
        summary,
        utilizationPct: usedPct,
        resetsAt: epochSecondsToIso(parsed.data.resetsAt),
        tone: toneFromUsedPct(usedPct),
      }),
    );
  }
  return windows;
}

function readIndividualLimitWindow(raw: unknown): UsageWindow | null {
  const parsed = IndividualLimitSchema.safeParse(raw);
  if (!parsed.success) return null;
  let usedPct: number | undefined;
  if (parsed.data.usedPercent != null) {
    usedPct = clampPct(parsed.data.usedPercent);
  } else if (parsed.data.remainingPercent != null) {
    usedPct = clampPct(100 - clampPct(parsed.data.remainingPercent));
  }
  if (usedPct === undefined) return null;
  const remainingPct =
    parsed.data.remainingPercent != null ? clampPct(parsed.data.remainingPercent) : 100 - usedPct;
  return {
    id: "individual_limit",
    label: "Individual spend limit",
    summary: true,
    usedPct,
    remainingPct,
    resetsAt: epochSecondsToIso(parsed.data.resetsAt),
    tone: toneFromUsedPct(usedPct),
  };
}

function readCreditsBalance(raw: unknown): UsageBalance | null {
  const parsed = CreditsSchema.safeParse(raw);
  if (!parsed.success || parsed.data.balance == null) return null;
  let balance: number;
  if (typeof parsed.data.balance === "number") {
    balance = parsed.data.balance;
  } else {
    const trimmed = parsed.data.balance.trim();
    if (trimmed.length === 0) return null;
    // Decimal only: Number("0x10") and Number("1e3") would silently rescale a credit balance.
    balance = /^-?\d+(?:\.\d+)?$/u.test(trimmed) ? Number(trimmed) : NaN;
  }
  if (!Number.isFinite(balance)) return null;
  return {
    id: "credits",
    label: "Credits",
    remaining: balance,
    unit: "credits",
    tone: balanceToneFromRemaining(balance),
  };
}

/**
 * Parses a Codex `account/rateLimits/updated` snapshot into the canonical window, balance, and plan
 * shape produced by `plugins/codex-usage-source`. Returns null when the payload is not an object.
 */
export function readCodexRateLimitUsage(snapshot: unknown): ObservedCodexUsage | null {
  const parsed = RateLimitSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) return null;

  const limitId = parsed.data.limitId?.trim() || null;
  const limitName = parsed.data.limitName?.trim() || null;
  const isDefaultBucket = !limitId || limitId === "codex";
  const scope = isDefaultBucket
    ? undefined
    : { id: `limit:${encodeURIComponent(limitId)}`, label: limitName || limitId };

  const windows = readSlotWindows(parsed.data, scope, isDefaultBucket);
  const individual = readIndividualLimitWindow(parsed.data.individualLimit);
  if (individual) windows.push(individual);

  const credit = readCreditsBalance(parsed.data.credits);
  const balances = credit ? [credit] : [];
  const planLabel = parsed.data.planType?.trim() || undefined;
  return { windows, balances, ...(planLabel ? { planLabel } : {}) };
}
