import { useMemo } from "react";
import { FlatList } from "@/components/ui/scroll-view";
import { flattenDiffTree } from "./diff-tree";
import type { ChangesTreeListProps } from "./changes-tree-list-types";

export function ChangesTreeList({ tree, collapsed, stats, ...props }: ChangesTreeListProps) {
  const rows = useMemo(() => flattenDiffTree(tree, collapsed, stats), [tree, collapsed, stats]);
  return <FlatList {...props} data={rows} />;
}
