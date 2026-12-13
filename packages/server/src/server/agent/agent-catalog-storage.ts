import type { DaemonDatabase, ReadSql, SchemaModule } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";

export const AGENT_CATALOG_READER_VERSION = 6;

const WORKSPACE = "coalesce(json_extract(record, '$.workspaceId'), '')";
const ACTIVE = "coalesce(json_extract(record, '$.archivedAt'), '') = ''";
const TITLED = "coalesce(json_extract(record, '$.title'), '') != ''";
const RESTART = `json_extract(record, '$.resumeOnStartup') = 1
  OR json_extract(record, '$.lastStatus') IN ('running', 'initializing')`;

const PROMPT_TIME = "json_extract(record, '$.lastUserMessageAt')";
const VISIBLE_PROMPT = `${PROMPT_TIME} > ''
  AND coalesce(json_extract(record, '$.internal'), 0) = 0
  AND coalesce(json_extract(record, '$.background'), 0) = 0`;

const DAEMON_OWNER = "json_extract(record, '$.owner.kind') = 'daemon'";
const OWNER_DAEMON = "json_extract(record, '$.owner.daemonId')";
const OWNER_EXECUTION = "json_extract(record, '$.owner.executionId')";

const UPDATED_AT = "json_extract(record, '$.updatedAt')";
const ACTIVITY_AT = "json_extract(record, '$.lastActivityAt')";
const normalizedUtc = (value: string) =>
  `(CASE WHEN length(${value}) = 20 THEN substr(${value}, 1, 19) || '.000Z' ELSE ${value} END)`;
const canonicalUtc = (value: string) =>
  `CASE WHEN substr(${value}, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
    AND (length(${value}) = 24 OR (length(${value}) = 20 AND substr(${value}, 20) = 'Z'))
    THEN coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${value}, '+0 seconds') = ${normalizedUtc(value)}, 0)
    ELSE 0 END`;
const LEGACY_HISTORY_DATE = `NOT (${canonicalUtc(UPDATED_AT)}
  AND (${ACTIVITY_AT} IS NULL OR ${ACTIVITY_AT} = '' OR ${canonicalUtc(ACTIVITY_AT)}))`;
const HISTORY_UPDATED = `max(${normalizedUtc(UPDATED_AT)}, coalesce(${normalizedUtc(ACTIVITY_AT)}, ''))`;

const NON_UUID_HISTORY_ID = `length(id) != 36 OR id GLOB '*[^0-9a-f-]*'
  OR substr(id, 9, 1) != '-' OR substr(id, 14, 1) != '-'
  OR substr(id, 19, 1) != '-' OR substr(id, 24, 1) != '-'
  OR length(replace(id, '-', '')) != 32 OR instr(id, char(0)) != 0`;
const UNORDERED_HISTORY_ID = `(${NON_UUID_HISTORY_ID})
  AND (id = '' OR id GLOB '*[^0-9]*' OR instr(id, char(0)) != 0)`;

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
    {
      up: (sql) =>
        sql.exec(`
          CREATE TABLE agent_catalog_provider_handles (
            provider TEXT NOT NULL,
            handle TEXT NOT NULL,
            position INTEGER NOT NULL,
            previous INTEGER NOT NULL,
            PRIMARY KEY (provider, handle, position, previous)
          ) WITHOUT ROWID;
          CREATE INDEX agent_catalog_provider_handles_position
            ON agent_catalog_provider_handles (position);
          CREATE VIEW agent_catalog_record_handles AS
            WITH persistence_handles AS (
              SELECT position, json_extract(record, '$.persistence') AS value, 0 AS previous
                FROM agent_catalog_records
                WHERE json_type(record, '$.persistence') = 'object'
              UNION ALL
              SELECT position, entry.value, 1
                FROM agent_catalog_records, json_each(record, '$.previousSessions') AS entry
                WHERE entry.type = 'object'
            )
            SELECT DISTINCT
              json_extract(persistence_handles.value, '$.provider') AS provider,
              handle.value AS handle,
              position,
              previous
            FROM persistence_handles, json_each(json_array(
              json_extract(persistence_handles.value, '$.sessionId'),
              json_extract(persistence_handles.value, '$.nativeHandle')
            )) AS handle
            WHERE handle.type = 'text'
              AND json_type(persistence_handles.value, '$.provider') = 'text';
          INSERT INTO agent_catalog_provider_handles SELECT * FROM agent_catalog_record_handles;
          CREATE TRIGGER agent_catalog_provider_handles_insert AFTER INSERT ON agent_catalog_records
            WHEN json_type(NEW.record, '$.persistence') = 'object'
              OR json_type(NEW.record, '$.previousSessions') = 'array'
            BEGIN
              INSERT INTO agent_catalog_provider_handles
                SELECT * FROM agent_catalog_record_handles WHERE position = NEW.position;
            END;
          CREATE TRIGGER agent_catalog_provider_handles_update AFTER UPDATE OF record ON agent_catalog_records
            WHEN json_extract(NEW.record, '$.persistence') IS NOT json_extract(OLD.record, '$.persistence')
              OR json_extract(NEW.record, '$.previousSessions') IS NOT json_extract(OLD.record, '$.previousSessions')
            BEGIN
              DELETE FROM agent_catalog_provider_handles WHERE position = OLD.position;
              INSERT INTO agent_catalog_provider_handles
                SELECT * FROM agent_catalog_record_handles WHERE position = NEW.position;
            END;
          CREATE TRIGGER agent_catalog_provider_handles_delete AFTER DELETE ON agent_catalog_records
            BEGIN
              DELETE FROM agent_catalog_provider_handles WHERE position = OLD.position;
            END;
        `),
    },
    {
      up: (sql) =>
        sql.exec(`CREATE INDEX agent_catalog_daemon_execution ON agent_catalog_records
          (${OWNER_DAEMON}, ${OWNER_EXECUTION}, position DESC) WHERE ${DAEMON_OWNER}`),
    },
    {
      up: (sql) =>
        sql.exec(`
          ALTER TABLE agent_catalog_records ADD COLUMN history_updated TEXT
            GENERATED ALWAYS AS (${HISTORY_UPDATED}) VIRTUAL;
          CREATE INDEX agent_catalog_history_updated
            ON agent_catalog_records (history_updated DESC, position DESC);
          CREATE INDEX agent_catalog_history_legacy_dates
            ON agent_catalog_records (position) WHERE ${LEGACY_HISTORY_DATE};
        `),
    },
    {
      up: (sql) =>
        sql.exec(`
          DROP INDEX agent_catalog_history_updated;
          CREATE INDEX agent_catalog_history_updated
            ON agent_catalog_records (history_updated DESC, id ASC);
          CREATE INDEX agent_catalog_history_non_uuid
            ON agent_catalog_records (position) WHERE ${NON_UUID_HISTORY_ID};
        `),
    },
    {
      up: (sql) =>
        sql.exec(`CREATE INDEX agent_catalog_titled ON agent_catalog_records (position)
          WHERE ${TITLED}`),
    },
    {
      up: (sql) =>
        sql.exec(`CREATE INDEX agent_catalog_history_unordered_id ON agent_catalog_records (position)
          WHERE ${UNORDERED_HISTORY_ID}`),
    },
  ],
};

const UPSERT_PREFIX = "INSERT INTO agent_catalog_records (id, record) VALUES ";
const UPSERT_SUFFIX = " ON CONFLICT (id) DO UPDATE SET record = excluded.record";
const UPSERT = UPSERT_PREFIX + "(?, ?)" + UPSERT_SUFFIX;
const IMPORT_BATCH_SIZE = 256;
const IMPORT_BATCH_CODE_UNITS = 1_048_576;
const IMPORT_BATCH_UPSERT =
  UPSERT_PREFIX + Array<string>(IMPORT_BATCH_SIZE).fill("(?, ?)").join(", ") + UPSERT_SUFFIX;

interface HistoryCatalogRow {
  id: string;
  updated: string;
  record: string;
}

export class SqliteAgentCatalog {
  mutationVersion = 0;

  constructor(private readonly database: DaemonDatabase) {}

  exists(): boolean {
    return this.database.read((sql) => Boolean(sql.get("SELECT 1 FROM agent_catalog_state")));
  }

  importSnapshot(records: Iterable<StoredAgentRecord>): boolean {
    return this.database.write((sql) => {
      if (sql.get("SELECT 1 FROM agent_catalog_state")) return false;
      const params: string[] = [];
      let codeUnits = 0;
      const flushBatch = () => {
        const rows = params.length / 2;
        const statement =
          rows === IMPORT_BATCH_SIZE
            ? IMPORT_BATCH_UPSERT
            : UPSERT_PREFIX + Array<string>(rows).fill("(?, ?)").join(", ") + UPSERT_SUFFIX;
        sql.run(statement, ...params);
        params.length = 0;
        codeUnits = 0;
      };
      for (const record of records) {
        const serialized = JSON.stringify(record);
        params.push(record.id, serialized);
        codeUnits += record.id.length + serialized.length;
        if (params.length === IMPORT_BATCH_SIZE * 2 || codeUnits >= IMPORT_BATCH_CODE_UNITS) {
          flushBatch();
        }
      }
      if (params.length > 0) flushBatch();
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

  findDaemonExecution(daemonId: string, executionId: string): string | undefined {
    return this.database.read(
      (sql) =>
        sql.get<{ record: string }>(
          `SELECT record FROM agent_catalog_records WHERE ${DAEMON_OWNER}
            AND ${OWNER_DAEMON} = ? AND ${OWNER_EXECUTION} = ?
            ORDER BY position DESC LIMIT 1`,
          daemonId,
          executionId,
        )?.record,
    );
  }

  read(visit: (value: unknown) => void): void {
    this.readWhere(visit, "");
  }

  lastPosition(): number {
    return this.database.read(
      (sql) =>
        sql.get<{ position: number }>(
          "SELECT coalesce(max(position), 0) AS position FROM agent_catalog_records",
        )!.position,
    );
  }

  readBatch(after: number, through: number, limit: number) {
    return this.database.read((sql) =>
      sql.all<{ position: number; record: string }>(
        "SELECT position, record FROM agent_catalog_records WHERE position > ? AND position <= ? ORDER BY position LIMIT ?",
        after,
        through,
        limit,
      ),
    );
  }

  readSparseSearchBatch(
    after: number,
    through: number,
    limit: number,
    placementMatches: readonly number[],
  ) {
    if (placementMatches.length > 0) {
      return this.database.read((sql) =>
        sql.all<{ position: number; record: string }>(
          `SELECT position, record FROM agent_catalog_records WHERE position IN (
            SELECT position FROM agent_catalog_records INDEXED BY agent_catalog_titled
              WHERE position > ? AND position <= ? AND ${TITLED}
            UNION SELECT value FROM json_each(?) WHERE value > ?
          ) ORDER BY position LIMIT ?`,
          after,
          through,
          JSON.stringify(placementMatches),
          after,
          limit,
        ),
      );
    }
    return this.database.read((sql) =>
      sql.all<{ position: number; record: string }>(
        `SELECT position, record FROM agent_catalog_records INDEXED BY agent_catalog_titled
          WHERE position > ? AND position <= ? AND ${TITLED} ORDER BY position LIMIT ?`,
        after,
        through,
        limit,
      ),
    );
  }

  canPruneUntitledSearch(through: number): boolean {
    return this.database.read(
      (sql) =>
        !sql.get(
          `SELECT 1 FROM agent_catalog_records INDEXED BY agent_catalog_titled
          WHERE position <= ? AND ${TITLED} ORDER BY position LIMIT 1 OFFSET 4096`,
          through,
        ),
    );
  }

  searchWorkspaceIds(through: number, limit: number): string[] | null {
    return this.database.read((sql) => {
      const ids: string[] = [];
      let previous: string | undefined;
      while (ids.length <= limit) {
        const row = sql.get<{ workspaceId: string }>(
          `SELECT ${WORKSPACE} AS workspaceId FROM agent_catalog_records INDEXED BY agent_catalog_workspace
            WHERE ${WORKSPACE} ${previous === undefined ? ">=" : ">"} ?
              AND position <= ? ORDER BY ${WORKSPACE} LIMIT 1`,
          previous ?? "",
          through,
        );
        if (!row) return ids;
        ids.push(row.workspaceId);
        previous = row.workspaceId;
      }
      return null;
    });
  }

  searchWorkspacePositions(workspaceId: string, through: number, limit: number): number[] {
    return this.database.read((sql) =>
      sql
        .all<{ position: number }>(
          `SELECT position FROM agent_catalog_records INDEXED BY agent_catalog_workspace
            WHERE ${WORKSPACE} = ? AND position <= ? ORDER BY position LIMIT ?`,
          workspaceId,
          through,
          limit,
        )
        .map(({ position }) => position),
    );
  }

  hasLegacyHistoryDates(): boolean {
    return this.database.read((sql) =>
      Boolean(
        sql.get(
          `SELECT 1 FROM agent_catalog_records INDEXED BY agent_catalog_history_legacy_dates WHERE ${LEGACY_HISTORY_DATE} LIMIT 1`,
        ),
      ),
    );
  }

  hasUnorderedHistoryIds(): boolean {
    return this.database.read((sql) =>
      Boolean(
        sql.get(`SELECT 1 FROM agent_catalog_records INDEXED BY agent_catalog_history_unordered_id
        WHERE ${UNORDERED_HISTORY_ID} LIMIT 1`),
      ),
    );
  }

  readHistoryBatch(updated: string, afterId: string | undefined, through: number, limit: number) {
    return this.database.read((sql) => {
      // Separate seeks let SQLite use the ID bound inside an arbitrarily large tie group.
      const tied = sql.all<HistoryCatalogRow>(
        `SELECT id, history_updated AS updated, record FROM agent_catalog_records
          WHERE history_updated = ? ${afterId === undefined ? "" : "AND id > ?"} AND position <= ?
          ORDER BY id LIMIT ?`,
        updated,
        ...(afterId === undefined ? [] : [afterId]),
        through,
        limit,
      );
      if (tied.length === limit) return tied;
      const older = sql.all<HistoryCatalogRow>(
        `SELECT id, history_updated AS updated, record FROM agent_catalog_records
          WHERE history_updated < ? AND position <= ?
          ORDER BY history_updated DESC, id LIMIT ?`,
        updated,
        through,
        limit - tied.length,
      );
      return tied.concat(older);
    });
  }

  readActive(visit: (value: unknown) => void): void {
    this.readWhere(visit, ACTIVE);
  }

  readActivePersistence(visit: (value: unknown) => void, providers?: ReadonlySet<string>): void {
    if (providers?.size === 0) return;
    const providerIds = providers ? [...providers] : [];
    const placeholders = providerIds.map(() => "?").join(", ");
    const filter = providers
      ? `AND (json_extract(record, '$.provider') IN (${placeholders})
        OR EXISTS (
          SELECT 1 FROM json_each(record, '$.previousSessions') AS session
          WHERE json_extract(session.value, '$.provider') IN (${placeholders})
        ))`
      : "";
    this.database.read((sql) => {
      for (const row of sql.iterate<{ persistence: string }>(
        `SELECT json_object(
          'provider', json_extract(record, '$.provider'),
          'persistence', json_extract(record, '$.persistence'),
          'previousSessions', coalesce(json_extract(record, '$.previousSessions'), json('[]'))
        ) AS persistence FROM agent_catalog_records WHERE ${ACTIVE} ${filter}`,
        ...providerIds,
        ...providerIds,
      )) {
        visit(JSON.parse(row.persistence));
      }
    });
  }

  hasAtMostActive(limit: number): boolean {
    return this.database.read(
      (sql) =>
        !sql.get(`SELECT 1 FROM agent_catalog_records WHERE ${ACTIVE} LIMIT 1 OFFSET ?`, limit),
    );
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

  readProviderSession(
    visit: (value: unknown) => void,
    provider: string | readonly string[],
    handle: string,
    includePrevious: boolean,
  ): void {
    const providers = typeof provider === "string" ? [provider] : [...new Set(provider)];
    if (providers.length === 0) return;
    const parameters = providers.map(() => "?").join(", ");
    this.database.read((sql) => {
      for (const row of sql.iterate<{ record: string }>(
        `SELECT record FROM agent_catalog_records WHERE position IN (
          SELECT position FROM agent_catalog_provider_handles
            WHERE provider IN (${parameters}) AND handle = ?${includePrevious ? "" : " AND previous = 0"}
        ) ORDER BY position`,
        ...providers,
        handle,
      )) {
        visit(JSON.parse(row.record));
      }
    });
  }

  latestPromptTimes(
    workspaceIds: Iterable<string> | undefined,
    excluded: ReadonlySet<string>,
    workspaceOrder?: "storage",
  ): Map<string, string> {
    return this.database.read((sql) => {
      const requested =
        workspaceIds instanceof Set ? workspaceIds : workspaceIds && new Set(workspaceIds);
      const known =
        !requested || requested.size > 64
          ? this.scanPromptWorkspaces(sql, requested, excluded)
          : undefined;
      if (known) {
        if (!requested || known.size <= 1 || workspaceOrder === "storage") return known;
        const ordered = new Map<string, string>();
        for (const id of requested) {
          const at = known.get(id);
          if (!at) continue;
          ordered.set(id, at);
          if (ordered.size === known.size) break;
        }
        return ordered;
      }
      const times = new Map<string, string>();
      for (const id of requested ?? []) {
        const at = this.findWorkspacePrompt(sql, id, excluded);
        if (at) times.set(id, at);
      }
      return times;
    });
  }

  private scanPromptWorkspaces(
    sql: ReadSql,
    requested: ReadonlySet<string> | undefined,
    excluded: ReadonlySet<string>,
  ): Map<string, string> | undefined {
    const times = new Map<string, string>();
    const limit = requested ? Math.min(4096, Math.floor(requested.size / 4)) : Infinity;
    let previous = "";
    let visited = 0;
    // Seek past the entire previous workspace, even when it has many archived prompts.
    for (;;) {
      const row = sql.get<{ workspaceId: string; id: string; at: string }>(
        `SELECT ${WORKSPACE} AS workspaceId, id, ${PROMPT_TIME} AS at FROM agent_catalog_records
          WHERE ${WORKSPACE} > ? AND ${VISIBLE_PROMPT}
          ORDER BY ${WORKSPACE}, ${PROMPT_TIME} DESC LIMIT 1`,
        previous,
      );
      if (!row) return times;
      if (++visited > limit) return undefined;
      previous = row.workspaceId;
      if (requested && !requested.has(previous)) continue;
      const at = excluded.has(row.id) ? this.findWorkspacePrompt(sql, previous, excluded) : row.at;
      if (at) times.set(previous, at);
    }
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
    this.mutationVersion++;
  }

  remove(id: string): void {
    this.database.write((sql) => sql.run("DELETE FROM agent_catalog_records WHERE id = ?", id));
    this.mutationVersion++;
  }
}
