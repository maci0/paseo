import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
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

test("snapshot import rolls back completed batches and retains the last record for duplicate IDs", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-catalog-batches-"));
  const database = openDaemonDatabase({
    path: join(root, "paseo.db"),
    logger: createTestLogger(),
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(database);
    const stamp = "2026-01-01T00:00:00Z";
    const first = parseStoredAgentRecord({
      id: "agent-0",
      cwd: root,
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
    });
    const records = Array.from({ length: 257 }, (_, index) => ({
      ...first,
      id: `agent-${index}`,
    }));
    function* interrupted() {
      yield* records;
      throw new Error("interrupted import");
    }
    expect(() => catalog.importSnapshot(interrupted())).toThrow("interrupted import");
    expect(catalog.exists()).toBe(false);
    expect(catalog.count()).toBe(0);

    const large = { ...first, id: "large-agent", title: "x".repeat(1_048_576) };
    expect(catalog.importSnapshot([...records, large, { ...first, title: "Updated" }])).toBe(true);
    expect(catalog.count()).toBe(258);
    expect(JSON.parse(catalog.find(large.id)!).title).toHaveLength(large.title.length);
    expect(JSON.parse(catalog.find(first.id)!)).toMatchObject({ title: "Updated" });
    expect(catalog.importSnapshot([])).toBe(false);
  } finally {
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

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
    const catalog = new SqliteAgentCatalog(db);
    const initial = new AgentStorage(legacy, logger, catalog);
    expect(await initial.get("first")).toMatchObject({ workspaceId: "workspace" });
    await initial.setTitle("first", "Updated");

    const cold = new AgentStorage(legacy, logger, catalog);
    const find = vi.spyOn(catalog, "find");
    await cold.upsert({ ...record, id: "second" });
    expect(find).not.toHaveBeenCalled();
    await Promise.all([
      cold.upsert({ ...record, id: "second", workspaceId: "moved" }),
      cold.setTitle("second", "Restored"),
    ]);
    expect(find).toHaveBeenCalledExactlyOnceWith("second");
    await cold.remove("first");
    db.close();
    db = open();
    const reopened = new AgentStorage(legacy, logger, new SqliteAgentCatalog(db));
    expect(await reopened.get("first")).toBeNull();
    expect(await reopened.get("second")).toMatchObject({ title: "Restored", workspaceId: "moved" });
    expect((await reopened.listByWorkspace("moved")).map((agent) => agent.id)).toEqual(["second"]);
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

test("upgrades an existing catalog and uses indexes for cold startup and workspace reads", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-indexed-"));
  const path = join(home, "paseo.db");
  const logger = createTestLogger();
  const stamp = "2026-01-01T00:00:00Z";
  const base = parseStoredAgentRecord({
    id: "active",
    cwd: home,
    workspaceId: "workspace",
    provider: "codex",
    createdAt: stamp,
    updatedAt: stamp,
    lastStatus: "running",
    lastUserMessageAt: stamp,
    persistence: { provider: "codex", sessionId: "current", nativeHandle: "native" },
    previousSessions: [{ provider: "claude", sessionId: "previous" }],
  });
  const open = (schema = agentCatalogSchema) =>
    openDaemonDatabase({ path, logger, modules: [timelineSchema, schema] });
  let db = open({ ...agentCatalogSchema, migrations: agentCatalogSchema.migrations.slice(0, 1) });
  try {
    new SqliteAgentCatalog(db).importSnapshot([
      base,
      {
        ...base,
        id: "archived",
        lastStatus: "closed",
        archivedAt: stamp,
        lastUserMessageAt: "2026-02-01T00:00:00Z",
        persistence: { provider: "codex", sessionId: "archived" },
      },
      {
        ...base,
        id: "unassigned",
        provider: "claude",
        lastStatus: "closed",
        workspaceId: undefined,
        persistence: null,
        previousSessions: [],
      },
    ]);
    db.close();
    db = open();
    const catalog = new SqliteAgentCatalog(db);
    const scan = vi.spyOn(catalog, "read");
    const storage = new AgentStorage(home, logger, catalog);
    await storage.initialize();
    expect((await storage.listRestartCandidates()).map((row) => row.id)).toEqual(["active"]);
    expect((await storage.listWithoutWorkspace()).map((row) => row.id)).toEqual(["unassigned"]);
    expect((await storage.listActive()).map((row) => row.id)).toEqual(["active", "unassigned"]);
    const persistence: unknown[] = [];
    await storage.visitActivePersistence((record) => persistence.push(record));
    expect(persistence).toHaveLength(2);
    expect(persistence).toEqual(
      expect.arrayContaining([
        { provider: "claude", persistence: null, previousSessions: [] },
        {
          provider: base.provider,
          persistence: base.persistence,
          previousSessions: base.previousSessions,
        },
      ]),
    );
    const filtered: Array<string | undefined> = [];
    await storage.visitActivePersistence(
      (record) => filtered.push(record.persistence?.sessionId),
      new Set(["codex"]),
    );
    expect(filtered).toEqual(["current"]);
    await storage.visitActivePersistence(
      (record) => filtered.push(record.persistence?.sessionId),
      new Set(["claude"]),
    );
    expect(filtered.slice(1)).toEqual(expect.arrayContaining(["current", undefined]));
    expect((await storage.listByWorkspaces(["workspace"])).map((row) => row.id)).toEqual([
      "active",
    ]);
    expect(await storage.lastUserMessageAtByWorkspace(["workspace"])).toEqual(
      new Map([["workspace", "2026-02-01T00:00:00Z"]]),
    );
    expect(
      await storage.lastUserMessageAtByWorkspace(["workspace"], { excludeAgentIds: ["archived"] }),
    ).toEqual(new Map([["workspace", stamp]]));
    await storage.upsert({ ...base, lastStatus: "closed" });
    await storage.setTitle("active", "Updated");
    await storage.remove("unassigned");
    expect(await storage.listRestartCandidates()).toEqual([]);
    expect(await storage.get("active")).toMatchObject({ title: "Updated" });
    expect(await storage.count()).toBe(2);
    expect(scan).toHaveBeenCalledTimes(0);
    expect((await storage.listAll()).map((row) => row.id)).toEqual(["active", "archived"]);
    expect(await storage.get("active")).toMatchObject({ title: "Updated" });
    expect(scan).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("global prompt recency seeks by workspace and skips excluded, internal, and background rows", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-prompts-"));
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(db);
    const stamp = "2026-01-01T00:00:00Z";
    const latest = "2026-03-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      workspaceId: "a",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      lastUserMessageAt: stamp,
    });
    catalog.importSnapshot([
      base,
      { ...base, id: "top", lastUserMessageAt: latest },
      { ...base, id: "hidden", lastUserMessageAt: latest, internal: true },
      { ...base, id: "background", lastUserMessageAt: latest, background: true },
      { ...base, id: "archived", workspaceId: "b", archivedAt: stamp, lastUserMessageAt: latest },
      { ...base, id: "no-workspace", workspaceId: undefined, lastUserMessageAt: latest },
      { ...base, id: "excluded-workspace", workspaceId: "c", lastUserMessageAt: latest },
    ]);

    const storage = new AgentStorage(home, logger, catalog);
    const scan = vi.spyOn(catalog, "read");
    const excluded = ["top", "excluded-workspace"];
    const cold = await storage.lastUserMessageAtByWorkspace(undefined, {
      excludeAgentIds: excluded,
    });
    expect(cold).toEqual(
      new Map([
        ["a", stamp],
        ["b", latest],
      ]),
    );
    expect(scan).not.toHaveBeenCalled();
    await storage.listAll();
    expect(
      await storage.lastUserMessageAtByWorkspace(undefined, { excludeAgentIds: excluded }),
    ).toEqual(cold);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("indexes current and previous provider handles across migration and older writers", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-handles-"));
  const path = join(home, "paseo.db");
  const logger = createTestLogger();
  const open = (schema = agentCatalogSchema) =>
    openDaemonDatabase({ path, logger, modules: [timelineSchema, schema] });
  const olderSchema = {
    ...agentCatalogSchema,
    migrations: agentCatalogSchema.migrations.slice(0, 2),
  };
  const stamp = "2026-01-01T00:00:00Z";
  const handle = { provider: "codex", sessionId: "current", nativeHandle: "native" };
  const base = parseStoredAgentRecord({
    id: "agent",
    cwd: home,
    provider: "codex",
    createdAt: stamp,
    updatedAt: stamp,
    persistence: handle,
    previousSessions: [handle, { ...handle, sessionId: "old", nativeHandle: 42 }],
  });
  let db = open(olderSchema);
  try {
    new SqliteAgentCatalog(db).importSnapshot([base]);
    db.close();
    db = open();
    const catalog = new SqliteAgentCatalog(db);
    const scan = vi.spyOn(catalog, "read");
    const storage = new AgentStorage(home, logger, catalog);
    const lookup = (id: string, includePreviousSessions = false) =>
      storage.listByProviderSession("codex", id, { includePreviousSessions });
    expect(await lookup("current", true)).toHaveLength(1);
    expect(await lookup("native")).toHaveLength(1);
    expect(await lookup("old")).toEqual([]);
    expect(await lookup("old", true)).toHaveLength(1);
    expect(await lookup("42", true)).toEqual([]);
    expect(await storage.listByProviderSession("other", "native")).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
    db.close();
    db = open(olderSchema);
    const olderWriter = new SqliteAgentCatalog(db);
    olderWriter.upsert({
      ...base,
      persistence: { ...handle, sessionId: "new" },
      previousSessions: [],
    });
    expect(
      await new AgentStorage(home, logger, olderWriter).listByProviderSession("codex", "current"),
    ).toEqual([]);
    expect(
      await new AgentStorage(home, logger, olderWriter).listByProviderSession("codex", "new"),
    ).toHaveLength(1);
    olderWriter.remove(base.id);
    expect(
      await new AgentStorage(home, logger, olderWriter).listByProviderSession("codex", "new"),
    ).toEqual([]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("active reads with many empty workspaces rank candidates in requested workspace order", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-sparse-workspaces-"));
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const stamp = "2026-01-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      workspaceId: "a",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      lastUserMessageAt: stamp,
    });
    const catalog = new SqliteAgentCatalog(db);
    catalog.importSnapshot([
      base,
      { ...base, id: "second", workspaceId: "b" },
      { ...base, id: "archived", workspaceId: "b", archivedAt: stamp },
      { ...base, id: "third" },
      { ...base, id: "unrequested", workspaceId: "other" },
    ]);
    const lookup = vi.spyOn(catalog, "readWorkspace");
    const storage = new AgentStorage(home, logger, catalog);
    const requested = new Set([...Array.from({ length: 100 }, (_, i) => String(i)), "b", "a"]);
    expect((await storage.listByWorkspaces(requested)).map((record) => record.id)).toEqual([
      "second",
      "first",
      "third",
    ]);
    expect(lookup).not.toHaveBeenCalled();
    const singleMatch = new Set([...Array.from({ length: 100 }, (_, i) => String(i)), "a"]);
    const iterateRequest = vi.spyOn(singleMatch, Symbol.iterator);
    expect((await storage.listByWorkspaces(singleMatch)).map((record) => record.id)).toEqual([
      "first",
      "third",
    ]);
    expect(iterateRequest).not.toHaveBeenCalled();
    expect((await storage.lastUserMessageAtByWorkspace(singleMatch)).get("a")).toBe(stamp);
    expect(iterateRequest).not.toHaveBeenCalled();
    expect(
      await storage.lastUserMessageAtByWorkspace(singleMatch, {
        excludeAgentIds: ["first", "third"],
      }),
    ).toEqual(new Map());
    expect(Array.from((await storage.lastUserMessageAtByWorkspace(requested)).keys())).toEqual([
      "b",
      "a",
    ]);
    expect(
      (await storage.listByWorkspaces(requested, { includeArchived: true })).map(
        (record) => record.id,
      ),
    ).toEqual(["second", "archived", "first", "third"]);
    for (let index = 0; index < 65; index++) {
      catalog.upsert({ ...base, id: `dense-${index}`, workspaceId: `dense-${index}` });
    }
    const denseRequest = new Set([...requested, "other"]);
    expect(Array.from((await storage.lastUserMessageAtByWorkspace(denseRequest)).keys())).toEqual([
      "b",
      "a",
      "other",
    ]);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("cold daemon execution lookup reads only its indexed owner and follows writes", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-owner-"));
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const owner = { kind: "daemon", daemonId: "daemon", executionId: "exec" } as const;
    const stamp = "2026-01-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "first",
      cwd: home,
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
      owner,
    });
    const catalog = new SqliteAgentCatalog(db);
    catalog.importSnapshot([
      base,
      { ...base, id: "latest" },
      { ...base, id: "other", owner: { ...owner, daemonId: "other" } },
    ]);
    const scan = vi.spyOn(catalog, "read");
    const storage = new AgentStorage(home, logger, catalog);
    expect(await storage.findByDaemonExecution(owner)).toMatchObject({ id: "latest" });
    await storage.upsert({ ...base, owner: { ...owner, executionId: "next" } });
    await storage.remove("latest");
    expect(await storage.findByDaemonExecution(owner)).toBeNull();
    expect(await storage.findByDaemonExecution({ ...owner, executionId: "next" })).toMatchObject({
      id: "first",
    });
    expect(scan).not.toHaveBeenCalled();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("archive search skips untitled records only when placement cannot match", async () => {
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(db);
    const stamp = "2026-01-01T00:00:00Z";
    const base = parseStoredAgentRecord({
      id: "untitled",
      cwd: "/repo",
      workspaceId: "one",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
    });
    catalog.importSnapshot([
      base,
      { ...base, id: "titled", title: "Needle" },
      { ...base, id: "unassigned", workspaceId: undefined },
    ]);
    const storage = new AgentStorage("/unused", logger, catalog);
    const read = async (testPlacement: (id: string | undefined) => Promise<boolean>) => {
      const ids: string[] = [];
      for await (const batch of (await storage.archivedListingBatches(undefined, testPlacement))!) {
        for (const { id } of batch) ids.push(id);
      }
      return ids;
    };
    expect(await read(async () => false)).toEqual(["titled"]);
    const controller = new AbortController();
    const cancelledPlacement = vi.fn(async () => {
      controller.abort();
      return true;
    });
    const positions = vi.spyOn(catalog, "searchWorkspacePositions");
    await expect(
      storage.archivedListingBatches(undefined, cancelledPlacement, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelledPlacement).toHaveBeenCalledTimes(1);
    expect(positions).not.toHaveBeenCalled();

    expect(await read(async (workspaceId) => workspaceId === "one")).toEqual([
      "untitled",
      "titled",
    ]);
    expect(await read(async (workspaceId) => workspaceId === undefined)).toEqual([
      "titled",
      "unassigned",
    ]);
    expect(
      await read(async (workspaceId) => {
        if (workspaceId === "one") catalog.upsert({ ...base, workspaceId: "two" });
        return false;
      }),
    ).toEqual(["untitled", "titled", "unassigned"]);
    const batches = (await storage.archivedListingBatches(undefined, async () => false))!;
    const iterator = batches[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.map((record: { id: string }) => record.id)).toEqual([
      "titled",
    ]);
    catalog.upsert({ ...base, id: "unassigned", workspaceId: "now-matches" });
    expect((await iterator.next()).value?.map((record: { id: string }) => record.id)).toEqual([
      "unassigned",
    ]);
    expect((await iterator.next()).done).toBe(true);
    for (let index = 0; index < 4097; index++) {
      catalog.upsert({ ...base, id: `dense-${index}`, workspaceId: "dense" });
    }
    const dense = await read(async (workspaceId) => workspaceId === "dense");
    expect(dense).toHaveLength(4100);
    expect(dense[0]).toBe("untitled");
  } finally {
    db.close();
  }
});

test("archived listings leave subsequent scoped reads on the catalog", async () => {
  const home = mkdtempSync(join(tmpdir(), "agent-catalog-archive-"));
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(db);
    const stamp = "2026-01-01T00:00:00Z";
    const active = parseStoredAgentRecord({
      id: "active",
      cwd: home,
      workspaceId: "one",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
    });
    catalog.importSnapshot([active, { ...active, id: "archived", archivedAt: stamp }]);
    const storage = new AgentStorage(home, logger, catalog);
    expect((await storage.listActive({ includeArchived: true })).map(({ id }) => id)).toEqual([
      "active",
      "archived",
    ]);
    const readWorkspace = vi.spyOn(catalog, "readWorkspace");
    expect((await storage.listByWorkspaces(["one"])).map(({ id }) => id)).toEqual(["active"]);
    expect(readWorkspace).toHaveBeenCalledOnce();

    const batches = await storage.archivedListingBatches();
    catalog.upsert({ ...active, id: "added-after-scan-start" });
    const ids: string[] = [];
    for await (const batch of batches!) ids.push(...batch.map(({ id }) => id));
    expect(ids).toEqual(["active", "archived"]);

    catalog.upsert({ ...active, id: "newest", lastActivityAt: "2026-01-02T00:00:00.001Z" });
    const chronological = await storage.archivedListingBatches({});
    expect(chronological?.historyBoundary).toBeTypeOf("function");
    const rows = await chronological![Symbol.asyncIterator]().next();
    expect(rows.value?.[0]?.id).toBe("newest");
    expect(chronological?.historyBoundary?.()).toEqual({ updatedAt: Date.parse(stamp) });

    const cursor = await storage.archivedListingBatches({ through: Date.parse(stamp) });
    const cursorRows = await cursor![Symbol.asyncIterator]().next();
    expect(cursorRows.value?.map((row: { id: string }) => row.id)).toEqual([
      "active",
      "added-after-scan-start",
      "archived",
    ]);

    catalog.upsert({ ...active, id: "offset", updatedAt: "2026-01-02T02:00:00+02:00" });
    expect((await storage.archivedListingBatches({}))?.historyBoundary).toBeUndefined();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("History seeks across tied decimal and UUID IDs and falls back for other IDs", async () => {
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(db);
    const stamp = "2026-01-01T00:00:00Z";
    const uuid = "00000000-0000-4000-8000-000000000000";
    const ids = ["000000001", "2", uuid, "0", "10", "11"];
    const base = parseStoredAgentRecord({
      id: "0",
      cwd: "/repo",
      provider: "codex",
      createdAt: stamp,
      updatedAt: stamp,
    });
    catalog.importSnapshot(ids.map((id) => ({ ...base, id })));
    const storage = new AgentStorage("/unused", logger, catalog);
    expect(catalog.hasUnorderedHistoryIds()).toBe(false);
    const cursor = { through: Date.parse(stamp), id: "10" };
    const batches = (await storage.archivedListingBatches(cursor))!;
    const first = await batches[Symbol.asyncIterator]().next();
    if (new Intl.Collator().resolvedOptions().locale === "en-US") {
      const expected = ids
        .filter((id) => id.localeCompare(cursor.id) > 0)
        .sort((a, b) => a.localeCompare(b));
      expect(first.value?.map((record: { id: string }) => record.id)).toEqual(expected);
      expect(batches.historyBoundary?.().id).toBe("2");
    }
    catalog.upsert({ ...base, id: "legacy:some-name" });
    expect(catalog.hasUnorderedHistoryIds()).toBe(true);
    const fallback = (await storage.archivedListingBatches(cursor))!;
    await fallback[Symbol.asyncIterator]().next();
    expect(fallback.historyBoundary?.().id).toBeUndefined();
    catalog.remove("legacy:some-name");
    expect(catalog.hasUnorderedHistoryIds()).toBe(false);
  } finally {
    db.close();
  }
});

test("History timestamp ties seek by UUID while preserving cursor order", async () => {
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    const catalog = new SqliteAgentCatalog(db);
    const stamp = "2026-01-01T00:00:00Z";
    const id = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
    catalog.importSnapshot(
      Array.from({ length: 600 }, (_, index) =>
        parseStoredAgentRecord({
          id: id(599 - index),
          cwd: "/tmp",
          provider: "codex",
          createdAt: stamp,
          updatedAt: stamp,
        }),
      ),
    );
    expect(catalog.hasUnorderedHistoryIds()).toBe(false);
    const rows = catalog.readHistoryBatch("2026-01-01T00:00:00.000Z", id(300), 600, 3);
    expect(rows.map((row) => row.id)).toEqual([301, 302, 303].map(id));
    const storage = new AgentStorage("/tmp", logger, catalog);
    const batches = await storage.archivedListingBatches({
      through: Date.parse(stamp),
      id: id(300),
    });
    const first = await batches![Symbol.asyncIterator]().next();
    if (new Intl.Collator().resolvedOptions().locale === "en-US") {
      expect(first.value?.[0]?.id).toBe(id(301));
      expect(batches?.historyBoundary?.()).toEqual({ updatedAt: Date.parse(stamp), id: id(556) });
    }
  } finally {
    db.close();
  }
});
