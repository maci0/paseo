import type { DaemonDatabase, SchemaModule } from "../database/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";

export const AGENT_CATALOG_READER_VERSION = 6;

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

  read(visit: (value: unknown) => void): void {
    this.database.read((sql) => {
      for (const row of sql.iterate<{ record: string }>(
        "SELECT record FROM agent_catalog_records ORDER BY position",
      ))
        visit(JSON.parse(row.record));
    });
  }

  upsert(record: StoredAgentRecord): void {
    this.database.write((sql) => sql.run(UPSERT, record.id, JSON.stringify(record)));
  }

  remove(id: string): void {
    this.database.write((sql) => sql.run("DELETE FROM agent_catalog_records WHERE id = ?", id));
  }
}
