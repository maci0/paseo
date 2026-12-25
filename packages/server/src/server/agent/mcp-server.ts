import type { McpServer } from "@modelcontextprotocol/server";

import { createPaseoMcpServer } from "./mcp-server-core.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

export { createPaseoMcpServer };

export async function createAgentMcpServer(options: AgentMcpServerOptions): Promise<McpServer> {
  return createPaseoMcpServer(await createPaseoToolCatalog(options), {
    name: "agent-mcp",
    version: "2.0.0",
  });
}
