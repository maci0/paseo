import type { AgentSnapshotPayload, ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import {
  fuzzyPolicyForToken,
  scoreMatch,
  tokenizeQuery,
} from "@getpaseo/protocol/search/text-match";

export interface AgentHistorySearchCandidate {
  agent: { title?: AgentSnapshotPayload["title"] };
  project: ProjectPlacementPayload;
}

/** Search the names people recall, never an incomplete subset of transcripts. */
export function prepareAgentHistoryQuery(query: string) {
  const tokens = tokenizeQuery(query).map((token) => ({
    token,
    options: { fuzzy: fuzzyPolicyForToken(token) },
  }));
  return ({ agent, project }: AgentHistorySearchCandidate): boolean => {
    const fields = [
      project.workspaceName,
      agent.title,
      project.checkout.currentBranch,
      project.projectName,
    ];
    for (const { token, options } of tokens) {
      if (!fields.some((field) => field && scoreMatch(token, field, options))) {
        return false;
      }
    }
    return true;
  };
}
