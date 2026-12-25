import type { PluginServerContribution } from "@getpaseo/plugin/server";
import plugin0 from "./antigravity-provider/index.server.js";
import plugin1 from "./claude-usage-source/index.server.js";
import plugin2 from "./cloudflared-tunnel/index.server.js";
import plugin3 from "./codex-usage-source/index.server.js";
import plugin4 from "./copilot-usage-source/index.server.js";
import plugin5 from "./cursor-usage-source/index.server.js";
import plugin6 from "./fx-provider/index.server.js";
import plugin7 from "./goose-provider/index.server.js";
import plugin8 from "./grok-usage-source/index.server.js";
import plugin9 from "./hermes-provider/index.server.js";
import plugin10 from "./hoplite-provider/index.server.js";
import plugin11 from "./kimi-usage-source/index.server.js";
import plugin12 from "./minimax-usage-source/index.server.js";
import plugin13 from "./mistral-vibe-provider/index.server.js";
import plugin14 from "./muse-provider/index.server.js";
import plugin15 from "./omp-usage-source/index.server.js";
import plugin16 from "./opencode-go-usage-source/index.server.js";
import plugin17 from "./openrouter-host-usage-source/index.server.js";
import plugin18 from "./tailscale-funnel/index.server.js";
import plugin19 from "./worktree-include/index.server.js";
import plugin20 from "./zai-usage-source/index.server.js";

export const builtinPluginContributions: Readonly<Record<string, PluginServerContribution>> = {
  "antigravity-provider": plugin0,
  "claude-usage-source": plugin1,
  "cloudflared-tunnel": plugin2,
  "codex-usage-source": plugin3,
  "copilot-usage-source": plugin4,
  "cursor-usage-source": plugin5,
  "fx-provider": plugin6,
  "goose-provider": plugin7,
  "grok-usage-source": plugin8,
  "hermes-provider": plugin9,
  "hoplite-provider": plugin10,
  "kimi-usage-source": plugin11,
  "minimax-usage-source": plugin12,
  "mistral-vibe-provider": plugin13,
  "muse-provider": plugin14,
  "omp-usage-source": plugin15,
  "opencode-go-usage-source": plugin16,
  "openrouter-host-usage-source": plugin17,
  "tailscale-funnel": plugin18,
  "worktree-include": plugin19,
  "zai-usage-source": plugin20,
};
