import { existsSync, statSync } from "node:fs";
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
  sqlite?: () => Sqlite | undefined;
}
interface Database {
  prepare(sql: string): { all(...args: string[]): unknown[] };
  close(): void;
}
export interface Sqlite {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database;
}
export const oauthSchema = z.object({
  access: z.string().min(1),
  accountId: z.string().optional(),
  expires: z.number().optional(),
});
export type Route = z.infer<typeof routeSchema>;

export interface OpencodeOauthLogin {
  id: string;
  access: string;
  accountId?: string;
  expires?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidOauthCredential(value: unknown): value is {
  type: "oauth";
  access: string;
  expires?: number;
  metadata?: { accountID?: string };
} {
  if (
    !isPlainRecord(value) ||
    value.type !== "oauth" ||
    typeof value.access !== "string" ||
    value.access.length === 0 ||
    (value.expires !== undefined &&
      (typeof value.expires !== "number" || !Number.isFinite(value.expires)))
  ) {
    return false;
  }
  if (value.metadata !== undefined) {
    if (!isPlainRecord(value.metadata)) return false;
    const accountID = value.metadata.accountID;
    if (accountID !== undefined && (typeof accountID !== "string" || accountID.length === 0)) {
      return false;
    }
  }
  return true;
}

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

export interface OpencodeStorePaths {
  file: string;
  database: string;
}

export function opencodeStorePaths(env: NodeJS.ProcessEnv, home: string): OpencodeStorePaths {
  const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  const directory = join(dataHome, "opencode");
  return {
    file: join(directory, "auth.json"),
    database: resolve(directory, env.OPENCODE_DB || "opencode.db"),
  };
}

let cachedBuiltinSqlite: Sqlite | undefined | null = null;
function builtinSqlite(): Sqlite | undefined {
  if (cachedBuiltinSqlite !== null) return cachedBuiltinSqlite;
  // Node 20 must still compile/load the plugin; only SQLite-backed stores need this newer builtin.
  const mod: unknown = process.getBuiltinModule?.("node:sqlite");
  cachedBuiltinSqlite =
    isPlainRecord(mod) && typeof mod.DatabaseSync === "function"
      ? (mod as unknown as Sqlite)
      : undefined;
  return cachedBuiltinSqlite;
}

function parseCredential(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

interface OpencodeDbCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  logins: OpencodeOauthLogin[];
}
const opencodeDbCache = new Map<string, OpencodeDbCacheEntry>();

function getOpencodeDbStat(
  path: string,
): { mtimeMs: number; size: number; ino: number } | undefined {
  try {
    const info = statSync(path);
    return { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino };
  } catch {
    return undefined;
  }
}

function readOpencodeLoginsFromDb(sqlite: Sqlite, path: string): OpencodeOauthLogin[] | null {
  let db: Database | undefined;
  try {
    db = new sqlite.DatabaseSync(path, { readOnly: true });
    const rawColumns = db.prepare("PRAGMA table_info(credential)").all();
    let hasIntegrationId = false;
    for (let i = 0; i < rawColumns.length; i += 1) {
      const col = rawColumns[i];
      if (isPlainRecord(col) && col.name === "integration_id") {
        hasIntegrationId = true;
        break;
      }
    }
    if (!hasIntegrationId) return [];
    const rows = db
      .prepare(
        // Migrated v1 rows have no active flag. OpenCode selects the newest
        // created login until an explicit selection pins another one.
        "SELECT id, value FROM credential WHERE integration_id = ? AND (active = 1 OR active IS NULL) ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
      )
      .all("openai");
    const logins: OpencodeOauthLogin[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!isPlainRecord(row) || typeof row.id !== "string" || typeof row.value !== "string") {
        continue;
      }
      const credential = parseCredential(row.value);
      if (!isValidOauthCredential(credential)) continue;
      const accountId = credential.metadata?.accountID;
      logins.push({
        id: row.id,
        access: credential.access,
        ...(accountId ? { accountId } : {}),
        ...(credential.expires !== undefined ? { expires: credential.expires } : {}),
      });
    }
    return logins;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * OpenCode v2 keeps its logins in its own database and no longer writes the v1
 * credential file, so the file alone cannot describe the active ChatGPT login.
 */
export function readOpencodeOauth(path: string, lookup: StoreLookup = {}): OpencodeOauthLogin[] {
  const sqlite = (lookup.sqlite ?? builtinSqlite)();
  if (!sqlite || !existsSync(path)) {
    opencodeDbCache.delete(path);
    return [];
  }
  const useCache = lookup.sqlite === undefined;
  const fileStat = useCache ? getOpencodeDbStat(path) : undefined;
  if (useCache && !fileStat) {
    opencodeDbCache.delete(path);
    return [];
  }
  if (fileStat) {
    const cached = opencodeDbCache.get(path);
    if (
      cached &&
      cached.mtimeMs === fileStat.mtimeMs &&
      cached.size === fileStat.size &&
      cached.ino === fileStat.ino
    ) {
      return cached.logins;
    }
  }
  const logins = readOpencodeLoginsFromDb(sqlite, path);
  if (logins === null) return [];
  if (fileStat) {
    opencodeDbCache.set(path, { ...fileStat, logins });
  }
  return logins;
}

export async function readHarness(route: Extract<Route, { path: string }>) {
  const provider = route.store === "opencode" ? "openai" : "openai-codex";
  const parsed = await readJson(route.path);
  if (!isPlainRecord(parsed)) return null;
  const candidate = parsed[provider];
  if (
    !isPlainRecord(candidate) ||
    candidate.type !== "oauth" ||
    typeof candidate.access !== "string" ||
    candidate.access.length === 0 ||
    (candidate.accountId !== undefined && typeof candidate.accountId !== "string") ||
    (candidate.expires !== undefined &&
      (typeof candidate.expires !== "number" || !Number.isFinite(candidate.expires)))
  ) {
    return null;
  }
  return candidate as z.infer<typeof oauthSchema> & { type: "oauth" };
}
