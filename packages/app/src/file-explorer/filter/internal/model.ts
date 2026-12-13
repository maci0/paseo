import { describeWorkspaceFilePath } from "@/command-center/workspace-file-search-model";
import { isHiddenExplorerPath } from "@/file-explorer/visibility";

export interface FileFilterResponse {
  /** The query these entries answer. */
  query: string;
  entries: readonly { path: string; kind: "file" | "directory" }[];
}

export interface FileFilterMatch {
  kind: "file" | "directory";
  path: string;
  name: string;
  /** The folder holding the match; empty at the workspace root. */
  directory: string;
}

export type FileFilterView =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "error"; message: string }
  | { status: "results"; matches: readonly FileFilterMatch[] };

const projectedMatches = new WeakMap<
  FileFilterResponse["entries"],
  { showHiddenFiles: boolean; matches: readonly FileFilterMatch[] }
>();

/** What the filtered list shows. Earlier matches stay up until the search answers or fails. */
export function resolveFileFilterView({
  query,
  response,
  error,
  isFetching,
  showHiddenFiles,
}: {
  query: string;
  response: FileFilterResponse | undefined;
  error: string | null;
  isFetching: boolean;
  showHiddenFiles: boolean;
}): FileFilterView {
  if (error !== null && !isFetching) return { status: "error", message: error };
  if (response?.entries.length) {
    let projection = projectedMatches.get(response.entries);
    if (projection?.showHiddenFiles !== showHiddenFiles) {
      const matches: FileFilterMatch[] = [];
      for (const entry of response.entries) {
        if (showHiddenFiles || !isHiddenExplorerPath(entry.path)) {
          matches.push({ ...describeWorkspaceFilePath(entry.path), kind: entry.kind });
        }
      }
      projection = { showHiddenFiles, matches };
      projectedMatches.set(response.entries, projection);
    }
    if (projection.matches.length > 0) return { status: "results", matches: projection.matches };
  }
  if (response?.query === query) return { status: "empty" };
  return { status: "loading" };
}
