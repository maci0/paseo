import type { DaemonDatabase, ReadSql, SchemaModule } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";

export const AGENT_CATALOG_READER_VERSION = 6;

const WORKSPACE = "coalesce(json_extract(record, '$.workspaceId'), '')";
const ACTIVE = "coalesce(json_extract(record, '$.archivedAt'), '') = ''";
const RESTART = `json_extract(record, '$.resumeOnStartup') = 1
  OR json_extract(record, '$.lastStatus') IN ('running', 'initializing')`;

const PROMPT_TIME = "json_extract(record, '$.lastUserMessageAt')";
const VISIBLE_PROMPT = `${PROMPT_TIME} > ''
  AND coalesce(json_extract(record, '$.internal'), 0) = 0
  AND coalesce(json_extract(record, '$.background'), 0) = 0`;

export const agentCatalogSchema: SchemaModule = {
  name: "agent_catalog",
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
      CREATE TABLE agent_catalog_records (
        position INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        record TEXT NOT NULL
      );
      CREATE TABLE agent_catalog_state (id INTEGER PRIMARY KEY CHECK (id = 1));
    `),
    },
    {
      up: (sql) =>
        sql.exec(`
          CREATE INDEX agent_catalog_workspace ON agent_catalog_records (${WORKSPACE});
          CREATE INDEX agent_catalog_active_workspace ON agent_catalog_records (${WORKSPACE})
            WHERE ${ACTIVE};
          CREATE INDEX agent_catalog_active ON agent_catalog_records (position) WHERE ${ACTIVE};
          CREATE INDEX agent_catalog_restart ON agent_catalog_records (position) WHERE ${RESTART};
          CREATE INDEX agent_catalog_workspace_prompt ON agent_catalog_records
            (${WORKSPACE}, ${PROMPT_TIME} DESC) WHERE ${VISIBLE_PROMPT};
        `),
    },
  ],
};

const UPSERT = `INSERT INTO agent_catalog_records (id, record) VALUES (?, ?)
  ON CONFLICT (id) DO UPDATE SET record = excluded.record`;

export class SqliteAgentCatalog {
  constructor(private readonly database: DaemonDatabase) {}

  exists(): boolean {
    return this.database.read((sql) => Boolean(sql.get("SELECT 1 FROM agent_catalog_state")));
  }

  importSnapshot(records: Iterable<StoredAgentRecord>): boolean {
    return this.database.write((sql) => {
      if (sql.get("SELECT 1 FROM agent_catalog_state")) return false;
      for (const record of records) sql.run(UPSERT, record.id, JSON.stringify(record));
      sql.run("INSERT INTO agent_catalog_state VALUES (1)");
      // Older daemons only read the legacy JSON files, which now hold the pre-migration state.
      sql.run(
        "UPDATE schema_versions SET min_reader_version = max(min_reader_version, ?) " +
          "WHERE module = 'timeline' AND version >= ?",
        AGENT_CATALOG_READER_VERSION,
        AGENT_CATALOG_READER_VERSION,
      );
      return true;
    });
  }

  count(): number {
    return this.database.read(
      (sql) =>
        sql.get<{ count: number }>("SELECT count(*) AS count FROM agent_catalog_records")!.count,
    );
  }

  find(id: string): string | undefined {
    return this.database.read(
      (sql) =>
        sql.get<{ record: string }>("SELECT record FROM agent_catalog_records WHERE id = ?", id)
          ?.record,
    );
  }

  read(visit: (value: unknown) => void): void {
    this.readWhere(visit, "");
  }

  readActive(visit: (value: unknown) => void): void {
    this.readWhere(visit, ACTIVE);
  }

  readRestartCandidates(visit: (value: unknown) => void): void {
    this.readWhere(visit, RESTART);
  }

  readWorkspace(
    visit: (value: unknown) => void,
    workspaceId: string,
    includeArchived: boolean,
  ): void {
    this.readWhere(
      visit,
      includeArchived ? `${WORKSPACE} = ?` : `${WORKSPACE} = ? AND ${ACTIVE}`,
      workspaceId,
    );
  }

  latestPromptTimes(
    workspaceIds: Iterable<string> | undefined,
    excluded: ReadonlySet<string>,
  ): Map<string, string> {
    return this.database.read((sql) => {
      const times = new Map<string, string>();
      if (workspaceIds) {
        for (const id of new Set(workspaceIds)) {
          const at = this.findWorkspacePrompt(sql, id, excluded);
          if (at) times.set(id, at);
        }
        return times;
      }

      // Seek past the entire previous workspace, even when it has many archived prompts.
      let previous = "";
      for (;;) {
        const row = sql.get<{ workspaceId: string; id: string; at: string }>(
          `SELECT ${WORKSPACE} AS workspaceId, id, ${PROMPT_TIME} AS at FROM agent_catalog_records
            WHERE ${WORKSPACE} > ? AND ${VISIBLE_PROMPT}
            ORDER BY ${WORKSPACE}, ${PROMPT_TIME} DESC LIMIT 1`,
          previous,
        );
        if (!row) return times;
        previous = row.workspaceId;
        const at = excluded.has(row.id)
          ? this.findWorkspacePrompt(sql, previous, excluded)
          : row.at;
        if (at) times.set(previous, at);
      }
    });
  }

  private findWorkspacePrompt(
    sql: ReadSql,
    workspaceId: string,
    excluded: ReadonlySet<string>,
  ): string | undefined {
    if (!workspaceId) return undefined;
    for (const row of sql.iterate<{ id: string; at: string }>(
      `SELECT id, ${PROMPT_TIME} AS at FROM agent_catalog_records
        WHERE ${WORKSPACE} = ? AND ${VISIBLE_PROMPT} ORDER BY ${PROMPT_TIME} DESC`,
      workspaceId,
    )) {
      if (!excluded.has(row.id)) return row.at;
    }
  }

  private readWhere(visit: (value: unknown) => void, predicate: string, ...params: string[]): void {
    this.database.read((sql) => {
      const where = predicate ? ` WHERE ${predicate}` : "";
      for (const row of sql.iterate<{ record: string }>(
        `SELECT record FROM agent_catalog_records${where} ORDER BY position`,
        ...params,
      )) {
        visit(JSON.parse(row.record));
      }
    });
  }

  upsert(record: StoredAgentRecord): void {
    this.database.write((sql) => sql.run(UPSERT, record.id, JSON.stringify(record)));
  }

  remove(id: string): void {
    this.database.write((sql) => sql.run("DELETE FROM agent_catalog_records WHERE id = ?", id));
  }
}
