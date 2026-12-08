import type { FlatListProps } from "react-native";
import type { computeDirStats, DiffTreeDirNode, DiffTreeRow } from "./diff-tree";

export type ChangesTreeListProps = Pick<
  FlatListProps<DiffTreeRow>,
  "renderItem" | "keyExtractor" | "style" | "contentContainerStyle" | "testID"
> & {
  tree: DiffTreeDirNode;
  collapsed: ReadonlySet<string>;
  stats: ReturnType<typeof computeDirStats>;
};
