import { join } from "node:path";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { agentCatalogSchema, SqliteAgentCatalog } from "../agent/agent-catalog-storage.js";
import { timelineSchema } from "../agent/timeline/internal/sqlite-backend.js";
import { openDaemonDatabase } from "../database/index.js";

export async function withPersistedAgentStorage<T>(
  home: string,
  read: (storage: AgentStorage) => Promise<T>,
): Promise<T> {
  const logger = createTestLogger();
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    logger,
    modules: [timelineSchema, agentCatalogSchema],
  });
  try {
    return await read(
      new AgentStorage(join(home, "agents"), logger, new SqliteAgentCatalog(database)),
    );
  } finally {
    database.close();
  }
}
