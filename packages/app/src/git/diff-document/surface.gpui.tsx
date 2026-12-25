import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { lineNumberGutterWidth } from "@/components/code-insets";
import { buildUnifiedDiffLines } from "@/utils/diff-layout";
import { compactHighlightTokens, formatDiffContentText } from "@/utils/diff-rendering";
import { DocumentFileHeader } from "./document-file-header";
import { retainHorizontalOffsetMapForPaths } from "./horizontal-offsets";
import type { DiffPalette, DiffSurfaceProps } from "./types";

// GPUI has no Skia canvas, so this surface lays each diff line out with plain React Native
// views and text. The canvas-only features of the mobile surface (inline review threads,
// drag selection, scroll-to-file) are not part of it. It always lays lines out unified: the
// split layout is offered only where `isWeb` holds, so callers never pass it on GPUI.

type LineType = "add" | "remove" | "context" | "header";

interface CodeStyle {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

interface CompactToken {
  text: string;
  style: string | null;
}

interface LineCell {
  type: LineType;
  lineNumber: number | null;
  tokens: readonly CompactToken[];
  displayText: string;
}

interface BodyStyles {
  bodyStyle: ViewStyle;
  statusTextStyle: TextStyle;
  rowStyles: Record<LineType, ViewStyle>;
  headerTextStyle: TextStyle;
  bodyTextStyle: TextStyle;
  gutterStyles: Record<Exclude<LineType, "header">, TextStyle>;
  defaultTokenStyle: TextStyle;
  syntaxStyles: Map<string, TextStyle>;
}

const EMPTY_TOKENS: readonly CompactToken[] = Object.freeze([]);
const EMPTY_STYLE: ViewStyle = {};
const MONOSPACE = "monospace";
const CODE_PADDING = 8;

export function DiffSurface(props: DiffSurfaceProps) {
  const {
    files,
    mode,
    displayPreferences,
    palette,
    collapsedFilePaths,
    onToggleFile,
    selectedPath,
    onSelectPath,
    scrollStateRef,
    contentInsetBottom,
  } = props;
  const scrollRef = useRef<ScrollView>(null);
  const horizontalOffsetsRef = useRef<Map<string, number> | null>(null);
  if (horizontalOffsetsRef.current === null) {
    horizontalOffsetsRef.current = new Map(
      Object.entries(scrollStateRef?.current.horizontalOffsets ?? {}),
    );
  }
  const pendingScrollRestoreRef = useRef<number | null>(
    scrollStateRef && scrollStateRef.current.verticalOffset > 0
      ? scrollStateRef.current.verticalOffset
      : null,
  );
  const code = useMemo<CodeStyle>(
    () => ({
      fontFamily: displayPreferences.monoFontFamily.trim() || MONOSPACE,
      fontSize: displayPreferences.codeFontSize,
      lineHeight: Math.round(displayPreferences.codeFontSize * 1.5),
    }),
    [displayPreferences.monoFontFamily, displayPreferences.codeFontSize],
  );
  const contentStyle = useMemo<ViewStyle>(
    () => ({ paddingBottom: contentInsetBottom ?? 0 }),
    [contentInsetBottom],
  );
  useLayoutEffect(() => {
    const retained = retainHorizontalOffsetMapForPaths(
      horizontalOffsetsRef.current!,
      files.map((file) => file.path),
    );
    horizontalOffsetsRef.current = retained;
    if (scrollStateRef) {
      scrollStateRef.current.horizontalOffsets = Object.fromEntries(retained);
    }
  }, [files, scrollStateRef]);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = event.nativeEvent.contentOffset.y;
      }
    },
    [scrollStateRef],
  );
  const handleHorizontalScroll = useCallback(
    (path: string, offset: number) => {
      horizontalOffsetsRef.current!.set(path, offset);
      if (!scrollStateRef) return;
      Object.defineProperty(scrollStateRef.current.horizontalOffsets, path, {
        configurable: true,
        enumerable: true,
        value: offset,
        writable: true,
      });
    },
    [scrollStateRef],
  );
  const handleContentSizeChange = useCallback((_width: number, height: number) => {
    const pendingRestore = pendingScrollRestoreRef.current;
    if (pendingRestore !== null && height > 0) {
      pendingScrollRestoreRef.current = null;
      scrollRef.current?.scrollTo({ y: pendingRestore, animated: false });
    }
  }, []);
  const horizontalOffsets = horizontalOffsetsRef.current;
  return (
    <ScrollView
      ref={scrollRef}
      testID="git-diff-scroll"
      style={[styles.fill, { backgroundColor: palette.surface }]}
      contentContainerStyle={contentStyle}
      onScroll={handleScroll}
      onContentSizeChange={handleContentSizeChange}
      scrollEventThrottle={16}
    >
      {files.map((file, fileIndex) => (
        <FileSection
          key={file.path}
          file={file}
          fileIndex={fileIndex}
          isCollapsed={collapsedFilePaths.has(file.path)}
          isSelected={selectedPath === file.path}
          mode={mode}
          wrapLines={displayPreferences.wrapLines}
          palette={palette}
          code={code}
          initialHorizontalOffset={horizontalOffsets.get(file.path) ?? 0}
          onToggleFile={onToggleFile}
          onSelectPath={onSelectPath}
          onHorizontalScroll={handleHorizontalScroll}
        />
      ))}
    </ScrollView>
  );
}

interface FileSectionProps {
  file: ParsedDiffFile;
  fileIndex: number;
  isCollapsed: boolean;
  isSelected: boolean;
  mode: DiffSurfaceProps["mode"];
  wrapLines: boolean;
  palette: DiffPalette;
  code: CodeStyle;
  initialHorizontalOffset: number;
  onToggleFile: (path: string) => void;
  onSelectPath: (path: string) => void;
  onHorizontalScroll: (path: string, offset: number) => void;
}

const FileSection = memo(function FileSection({
  file,
  fileIndex,
  isCollapsed,
  isSelected,
  mode,
  wrapLines,
  palette,
  code,
  initialHorizontalOffset,
  onToggleFile,
  onSelectPath,
  onHorizontalScroll,
}: FileSectionProps) {
  const section = useMemo(
    () => ({ file, fileIndex, path: file.path, isCollapsed }),
    [file, fileIndex, isCollapsed],
  );
  return (
    <View>
      <DocumentFileHeader
        file={section}
        selectedPath={isSelected ? file.path : null}
        mode={mode}
        onToggleFile={onToggleFile}
        onSelectPath={onSelectPath}
      />
      {isCollapsed ? null : (
        <FileBody
          file={file}
          fileIndex={fileIndex}
          wrapLines={wrapLines}
          palette={palette}
          code={code}
          initialHorizontalOffset={initialHorizontalOffset}
          onHorizontalScroll={onHorizontalScroll}
        />
      )}
    </View>
  );
}, fileSectionPropsEqual);

function fileSectionPropsEqual(previous: FileSectionProps, next: FileSectionProps): boolean {
  if (!fileSectionIdentityMatches(previous, next)) return false;
  return sameDiffMode(previous.mode, next.mode);
}

function fileSectionIdentityMatches(previous: FileSectionProps, next: FileSectionProps): boolean {
  return (
    previous.file === next.file &&
    previous.fileIndex === next.fileIndex &&
    previous.isCollapsed === next.isCollapsed &&
    previous.isSelected === next.isSelected &&
    previous.wrapLines === next.wrapLines &&
    previous.palette === next.palette &&
    previous.code === next.code &&
    previous.initialHorizontalOffset === next.initialHorizontalOffset &&
    previous.onToggleFile === next.onToggleFile &&
    previous.onSelectPath === next.onSelectPath &&
    previous.onHorizontalScroll === next.onHorizontalScroll
  );
}

function sameDiffMode(previous: DiffSurfaceProps["mode"], next: DiffSurfaceProps["mode"]): boolean {
  if (previous.kind !== next.kind) return false;
  if (previous.kind === "commit" || next.kind === "commit") return true;
  return (
    previous.onFilePress === next.onFilePress &&
    previous.workspaceFileDragScope === next.workspaceFileDragScope &&
    previous.onOpenFile === next.onOpenFile &&
    previous.onOpenToSide === next.onOpenToSide &&
    previous.onAddToChat === next.onAddToChat &&
    previous.onCopyPath === next.onCopyPath &&
    previous.onCopyRelativePath === next.onCopyRelativePath &&
    previous.onReveal === next.onReveal &&
    previous.revealTargetName === next.revealTargetName &&
    previous.onDownload === next.onDownload &&
    previous.onDuplicate === next.onDuplicate &&
    previous.onRevert === next.onRevert
  );
}

interface FileBodyProps {
  file: ParsedDiffFile;
  fileIndex: number;
  wrapLines: boolean;
  palette: DiffPalette;
  code: CodeStyle;
  initialHorizontalOffset: number;
  onHorizontalScroll: (path: string, offset: number) => void;
}

const FileBody = memo(function FileBody({
  file,
  fileIndex,
  wrapLines,
  palette,
  code,
  initialHorizontalOffset,
  onHorizontalScroll,
}: FileBodyProps) {
  const { t } = useTranslation();
  const rows = useMemo(
    () => (file.status === "binary" || file.status === "too_large" ? [] : bodyRows(file)),
    [file],
  );
  const gutterWidth = useMemo(
    () => lineNumberGutterWidth(maxLineNumber(file), code.fontSize),
    [file, code.fontSize],
  );
  const bodyStyles = useMemo<BodyStyles>(() => {
    const headerTextStyle: TextStyle = { ...code, color: palette.foregroundMuted };
    const bodyTextStyle: TextStyle = { ...code, color: palette.foreground };
    const syntaxStyles = new Map<string, TextStyle>();
    for (const [tokenStyle, color] of Object.entries(palette.syntax)) {
      syntaxStyles.set(tokenStyle, { color });
    }
    return {
      bodyStyle: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: palette.border },
      statusTextStyle: { color: palette.foregroundMuted, fontFamily: code.fontFamily },
      rowStyles: {
        add: { backgroundColor: palette.additionBackground },
        remove: { backgroundColor: palette.deletionBackground },
        context: EMPTY_STYLE,
        header: EMPTY_STYLE,
      },
      headerTextStyle,
      bodyTextStyle,
      gutterStyles: {
        add: { width: gutterWidth, color: palette.addition },
        remove: { width: gutterWidth, color: palette.deletion },
        context: { width: gutterWidth, color: palette.foregroundMuted },
      },
      defaultTokenStyle: { color: palette.foreground },
      syntaxStyles,
    };
  }, [palette, code, gutterWidth]);

  if (file.status === "binary" || file.status === "too_large") {
    const label =
      file.status === "binary"
        ? t("workspace.git.diff.binaryFile")
        : t("workspace.git.diff.tooLarge");
    return (
      <View style={[bodyStyles.bodyStyle, styles.status]} testID="diff-status">
        <Text style={bodyStyles.statusTextStyle}>{label}</Text>
      </View>
    );
  }

  const lines = rows.map((row) => (
    <LineRow key={row.key} cell={row.cell} bodyStyles={bodyStyles} wrapLines={wrapLines} />
  ));
  if (wrapLines) return <View style={bodyStyles.bodyStyle}>{lines}</View>;
  return (
    <UnwrappedFileScroll
      fileIndex={fileIndex}
      path={file.path}
      bodyStyle={bodyStyles.bodyStyle}
      initialOffset={initialHorizontalOffset}
      onScrollOffset={onHorizontalScroll}
    >
      {lines}
    </UnwrappedFileScroll>
  );
});

function UnwrappedFileScroll({
  fileIndex,
  path,
  bodyStyle,
  initialOffset,
  onScrollOffset,
  children,
}: {
  fileIndex: number;
  path: string;
  bodyStyle: ViewStyle;
  initialOffset: number;
  onScrollOffset: (path: string, offset: number) => void;
  children: React.ReactNode;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const pendingRestoreRef = useRef<number | null>(initialOffset > 0 ? initialOffset : null);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      onScrollOffset(path, event.nativeEvent.contentOffset.x);
    },
    [onScrollOffset, path],
  );
  const handleContentSizeChange = useCallback((width: number) => {
    const pending = pendingRestoreRef.current;
    if (pending !== null && width > 0) {
      pendingRestoreRef.current = null;
      scrollRef.current?.scrollTo({ x: pending, animated: false });
    }
  }, []);
  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      testID={`diff-file-${fileIndex}-horizontal-scroll`}
      style={bodyStyle}
      contentContainerStyle={styles.unwrappedContent}
      onScroll={handleScroll}
      onContentSizeChange={handleContentSizeChange}
      scrollEventThrottle={16}
    >
      <View style={styles.unwrappedRows}>{children}</View>
    </ScrollView>
  );
}

function bodyRows(file: ParsedDiffFile): Array<{ key: string; cell: LineCell }> {
  return buildUnifiedDiffLines(file).map((entry) => {
    const isHeader = entry.line.type === "header";
    const tokens =
      isHeader || !entry.line.tokens ? EMPTY_TOKENS : compactHighlightTokens(entry.line.tokens);
    return {
      key: entry.key,
      cell: {
        type: entry.line.type,
        lineNumber: entry.lineNumber,
        tokens,
        displayText: tokens.length > 0 ? "" : formatDiffContentText(entry.line.content),
      },
    };
  });
}

function maxLineNumber(file: ParsedDiffFile): number {
  return file.hunks.reduce(
    (max, hunk) => Math.max(max, hunk.oldStart + hunk.oldCount, hunk.newStart + hunk.newCount),
    0,
  );
}

interface LineRowProps {
  cell: LineCell;
  bodyStyles: BodyStyles;
  wrapLines: boolean;
}

const LineRow = memo(function LineRow({ cell, bodyStyles, wrapLines }: LineRowProps) {
  const isHeader = cell.type === "header";
  const textStyle = isHeader ? bodyStyles.headerTextStyle : bodyStyles.bodyTextStyle;
  return (
    <View testID={`diff-line-${cell.type}`} style={bodyStyles.rowStyles[cell.type]}>
      <View style={styles.cell}>
        {cell.type === "header" ? null : (
          <Text
            numberOfLines={1}
            style={[textStyle, styles.gutter, bodyStyles.gutterStyles[cell.type]]}
          >
            {cell.lineNumber == null ? " " : cell.lineNumber}
          </Text>
        )}
        <Text
          numberOfLines={wrapLines ? undefined : 1}
          style={[styles.code, textStyle, isHeader ? undefined : styles.codeInset]}
        >
          {cell.tokens.length > 0
            ? cell.tokens.map((token, index) => (
                <Text
                  // Tokens carry no identity beyond their position in the line.
                  // eslint-disable-next-line react/no-array-index-key
                  key={index}
                  style={
                    (token.style && bodyStyles.syntaxStyles.get(token.style)) ||
                    bodyStyles.defaultTokenStyle
                  }
                >
                  {token.text}
                </Text>
              ))
            : cell.displayText}
        </Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  fill: { flex: 1 },
  status: { paddingHorizontal: 12, paddingVertical: 12 },
  unwrappedContent: { minWidth: "100%" },
  unwrappedRows: { minWidth: "100%", alignSelf: "flex-start" },
  cell: { flexDirection: "row", alignItems: "flex-start" },
  gutter: { textAlign: "right", paddingRight: 4, flexShrink: 0 },
  code: { flex: 1, minWidth: 0 },
  codeInset: { paddingLeft: CODE_PADDING },
});
