import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { routeSchema } from "../shared/input.js";

export interface StoreLookup {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
}
export const oauthSchema = z.object({
  access: z.string().min(1),
  accountId: z.string().optional(),
  expires: z.number().optional(),
});
export type Route = z.infer<typeof routeSchema>;

export async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export function piAuthPath(lookup: StoreLookup): string {
  const home = lookup.home ?? homedir();
  const env = lookup.env ?? process.env;
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(home, ".pi", "agent", "auth.json");
  if (configured === "~") return join(home, "auth.json");
  const directory = configured.startsWith("~/")
    ? join(home, configured.slice(2))
    : resolve(configured);
  return join(directory, "auth.json");
}

type HarnessOauth = z.infer<typeof oauthSchema> & { type: "oauth" };

function parseHarnessOauth(raw: unknown): HarnessOauth | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entry = (raw as Record<string, unknown>).anthropic;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  if (record.type !== "oauth") return null;
  const access = record.access;
  if (typeof access !== "string" || access.length === 0) return null;
  const accountId = record.accountId;
  if (accountId !== undefined && typeof accountId !== "string") return null;
  const expires = record.expires;
  if (expires !== undefined && (typeof expires !== "number" || !Number.isFinite(expires))) {
    return null;
  }
  const result: HarnessOauth = { type: "oauth", access };
  if (accountId !== undefined) result.accountId = accountId;
  if (expires !== undefined) result.expires = expires;
  return result;
}

export async function readHarness(route: Extract<Route, { path: string }>) {
  return parseHarnessOauth(await readJson(route.path));
}
