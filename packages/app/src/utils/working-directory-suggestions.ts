import { preparePathMatcher } from "@getpaseo/protocol/search/text-match";

export interface BuildWorkingDirectorySuggestionsInput {
  recommendedPaths: string[];
  serverPaths: string[];
  query: string;
}

export function buildWorkingDirectorySuggestions(
  input: BuildWorkingDirectorySuggestionsInput,
): string[] {
  const query = input.query.trim();
  const recommended = uniquePaths(input.recommendedPaths);
  if (!query) {
    return recommended;
  }

  const normalizedQuery = normalizePath(query);
  const matchingRecommended =
    normalizedQuery === "~" || normalizedQuery === "~/"
      ? recommended
      : filterRecommendedPaths(recommended, normalizedQuery);

  // Server paths are already ranked by the daemon. Recommended paths use the
  // same shared matcher, then keep their existing recommendation order.
  return uniquePaths([...matchingRecommended, ...input.serverPaths]);
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const path of paths) {
    const trimmed = path.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    ordered.push(trimmed);
  }
  return ordered;
}

function filterRecommendedPaths(recommended: string[], normalizedQuery: string): string[] {
  const matchesPath = preparePathMatcher(normalizedQuery);
  return recommended.filter((path) => matchesPath(normalizePath(path)));
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, "/").toLowerCase();
}
