import { memo, useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { StyleSheet } from "react-native-unistyles";
// The sheet-aware list: inside a bottom sheet the tree scrolls with the sheet
// gesture, and outside one it is the ordinary React Native FlatList.
import { FlatList } from "@/components/ui/scroll-view";
import type { WorkingDiffMode } from "@/git/diff-document";
import { createChangedFileSelection } from "@/git/changed-file-selection";
import { DiffFolderRow } from "@/git/diff-folder-row";
import {
  buildDiffTree,
  collectDirPaths,
  computeDirStats,
  compressSingleChildChains,
  flattenDiffTree,
  type DiffTreeRow,
} from "@/git/diff-tree";
import { FileHeader } from "@/git/file-header";
import type { DiffFileHeader } from "@/git/diff-snapshot";

export interface ChangedFilesTreeProps {
  files: DiffFileHeader[];
  mode: WorkingDiffMode;
  onSelectFile: (path: string) => void;
  collapsedFolderPaths: string[];
  onCollapsedFolderPathsChange: (paths: string[]) => void;
}

/** The changed-files tree shared by the desktop Changes rail and the compact Jump to file sheet. */
export const ChangedFilesTree = memo(function ChangedFilesTree({
  files,
  mode,
  onSelectFile,
  collapsedFolderPaths,
  onCollapsedFolderPathsChange,
}: ChangedFilesTreeProps) {
  const [selection] = useState(createChangedFileSelection);
  const compressedTree = useMemo(() => compressSingleChildChains(buildDiffTree(files)), [files]);
  const statsByNode = useMemo(() => computeDirStats(compressedTree), [compressedTree]);
  const allFolderPaths = useMemo(() => collectDirPaths(compressedTree), [compressedTree]);
  const collapsedFolders = useMemo(() => new Set(collapsedFolderPaths), [collapsedFolderPaths]);
  const items = useMemo(
    () => flattenDiffTree(compressedTree, collapsedFolders, statsByNode),
    [collapsedFolders, compressedTree, statsByNode],
  );
  const handleSelectFile = useCallback(
    (path: string) => {
      selection.select(path);
      onSelectFile(path);
    },
    [onSelectFile, selection],
  );
  const handleToggleFolder = useCallback(
    (dirPath: string) => {
      const next = collapsedFolders.has(dirPath)
        ? Array.from(collapsedFolders).filter((path) => path !== dirPath)
        : [...collapsedFolders, dirPath];
      onCollapsedFolderPathsChange(next);
    },
    [collapsedFolders, onCollapsedFolderPathsChange],
  );
  const handleCollapseFolder = useCallback(
    (dirPath: string) => {
      const prefix = `${dirPath}/`;
      onCollapsedFolderPathsChange([
        ...new Set([
          ...collapsedFolders,
          ...allFolderPaths.filter(
            (folderPath) => folderPath === dirPath || folderPath.startsWith(prefix),
          ),
        ]),
      ]);
    },
    [allFolderPaths, collapsedFolders, onCollapsedFolderPathsChange],
  );
  const renderItem = useCallback(
    ({ item }: { item: DiffTreeRow }) => (
      <ChangedFileTreeRow
        item={item}
        selection={selection}
        mode={mode}
        collapsed={item.kind === "folder" && collapsedFolders.has(item.dirPath)}
        handleCollapseFolder={handleCollapseFolder}
        handleSelectFile={handleSelectFile}
        handleToggleFolder={handleToggleFolder}
      />
    ),
    [collapsedFolders, handleCollapseFolder, handleSelectFile, handleToggleFolder, mode, selection],
  );
  const keyExtractor = useCallback(
    (item: DiffTreeRow) =>
      item.kind === "folder" ? `folder-${item.dirPath}` : `file-${item.file.path}`,
    [],
  );

  return (
    <FlatList
      data={items}
      renderItem={renderItem}
      keyExtractor={keyExtractor}
      style={styles.scrollView}
      contentContainerStyle={styles.contentContainer}
      testID="changes-file-tree"
    />
  );
});

function ChangedFileTreeRow({
  item,
  selection,
  mode,
  collapsed,
  handleCollapseFolder,
  handleSelectFile,
  handleToggleFolder,
}: {
  item: DiffTreeRow;
  selection: ReturnType<typeof createChangedFileSelection>;
  mode: WorkingDiffMode;
  collapsed: boolean;
  handleCollapseFolder: (path: string) => void;
  handleSelectFile: (path: string) => void;
  handleToggleFolder: (path: string) => void;
}) {
  const path = item.kind === "folder" ? item.dirPath : item.file.path;
  const subscribe = useCallback(
    (listener: () => void) => selection.subscribe(path, listener),
    [path, selection],
  );
  const snapshot = () => selection.isSelected(path);
  const isSelected = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (item.kind === "folder") {
    return (
      <DiffFolderRow
        dirPath={item.dirPath}
        displayName={item.displayName}
        depth={item.depth}
        collapsed={collapsed}
        isSelected={isSelected}
        additions={item.additions}
        deletions={item.deletions}
        onToggle={handleToggleFolder}
        onCollapse={handleCollapseFolder}
        onSelect={selection.select}
        onCopyPath={mode.onCopyPath}
        onCopyRelativePath={mode.onCopyRelativePath}
        onReveal={mode.onReveal}
        revealTargetName={mode.revealTargetName}
        onDuplicate={mode.onDuplicate}
        onRevert={mode.onRevert}
        testID={`diff-folder-${item.dirPath}`}
      />
    );
  }
  return (
    <FileHeader
      file={item.file}
      workspaceFileDragScope={mode.workspaceFileDragScope}
      bodyVisible={false}
      showsBodyState={false}
      isSelected={isSelected}
      depth={item.depth}
      showDir={false}
      onActivate={handleSelectFile}
      onSelect={selection.select}
      onOpenFile={mode.onOpenFile}
      onOpenToSide={mode.onOpenToSide}
      onAddToChat={mode.onAddToChat}
      onCopyPath={mode.onCopyPath}
      onCopyRelativePath={mode.onCopyRelativePath}
      onReveal={mode.onReveal}
      revealTargetName={mode.revealTargetName}
      onDownload={mode.onDownload}
      onDuplicate={mode.onDuplicate}
      onRevert={mode.onRevert}
      testID={`diff-tree-file-${item.fileIndex}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  scrollView: {
    flex: 1,
  },
  contentContainer: {
    paddingBottom: theme.spacing[8],
  },
}));
