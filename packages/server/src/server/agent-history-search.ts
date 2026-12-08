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

const MAX_CACHED_PLACEMENTS = 512;

/** Search the names people recall, never an incomplete subset of transcripts. */
export function prepareAgentHistoryQuery(query: string) {
  const tokens = tokenizeQuery(query).map((token) => ({
    token,
    options: { fuzzy: fuzzyPolicyForToken(token) },
  }));
  if (tokens.length === 0) return () => true;
  const titleTokensByPlacement = new Map<ProjectPlacementPayload, typeof tokens | null>();
  return ({ agent, project }: AgentHistorySearchCandidate): boolean => {
    let titleTokens = titleTokensByPlacement.get(project);
    if (titleTokens === undefined) {
      if (titleTokensByPlacement.size === MAX_CACHED_PLACEMENTS) titleTokensByPlacement.clear();
      // Keep the early exits for placements that occur only once.
      titleTokensByPlacement.set(project, null);
      const fields = [
        project.workspaceName,
        agent.title,
        project.checkout.currentBranch,
        project.projectName,
      ];
      for (const { token, options } of tokens) {
        if (!fields.some((field) => field && scoreMatch(token, field, options))) return false;
      }
      return true;
    }
    if (titleTokens === null) {
      const fields = [project.workspaceName, project.checkout.currentBranch, project.projectName];
      titleTokens = tokens.filter(
        ({ token, options }) => !fields.some((field) => field && scoreMatch(token, field, options)),
      );
      titleTokensByPlacement.set(project, titleTokens);
    }
    for (const { token, options } of titleTokens) {
      if (!agent.title || !scoreMatch(token, agent.title, options)) return false;
    }
    return true;
  };
}
