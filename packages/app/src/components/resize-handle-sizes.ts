import { MIN_SPLIT_SIZE } from "@/stores/workspace-layout-constants";

export function prepareResizeHandleSizes(sizes: number[], index: number, minSize = MIN_SPLIT_SIZE) {
  const leftSize = sizes[index];
  const rightSize = sizes[index + 1];
  if (leftSize === undefined || rightSize === undefined || leftSize + rightSize <= 0) {
    const unchanged = sizes.slice();
    return (_deltaRatio: number) => unchanged;
  }

  const pairSize = leftSize + rightSize;
  const minLeftSize = Math.min(minSize, pairSize / 2);
  const maxLeftSize = pairSize - minLeftSize;
  let lastLeftSize: number | undefined;
  let lastPreview: number[];
  return (deltaRatio: number) => {
    const nextLeftSize = Math.min(maxLeftSize, Math.max(minLeftSize, leftSize + deltaRatio));
    if (Object.is(lastLeftSize, nextLeftSize)) return lastPreview;
    const nextSizes = sizes.slice();
    nextSizes[index] = nextLeftSize;
    nextSizes[index + 1] = pairSize - nextLeftSize;
    lastLeftSize = nextLeftSize;
    lastPreview = nextSizes;
    return nextSizes;
  };
}
