import { setImmediate } from "node:timers/promises";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";
import type {
  ProjectPlacementPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../messages.js";
import { matchesAgentUpdatesFilter } from "../session/agent-updates/agent-updates-service.js";
import { candidateSnapshot, type AgentDirectoryCandidate } from "./directory.js";

type AgentFilter = Extract<SessionInboundMessage, { type: "fetch_agents_request" }>["filter"];
type Entry = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"]["entries"][number];
type Placement = ProjectPlacementPayload | null;
type PlacementLookup = (workspaceId: string | undefined) => Placement | Promise<Placement>;
const CANDIDATES_PER_TURN = 8192;

export function cacheAgentPagePlacements(load: PlacementLookup): PlacementLookup {
  const placements = new Map<string, Placement | Promise<Placement>>();
  return (id) => {
    if (!id) return null;
    const existing = placements.get(id);
    if (existing !== undefined) return existing;
    const result = load(id);
    const value =
      result instanceof Promise
        ? result.then((resolved) => {
            placements.set(id, resolved);
            return resolved;
          })
        : result;
    placements.set(id, value);
    return value;
  };
}

export async function collectAgentDirectoryPage({
  candidates,
  limit,
  getPlacement,
  filter,
  search,
}: {
  candidates: Iterable<AgentDirectoryCandidate>;
  limit: number;
  getPlacement: PlacementLookup;
  filter?: AgentFilter;
  search?: string;
}): Promise<Entry[]> {
  const matchesSearch = search ? prepareAgentHistoryQuery(search) : null;
  const entries: Entry[] = [];
  const iterator = candidates[Symbol.iterator]();
  let candidatesThisTurn = 0;

  function rowFor(candidate: AgentDirectoryCandidate) {
    return "stored" in candidate ? candidate.stored : candidate;
  }

  function append(candidate: AgentDirectoryCandidate, project: Placement): void {
    if (!project || (matchesSearch && !matchesSearch({ agent: rowFor(candidate), project })))
      return;
    const agent = candidateSnapshot(candidate);
    if (matchesAgentUpdatesFilter({ agent, project, filter })) entries.push({ agent, project });
  }

  async function appendColdBatch(
    candidate: AgentDirectoryCandidate,
    placement: Promise<Placement>,
  ) {
    const batch = [candidate];
    const pending: (Placement | Promise<Placement>)[] = [placement];
    while (batch.length < 25) {
      const following = iterator.next();
      if (following.done) break;
      batch.push(following.value);
      pending.push(getPlacement(rowFor(following.value).workspaceId));
    }
    const resolved = await Promise.all(pending);
    for (let index = 0; index < batch.length && entries.length <= limit; index++) {
      append(batch[index]!, resolved[index]!);
    }
    return batch.length;
  }

  try {
    for (let next = iterator.next(); !next.done; next = iterator.next()) {
      const candidate = next.value;
      const placement = getPlacement(rowFor(candidate).workspaceId);
      if (placement instanceof Promise) {
        candidatesThisTurn += (await appendColdBatch(candidate, placement)) - 1;
      } else {
        append(candidate, placement);
      }
      if (entries.length > limit) return entries;
      // A sparse search can otherwise keep the daemon from servicing other requests.
      if (++candidatesThisTurn >= CANDIDATES_PER_TURN) {
        candidatesThisTurn = 0;
        await setImmediate();
      }
    }
    return entries;
  } finally {
    iterator.return?.();
  }
}
