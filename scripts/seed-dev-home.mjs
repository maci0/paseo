import {
  cpSync,
  realpathSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export function seedPaseoHome(source, target) {
  if (!existsSync(source)) {
    console.log(`  Seed:    skipped (${source} missing)`);
    return;
  }

  if (source === target) {
    console.log("  Seed:    skipped (source is target)");
    return;
  }

  if (process.env.PASEO_DEV_RESET_HOME !== "1" && hasEntries(target)) {
    console.log(`  Seed:    skipped (${target} already has data)`);
    return;
  }

  const configPath = join(source, "config.json");
  const config = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""))
    : { version: 1 };

  if (process.env.PASEO_DEV_RESET_HOME === "1") {
    rmSync(target, { recursive: true, force: true });
  }

  mkdirSync(target, { recursive: true });
  console.log(`  Seed:    copying metadata from ${source}`);
  copyJsonTree(join(source, "projects"), join(target, "projects"));
  copyCatalogs(source, target);

  // A snapshot does not own the source daemon's pending work. Recovery normalizes
  // copied running records on startup without sending a prompt when disabled.
  config.agents = { ...config.agents, resumeOnStartup: false };
  writeFileSync(join(target, "config.json"), JSON.stringify(config, null, 2));

  console.log(`  Seed:    copied metadata from ${source}`);
}

function copyCatalogs(source, target) {
  const filename = join(source, "paseo.db");
  if (!existsSync(filename)) {
    copyJsonTree(join(source, "agents"), join(target, "agents"));
    return;
  }
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const hasTable = database.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
    );
    if (
      hasTable.get("agent_catalog_state") &&
      database.prepare("SELECT 1 FROM agent_catalog_state").get()
    ) {
      let index = 0;
      const rows = database.prepare("SELECT record FROM agent_catalog_records ORDER BY position");
      for (const { record } of rows.iterate()) {
        const directory = join(target, "agents", String(Math.floor(index / 1000)));
        if (index % 1000 === 0) mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, `${index++}.json`), record);
      }
    } else {
      copyJsonTree(join(source, "agents"), join(target, "agents"));
    }
    if (
      hasTable.get("workspace_registry_state") &&
      database.prepare("SELECT 1 FROM workspace_registry_state").get()
    ) {
      exportWorkspaceCatalog(database, target);
    }
  } finally {
    database.close();
  }
}

function exportWorkspaceCatalog(database, target) {
  const projects = join(target, "projects");
  mkdirSync(projects, { recursive: true });
  const output = openSync(join(projects, "workspaces.json"), "w");
  try {
    let buffer = "[";
    let separator = "";
    const rows = database.prepare(
      "SELECT record FROM workspace_registry_records ORDER BY position",
    );
    for (const { record } of rows.iterate()) {
      buffer += separator + record;
      separator = ",";
      if (buffer.length >= 64 * 1024) {
        writeFileSync(output, buffer);
        buffer = "";
      }
    }
    writeFileSync(output, buffer + "]");
  } finally {
    closeSync(output);
  }
}

// Durable JSON metadata only. Runtime files (pid files, sockets, logs) must not be copied.
function copyJsonTree(source, target) {
  if (!existsSync(source)) {
    return;
  }

  cpSync(source, target, {
    recursive: true,
    dereference: true,
    filter: (path) => isDirectory(path) || path.endsWith(".json"),
  });
}

function hasEntries(path) {
  try {
    return readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  seedPaseoHome(process.argv[2], process.argv[3]);
}
