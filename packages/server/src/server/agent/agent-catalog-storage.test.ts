import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { DatabaseSchemaTooNewError, openDaemonDatabase } from "../database/index.js";
import {
  AGENT_CATALOG_READER_VERSION,
  agentCatalogSchema,
  SqliteAgentCatalog,
} from "./agent-catalog-storage.js";
import { AgentStorage, parseStoredAgentRecord } from "./agent-storage.js";
import { timelineSchema } from "./timeline/internal/sqlite-backend.js";
import {
  workspaceRegistrySchema,
  SqliteWorkspaceRegistryStorage,
} from "../workspace-registry-storage.js";

test("dev-home seeding exports current catalog rows and leaves runtime state behind", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-catalog-dev-seed-"));
  const source = join(root, "source");
  const target = join(root, "target");
  const logger = createTestLogger();
  mkdirSync(join(source, "agents"), { recursive: true });
  const database = openDaemonDatabase({
    path: join(source, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema, workspaceRegistrySchema],
  });
  try {
    const stamp = "2026-01-01T00:00:00Z";
    const old = { id: "old", cwd: source, provider: "codex", createdAt: stamp, updatedAt: stamp };
    writeFileSync(join(source, "agents", "old.json"), JSON.stringify(old));
    new SqliteAgentCatalog(database).importSnapshot([
      parseStoredAgentRecord({ ...old, id: "../current", title: "Current" }),
    ]);
    mkdirSync(join(source, "projects"));
    writeFileSync(join(source, "projects", "workspaces.json"), "[]");
    const workspace = { workspaceId: "current-workspace", cwd: source };
    new SqliteWorkspaceRegistryStorage(
      database,
      (record: typeof workspace) => record.cwd,
    ).writeRecords([[workspace.workspaceId, workspace]]);
    const script = fileURLToPath(
      new URL("../../../../../scripts/seed-dev-home.mjs", import.meta.url),
    );
    execFileSync(process.execPath, [script, source, target], { stdio: "pipe" });
    const seeded = new AgentStorage(join(target, "agents"), logger);
    expect(await seeded.get("../current")).toMatchObject({ title: "Current" });
    expect(await seeded.get("old")).toBeNull();
    expect(JSON.parse(readFileSync(join(target, "projects", "workspaces.json"), "utf8"))).toEqual([
      workspace,
    ]);
    expect(existsSync(join(target, "paseo.db"))).toBe(false);
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps JSON authoritative after an incomplete legacy scan", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-incomplete-"));
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const file = join(home, "agent.json");
    writeFileSync(file, "{truncated");
    const catalog = new SqliteAgentCatalog(db);
    const first = new AgentStorage(home, logger, catalog);
    await first.initialize();
    expect(catalog.exists()).toBe(false);

    const stamp = "2026-01-01T00:00:00Z";
    writeFileSync(
      file,
      JSON.stringify({
        id: "recovered",
        cwd: home,
        provider: "codex",
        createdAt: stamp,
        updatedAt: stamp,
      }),
    );
    const second = new AgentStorage(home, logger, catalog);
    expect(await second.get("recovered")).toMatchObject({ id: "recovered" });
    expect(catalog.exists()).toBe(true);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("imports legacy files, then keeps catalog updates and deletions across restarts", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-test-"));
  const legacy = join(home, "agents");
  mkdirSync(legacy);
  const path = join(home, "paseo.db");
  const logger = createTestLogger();
  const open = () =>
    openDaemonDatabase({ path, logger, modules: [timelineSchema, agentCatalogSchema] });
  let db = open();
  const record = parseStoredAgentRecord({
    id: "first",
    cwd: home,
    workspaceId: "workspace",
    provider: "codex",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  });
  try {
    writeFileSync(join(legacy, "first.json"), JSON.stringify(record));
    const initial = new AgentStorage(legacy, logger, new SqliteAgentCatalog(db));
    expect(await initial.get("first")).toMatchObject({ workspaceId: "workspace" });
    await initial.setTitle("first", "Updated");
    await initial.upsert({ ...record, id: "second" });
    await initial.setTitle("second", "Restored");
    await initial.remove("first");
    db.close();
    db = open();
    const reopened = new AgentStorage(legacy, logger, new SqliteAgentCatalog(db));
    expect(await reopened.get("first")).toBeNull();
    expect(await reopened.get("second")).toMatchObject({ title: "Restored" });
    expect((await reopened.listByWorkspace("workspace")).map((agent) => agent.id)).toEqual([
      "second",
    ]);
    expect(() =>
      openDaemonDatabase({
        path,
        logger,
        modules: [
          {
            ...timelineSchema,
            migrations: timelineSchema.migrations.slice(0, AGENT_CATALOG_READER_VERSION - 1),
          },
        ],
      }),
    ).toThrow(DatabaseSchemaTooNewError);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
