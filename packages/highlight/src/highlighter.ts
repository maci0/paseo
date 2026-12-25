import { type Parser, type Tree, TreeFragment } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import type { HighlightStyle, HighlightToken } from "./types.js";
import { getParserForFile } from "./parsers.js";

import { staticSyntaxHighlighter } from "./syntax-roles.js";

/** Parser steps per unit of work: one step shifts or reduces a token. */
const PARSE_STEPS_PER_UNIT = 200;
/** Lines highlighted per unit of work. */
const LINES_PER_UNIT = 200;

export interface HighlightStepsOptions {
  /**
   * Highlight this many lines first and yield every line, those highlighted and the rest plain,
   * before highlighting the whole file.
   */
  firstLines?: number;
}

/** One unit of work done (`undefined`), or every line with the first ones highlighted. */
export type HighlightStep = HighlightToken[][] | undefined;

export function highlightCode(code: string, filename: string): HighlightToken[][] {
  const parser = getParserForFile(filename);
  if (!parser) return code.split("\n").map(plainLine);

  const lineStarts = getLineStarts(code);
  const lineCount = lineStarts.length;
  const tree = parser.parse(code);
  const result: HighlightToken[][] = [];
  for (let i = 0; i < lineCount; i++) result.push([]);

  const tokens = new LineTokenWriter(code, lineStarts, result);
  let cursor = 0;
  highlightTree(tree, staticSyntaxHighlighter, (from, to, classes) => {
    tokens.write(cursor, from, null);
    tokens.write(from, to, classes as HighlightStyle);
    cursor = to;
  });
  tokens.write(cursor, code.length, null);
  tokens.flush();

  for (let i = 0; i < lineCount; i++) {
    const line = result[i];
    if (line.length === 0) line.push({ text: "", style: null });
  }
  return result;
}

/**
 * Highlights `code` one bounded unit of work per `next()`, returning the highlighted lines when
 * done. Drive it under a time budget so a large file does not block the thread.
 *
 * The parser reads the file from its start, so a large file takes a while before any line is
 * highlighted. With `firstLines`, it first parses only as far as those lines and yields them.
 */
export function* highlightCodeInSteps(
  code: string,
  filename: string,
  options: HighlightStepsOptions = {},
): Generator<HighlightStep, HighlightToken[][], void> {
  const parser = getParserForFile(filename);
  if (!parser) return code.split("\n").map(plainLine);

  const lineStarts = getLineStarts(code);
  const lineCount = lineStarts.length;
  const firstLines = options.firstLines ?? 0;
  let fragments: readonly TreeFragment[] | undefined;
  // Highlighting the first lines first costs their parse twice; it pays only for a small share.
  if (firstLines > 0 && firstLines < lineCount / 2) {
    const firstTree = yield* parseInSteps(parser, code, lineStarts[firstLines]);
    const first = yield* highlightLinesInSteps(code, lineStarts, firstTree, firstLines);
    const tail: HighlightToken[][] = [];
    for (let i = firstLines; i < lineCount; i++) {
      tail.push([{ text: lineSlice(code, lineStarts, i), style: null }]);
    }
    yield [...first, ...tail];
    fragments = TreeFragment.addTree(firstTree, [], true);
  }
  const tree = yield* parseInSteps(parser, code, undefined, fragments);
  return yield* highlightLinesInSteps(code, lineStarts, tree, lineCount);
}

function* parseInSteps(
  parser: Parser,
  code: string,
  stopAt?: number,
  fragments?: readonly TreeFragment[],
): Generator<undefined, Tree, void> {
  const parse = parser.startParse(code, fragments);
  if (stopAt !== undefined) parse.stopAt(stopAt);
  for (let step = 1; ; step++) {
    const tree = parse.advance();
    if (tree) return tree;
    if (step % PARSE_STEPS_PER_UNIT === 0) yield;
  }
}

/** Highlights the first `lineCount` lines of `code` from its parse `tree`. */
function* highlightLinesInSteps(
  code: string,
  lineStarts: number[],
  tree: Tree,
  lineCount: number,
): Generator<undefined, HighlightToken[][], void> {
  const result: HighlightToken[][] = [];
  for (let i = 0; i < lineCount; i++) result.push([]);
  const tokens = new LineTokenWriter(code, lineStarts, result);
  let chunkFrom = 0;
  for (let first = 0; first < lineCount; first += LINES_PER_UNIT) {
    const last = Math.min(first + LINES_PER_UNIT, lineCount);
    const chunkTo = last < lineStarts.length ? lineStarts[last] : code.length;

    let cursor = chunkFrom;
    highlightTree(
      tree,
      staticSyntaxHighlighter,
      (from, to, classes) => {
        tokens.write(cursor, from, null);
        tokens.write(from, to, classes as HighlightStyle);
        cursor = to;
      },
      chunkFrom,
      chunkTo,
    );
    tokens.write(cursor, chunkTo, null);
    chunkFrom = chunkTo;
    if (last < lineCount) yield;
  }
  tokens.flush();

  for (let i = 0; i < lineCount; i++) {
    const line = result[i];
    if (line.length === 0) line.push({ text: "", style: null });
  }
  return result;
}

/** Computes the start offset of every line in `code` using `indexOf("\n")`. */
function getLineStarts(code: string): number[] {
  const starts: number[] = [0];
  let idx = code.indexOf("\n");
  while (idx !== -1) {
    starts.push(idx + 1);
    idx = code.indexOf("\n", idx + 1);
  }
  return starts;
}

/** Slices a single line (without trailing `\n`) given precomputed `lineStarts`. */
function lineSlice(code: string, lineStarts: number[], lineIndex: number): string {
  const start = lineStarts[lineIndex];
  const end = lineIndex + 1 < lineStarts.length ? lineStarts[lineIndex + 1] - 1 : code.length;
  return code.slice(start, end);
}

function plainLine(line: string): HighlightToken[] {
  return [{ text: line, style: null }];
}

/** Splits styled ranges of the code into per-line tokens, written in order. */
class LineTokenWriter {
  private line = 0;
  private pendingStart = -1;
  private pendingEnd = -1;
  private pendingStyle: HighlightStyle | null = null;
  private pendingLine = -1;

  constructor(
    private readonly code: string,
    private readonly lineStarts: number[],
    private readonly result: HighlightToken[][],
  ) {}

  write(from: number, to: number, style: HighlightStyle | null): void {
    const lineStarts = this.lineStarts;
    const totalLines = lineStarts.length;
    const codeLen = this.code.length;
    while (from < to) {
      let lineEnd = this.line + 1 < totalLines ? lineStarts[this.line + 1] - 1 : codeLen;
      while (from > lineEnd) {
        this.line++;
        lineEnd = this.line + 1 < totalLines ? lineStarts[this.line + 1] - 1 : codeLen;
      }
      const end = Math.min(to, lineEnd);
      if (end > from) this.append(from, end, style);
      from = end === lineEnd ? lineEnd + 1 : end;
    }
  }

  flush(): void {
    if (this.pendingStart >= 0) {
      this.result[this.pendingLine].push({
        text: this.code.slice(this.pendingStart, this.pendingEnd),
        style: this.pendingStyle,
      });
      this.pendingStart = -1;
    }
  }

  private append(from: number, to: number, style: HighlightStyle | null): void {
    if (
      this.pendingStart >= 0 &&
      this.pendingLine === this.line &&
      this.pendingStyle === style &&
      this.pendingEnd === from
    ) {
      this.pendingEnd = to;
      return;
    }
    this.flush();
    this.pendingLine = this.line;
    this.pendingStart = from;
    this.pendingEnd = to;
    this.pendingStyle = style;
  }
}

export function highlightLine(line: string, filename: string): HighlightToken[] {
  const result = highlightCode(line, filename);
  return result[0] ?? [{ text: line, style: null }];
}
