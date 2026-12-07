import { useMemo } from "react";
import { VirtualizedList } from "react-native";
import {
  useIsInsideBottomSheet,
  useSheetScrollMetricsProps,
} from "@/components/ui/bottom-sheet-scope";
import type { ChangesTreeListProps } from "./changes-tree-list-types";
import { indexVisibleDiffRows, type DiffTreeRows } from "./diff-tree";

const getItem = (rows: DiffTreeRows, index: number) => rows.at(index);
const getItemCount = (rows: DiffTreeRows) => rows.length;

export function ChangesTreeList({ tree, collapsed, stats, ...props }: ChangesTreeListProps) {
  const rows = useMemo(
    () => indexVisibleDiffRows(tree, collapsed, stats),
    [tree, collapsed, stats],
  );
  const inSheet = useIsInsideBottomSheet();
  const metricsProps = useSheetScrollMetricsProps(inSheet, undefined, undefined, props.style);
  return (
    <VirtualizedList
      {...props}
      {...metricsProps}
      data={rows}
      getItem={getItem}
      getItemCount={getItemCount}
    />
  );
}
