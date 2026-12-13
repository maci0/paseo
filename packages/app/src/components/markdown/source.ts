import { pluginOverviewUrl } from "@getpaseo/protocol/plugin-overview";
import { classifyAssistantFileLink } from "@/assistant-file-links/parse";
import { ASSISTANT_FILE_EXTENSIONS } from "@/assistant-file-links/extensions";
import { normalizeMarkdownHtml } from "./html";
import { adaptMarkdownMath, isOffsetInRanges } from "./math";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import type { AssistantFileLinkSource } from "@/assistant-file-links/resolver";
import { decodeString } from "micromark-util-decode-string";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Link, Nodes, Paragraph, PhrasingContent, Root } from "mdast";

// CJK, fullwidth and typographic punctuation (、。，：（）【】「」“”…) ends bare URLs and prose
// paths; CJK letters do not.
const PUNCTUATION_BOUNDARY_RANGES: readonly (readonly [number, number])[] = [
  [0x2018, 0x2019],
  [0x201c, 0x201d],
  [0x2026, 0x2026],
  [0x3000, 0x3003],
  [0x3008, 0x3011],
  [0x3014, 0x301f],
  [0xff01, 0xff0f],
  [0xff1a, 0xff20],
  [0xff3b, 0xff40],
  [0xff5b, 0xff65],
];

function formatCharacterRanges(ranges: readonly (readonly [number, number])[]): string {
  const escape = (codePoint: number) =>
    `\\u${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
  return ranges
    .map(([start, end]) => (start === end ? escape(start) : `${escape(start)}-${escape(end)}`))
    .join("");
}

/** The parts of `from`..`to` that no excluded range covers. */
function subtractCharacterRanges(
  from: number,
  to: number,
  excluded: readonly (readonly [number, number])[],
): [number, number][] {
  const kept: [number, number][] = [];
  let next = from;
  for (const [start, end] of excluded) {
    if (start > next) kept.push([next, start - 1]);
    next = end + 1;
  }
  if (next <= to) kept.push([next, to]);
  return kept;
}

const URL_BOUNDARY = formatCharacterRanges(PUNCTUATION_BOUNDARY_RANGES);
// Non-ASCII characters a path can contain: everything from U+0080 except boundary punctuation.
const PATH_NON_ASCII = formatCharacterRanges(
  subtractCharacterRanges(0x80, 0xffff, PUNCTUATION_BOUNDARY_RANGES),
);

// Keep this regex in the syntax shared by JavaScript, ICU and java.util.regex.
// The Unicode flag makes Metro expand it to escapes rejected by native engines.
const PATH_CHARACTER = String.raw`[a-zA-Z0-9${PATH_NON_ASCII}_@.%+-]`;
const PATH_LETTER = String.raw`[a-zA-Z]`;
const PATH_SEGMENT = String.raw`${PATH_CHARACTER}*[a-zA-Z0-9${PATH_NON_ASCII}_@%+-]`;
const LINE_SUFFIX = String.raw`(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?)?`;
const FILE_EXTENSIONS = [...ASSISTANT_FILE_EXTENSIONS]
  .map((extension) => extension.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`))
  .join("|");
const PATH_PREFIX = String.raw`(?:[A-Za-z]:[\\/]|\.{0,2}\/|~\/)`;
const HAS_PATH_LETTER = String.raw`(?=${PATH_CHARACTER}*(?:[\\/]${PATH_CHARACTER}*)*${PATH_LETTER})`;
const SEPARATED_PATH = String.raw`${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT})+`;
const FILE_NAME = String.raw`${PATH_SEGMENT}\.(?:${FILE_EXTENSIONS})`;
// Bare prose paths need a known extension, a line suffix, or at least two separators.
const PROSE_PATH = String.raw`(?:${PATH_PREFIX}${HAS_PATH_LETTER}${SEPARATED_PATH}|${HAS_PATH_LETTER}(?:${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT})*[\\/]${FILE_NAME}|${PATH_SEGMENT}(?:[\\/]${PATH_SEGMENT}){2,}|${SEPARATED_PATH}(?=:)))`;

function createTextPattern(path: string, forgeReferencePattern?: string): RegExp {
  // Forge references come before paths so `group/project#12` is not read as a path.
  const forgeReference = forgeReferencePattern ? `|${forgeReferencePattern}` : "";
  // The native adapter mistakes a literal + in lookbehind for a quantifier; use its hex escape.
  return new RegExp(
    String.raw`(?:${BARE_URL}${forgeReference}|(?<![a-zA-Z0-9${PATH_NON_ASCII}_@.%\x2b~:/\\-])(?:${path}|${FILE_NAME})${LINE_SUFFIX}(?![a-zA-Z0-9${PATH_NON_ASCII}_@%+:/\\-]|\.${PATH_CHARACTER}))`,
    "g",
  );
}

// Matches bare URLs that MD4C does not autolink, like single-label or bracketed hosts.
// Quotes and unbalanced closing parentheses end the URL. Trailing sentence punctuation stays outside.
const URL_CHARACTER = String.raw`[^\s<>()"'\x60${URL_BOUNDARY}]`;
const URL_GROUP = String.raw`\(${URL_CHARACTER}*\)`;
const BARE_URL = String.raw`https?://(?:${URL_CHARACTER}|${URL_GROUP})*(?:[^\s<>()"'\x60.,;:!?${URL_BOUNDARY}]|${URL_GROUP})`;

const TEXT_PATTERN = createTextPattern(PROSE_PATH);
const FORGE_REFERENCE_PATTERN_CACHE_MAX = 128;
// One entry per distinct workspace forge remote; reuse keeps the engine's regex identity stable.
const textPatternsByForgeReference = new Map<string, RegExp>();
function textPattern(forgeReferencePattern?: string): RegExp {
  if (!forgeReferencePattern) return TEXT_PATTERN;
  let pattern = textPatternsByForgeReference.get(forgeReferencePattern);
  if (!pattern) {
    pattern = createTextPattern(PROSE_PATH, forgeReferencePattern);
    if (textPatternsByForgeReference.size >= FORGE_REFERENCE_PATTERN_CACHE_MAX) {
      textPatternsByForgeReference.clear();
    }
    textPatternsByForgeReference.set(forgeReferencePattern, pattern);
  }
  return pattern;
}

// External/https-only Markdown links only what its author wrote as an https URL,
// plus optional forge shorthand when the caller enables it.
const HTTPS_BARE_URL = BARE_URL.replace("https?", "https");
const HTTPS_TEXT_PATTERN = new RegExp(HTTPS_BARE_URL, "g");
const HTTPS_INLINE_CODE_PATTERN = /^https:\/\/[^\s<>]+$/;
const httpsTextPatternsByForgeReference = new Map<string, RegExp>();

function httpsTextPattern(forgeReferencePattern?: string): RegExp {
  if (!forgeReferencePattern) return HTTPS_TEXT_PATTERN;
  let pattern = httpsTextPatternsByForgeReference.get(forgeReferencePattern);
  if (!pattern) {
    pattern = new RegExp(String.raw`(?:${HTTPS_BARE_URL}|${forgeReferencePattern})`, "g");
    if (httpsTextPatternsByForgeReference.size >= FORGE_REFERENCE_PATTERN_CACHE_MAX) {
      httpsTextPatternsByForgeReference.clear();
    }
    httpsTextPatternsByForgeReference.set(forgeReferencePattern, pattern);
  }
  return pattern;
}

export type MarkdownDestinations = "host" | "https";

const INLINE_CODE_PATTERN_CACHE_MAX = 128;
const inlineCodePatterns = new Map<string, RegExp>();
const EMPTY_INLINE_CODE_PATTERN = /^(?:https?:\/\/[^\s<>]+)$/;

function inlineCodePattern(inlineCodePaths: ReadonlySet<string>): RegExp {
  if (inlineCodePaths.size === 0) return EMPTY_INLINE_CODE_PATTERN;
  // Sorted join: same path set from a growing streaming source hits one entry.
  const key = [...inlineCodePaths].sort().join("\u0000");
  let pattern = inlineCodePatterns.get(key);
  if (!pattern) {
    const alternatives = key
      .split("\u0000")
      .map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    pattern = new RegExp(String.raw`^(?:https?://[^\s<>]+|${alternatives.join("|")})$`);
    if (inlineCodePatterns.size >= INLINE_CODE_PATTERN_CACHE_MAX) {
      inlineCodePatterns.clear();
    }
    inlineCodePatterns.set(key, pattern);
  }
  return pattern;
}

function linkMetadata(inlineCodePaths: ReadonlySet<string>, forgeReferencePattern?: string) {
  // The engine accepts regexes on both platforms. Classify complete code spans
  // first, then pass literal matches rather than maintaining a second path grammar.
  return {
    linkRecognition: {
      text: textPattern(forgeReferencePattern),
      inlineCode: inlineCodePattern(inlineCodePaths),
    },
    linkSource: markdownLinkSource,
  };
}

const EMPTY_INLINE_CODE_PATHS: ReadonlySet<string> = new Set();
const INLINE_CODE_LINE_ENDING_RE = /\r\n?|\n/g;
const TABLE_HEADER_GAP_RE =
  /^[\t >]*[^\t >\r\n][^\r\n]*(?:\r\n|\r|\n)[^\r\n]+(?:\r\n|\r|\n)(?=[\t >:|-]*\|)[\t >|]*:?-[-\t :|]*$/m;
const HTTPS_UNSAFE_AUTOLINK_RE = /<[a-z]+:/i;

interface BacktickFenceOpener {
  afterOpenLine: number;
  quoteDepth: number;
  inList: boolean;
}

function findLineEndFast(
  source: string,
  from: number,
  hasCR: boolean,
): { contentEnd: number; nextLineStart: number } {
  const lf = source.indexOf("\n", from);
  if (!hasCR) {
    return lf === -1
      ? { contentEnd: source.length, nextLineStart: source.length }
      : { contentEnd: lf, nextLineStart: lf + 1 };
  }
  const limit = lf === -1 ? source.length : lf;
  const cr = source.indexOf("\r", from);
  if (cr !== -1 && cr < limit) {
    return {
      contentEnd: cr,
      nextLineStart: cr + 1 === lf ? lf + 1 : cr + 1,
    };
  }
  return lf === -1
    ? { contentEnd: source.length, nextLineStart: source.length }
    : { contentEnd: lf, nextLineStart: lf + 1 };
}

function peelBlockquoteMarkers(
  source: string,
  from: number,
  limit: number,
  maxQuotes: number,
): { cursor: number; quotes: number } {
  let cursor = from;
  let quotes = 0;
  while (quotes < maxQuotes && cursor < limit) {
    let spaces = 0;
    let scan = cursor;
    while (scan < limit && source.charCodeAt(scan) === 32 && spaces < 3) {
      scan++;
      spaces++;
    }
    if (scan >= limit || source.charCodeAt(scan) !== 62) break;
    quotes++;
    scan++;
    if (scan < limit && (source.charCodeAt(scan) === 32 || source.charCodeAt(scan) === 9)) {
      scan++;
    }
    cursor = scan;
  }
  return { cursor, quotes };
}

function matchOrderedListMarkerEnd(source: string, scan: number, limit: number): number {
  let d = scan;
  while (d < limit && d - scan < 9) {
    const dc = source.charCodeAt(d);
    if (dc < 48 || dc > 57) break;
    d++;
  }
  if (d < limit && (source.charCodeAt(d) === 46 || source.charCodeAt(d) === 41)) {
    return d + 1;
  }
  return -1;
}

function matchListMarkerEnd(source: string, from: number, limit: number): number {
  let spaces = 0;
  let scan = from;
  while (scan < limit && source.charCodeAt(scan) === 32 && spaces < 3) {
    scan++;
    spaces++;
  }
  if (scan >= limit) return -1;
  const ch = source.charCodeAt(scan);
  let afterMarker = -1;
  if (ch === 45 || ch === 42 || ch === 43) {
    afterMarker = scan + 1;
  } else if (ch >= 48 && ch <= 57) {
    afterMarker = matchOrderedListMarkerEnd(source, scan, limit);
  }
  if (afterMarker === -1 || afterMarker >= limit) return -1;
  const sep = source.charCodeAt(afterMarker);
  if (sep !== 32 && sep !== 9) return -1;
  let cursor = afterMarker + 1;
  while (cursor < limit && (source.charCodeAt(cursor) === 32 || source.charCodeAt(cursor) === 9)) {
    cursor++;
  }
  return cursor;
}

function parseBacktickFenceOpener(
  source: string,
  tickPos: number,
  runEnd: number,
  hasCR: boolean,
): BacktickFenceOpener | null {
  let quoteDepth = 0;
  let inList = false;

  if (tickPos > 0) {
    const prev = source.charCodeAt(tickPos - 1);
    if (prev !== 10 && prev !== 13) {
      let lineStart = source.lastIndexOf("\n", tickPos - 1);
      if (hasCR) {
        const cr = source.lastIndexOf("\r", tickPos - 1);
        if (cr > lineStart) lineStart = cr;
      }
      const bq = peelBlockquoteMarkers(source, lineStart + 1, tickPos, Number.MAX_SAFE_INTEGER);
      quoteDepth = bq.quotes;

      let cursor = bq.cursor;
      let nextListCursor = matchListMarkerEnd(source, cursor, tickPos);
      while (nextListCursor !== -1) {
        inList = true;
        cursor = nextListCursor;
        nextListCursor = matchListMarkerEnd(source, cursor, tickPos);
      }

      if (tickPos - cursor > 3) return null;
      while (cursor < tickPos) {
        if (source.charCodeAt(cursor) !== 32) return null;
        cursor++;
      }
    }
  }

  // CommonMark: backtick fence info strings cannot contain backticks.
  const { contentEnd, nextLineStart } = findLineEndFast(source, runEnd, hasCR);
  const infoTick = source.indexOf("`", runEnd);
  if (infoTick !== -1 && infoTick < contentEnd) return null;

  return { afterOpenLine: nextLineStart, quoteDepth, inList };
}

function isValidTopLevelFenceStart(source: string, hit: number): boolean {
  if (hit === 0) return true;
  const prev = source.charCodeAt(hit - 1);
  if (prev === 10 || prev === 13) return true;
  if (prev !== 32) return false;
  let p = hit - 1;
  let spaces = 0;
  while (p >= 0 && source.charCodeAt(p) === 32 && spaces < 3) {
    p--;
    spaces++;
  }
  return p < 0 || source.charCodeAt(p) === 10 || source.charCodeAt(p) === 13;
}

function findClosingFenceLineEnd(source: string, closeEnd: number): number {
  const len = source.length;
  let tail = closeEnd;
  while (tail < len) {
    const c = source.charCodeAt(tail);
    if (c === 32 || c === 9) {
      tail++;
      continue;
    }
    if (c === 10) return tail + 1;
    if (c === 13) {
      return tail + 1 < len && source.charCodeAt(tail + 1) === 10 ? tail + 2 : tail + 1;
    }
    return -1;
  }
  return len;
}

function skipTopLevelBacktickFence(
  source: string,
  afterOpenLine: number,
  fenceLen: number,
): number {
  const len = source.length;
  const needle = fenceLen === 3 ? "```" : "`".repeat(fenceLen);
  let searchPos = afterOpenLine;
  while (searchPos < len) {
    const hit = source.indexOf(needle, searchPos);
    if (hit === -1) return len;
    let closeEnd = hit + fenceLen;
    while (closeEnd < len && source.charCodeAt(closeEnd) === 96) {
      closeEnd++;
    }
    if (isValidTopLevelFenceStart(source, hit)) {
      const nextLineStart = findClosingFenceLineEnd(source, closeEnd);
      if (nextLineStart !== -1) return nextLineStart;
    }
    searchPos = closeEnd;
  }
  return len;
}

function isClosingFenceContent(
  source: string,
  firstNonWs: number,
  contentEnd: number,
  fenceLen: number,
): boolean {
  if (firstNonWs >= contentEnd || source.charCodeAt(firstNonWs) !== 96) return false;
  let ticksEnd = firstNonWs;
  while (ticksEnd < contentEnd && source.charCodeAt(ticksEnd) === 96) {
    ticksEnd++;
  }
  if (ticksEnd - firstNonWs < fenceLen) return false;
  let tail = ticksEnd;
  while (tail < contentEnd) {
    const c = source.charCodeAt(tail);
    if (c !== 32 && c !== 9) return false;
    tail++;
  }
  return true;
}

function skipBacktickFence(
  source: string,
  afterOpenLine: number,
  fenceLen: number,
  quoteDepth: number,
  inList: boolean,
  hasCR: boolean,
): number {
  const len = source.length;
  if (afterOpenLine >= len) return len;
  if (quoteDepth === 0 && !inList) {
    return skipTopLevelBacktickFence(source, afterOpenLine, fenceLen);
  }

  let lineStart = afterOpenLine;
  while (lineStart < len) {
    const { contentEnd, nextLineStart } = findLineEndFast(source, lineStart, hasCR);
    const bq = peelBlockquoteMarkers(source, lineStart, contentEnd, quoteDepth);
    if (bq.quotes < quoteDepth) return lineStart;

    let firstNonWs = bq.cursor;
    while (
      firstNonWs < contentEnd &&
      (source.charCodeAt(firstNonWs) === 32 || source.charCodeAt(firstNonWs) === 9)
    ) {
      firstNonWs++;
    }
    if (inList && firstNonWs < contentEnd && firstNonWs === bq.cursor) {
      return lineStart;
    }
    if (isClosingFenceContent(source, firstNonWs, contentEnd, fenceLen)) {
      return nextLineStart;
    }
    lineStart = nextLineStart;
  }
  return len;
}

function hasBlankLineBetween(source: string, from: number, to: number, hasCR: boolean): boolean {
  let i = from;
  while (i < to) {
    const lf = source.indexOf("\n", i);
    let nl: number;
    if (!hasCR) {
      if (lf === -1 || lf >= to) return false;
      nl = lf;
    } else {
      const cr = source.indexOf("\r", i);
      if (lf !== -1 && lf < to) {
        nl = cr !== -1 && cr < lf ? cr : lf;
      } else if (cr !== -1 && cr < to) {
        nl = cr;
      } else {
        return false;
      }
    }
    let next = nl + 1;
    if (hasCR && source.charCodeAt(nl) === 13 && next < to && source.charCodeAt(next) === 10) {
      next++;
    }
    while (next < to) {
      const code = source.charCodeAt(next);
      if (code === 32 || code === 9) {
        next++;
        continue;
      }
      if (code === 10 || code === 13) return true;
      break;
    }
    i = next;
  }
  return false;
}

function isEscapedBacktick(source: string, pos: number): boolean {
  if (pos === 0 || source.charCodeAt(pos - 1) !== 92) return false;
  let backslashes = 1;
  let p = pos - 2;
  while (p >= 0 && source.charCodeAt(p) === 92) {
    backslashes++;
    p--;
  }
  return (backslashes & 1) === 1;
}

function findClosingBacktickRun(
  source: string,
  runEnd: number,
  runLen: number,
  hasCR: boolean,
): number {
  const len = source.length;
  let searchPos = runEnd;
  let lastChecked = runEnd;
  while (searchPos < len) {
    const candPos = source.indexOf("`", searchPos);
    if (candPos === -1) return -1;
    if (hasBlankLineBetween(source, lastChecked, candPos, hasCR)) return -1;
    let candEnd = candPos + 1;
    while (candEnd < len && source.charCodeAt(candEnd) === 96) {
      candEnd++;
    }
    const candLen = candEnd - candPos;
    if (candLen >= 3 && parseBacktickFenceOpener(source, candPos, candEnd, hasCR) !== null) {
      return -1;
    }
    if (candLen === runLen) return candPos;
    lastChecked = candEnd;
    searchPos = candEnd;
  }
  return -1;
}

function normalizeInlineCodeValue(raw: string, hasCR: boolean): string {
  let value = raw;
  if (value.includes("\n") || (hasCR && value.includes("\r"))) {
    value = value.replace(INLINE_CODE_LINE_ENDING_RE, " ");
  }
  // CommonMark code spans replace line endings and strip one surrounding space.
  if (
    value.length >= 3 &&
    value.charCodeAt(0) === 32 &&
    value.charCodeAt(value.length - 1) === 32
  ) {
    for (let i = 1, end = value.length - 1; i < end; i++) {
      if (value.charCodeAt(i) !== 32) {
        return value.slice(1, -1);
      }
    }
  }
  return value;
}

function isInlineCodePath(
  value: string,
  workspaceRoot?: string,
  commandNames?: ReadonlySet<string>,
): boolean {
  const classification = classifyAssistantFileLink(value, { workspaceRoot });
  return (
    (classification !== null && classification.kind !== "external") ||
    (value.charCodeAt(0) === 47 && Boolean(commandNames?.has(value.slice(1))))
  );
}

export function collectInlineCodePaths(
  source: string,
  workspaceRoot?: string,
  commandNames?: ReadonlySet<string>,
): ReadonlySet<string> {
  let pos = source.indexOf("`");
  if (pos === -1) return EMPTY_INLINE_CODE_PATHS;

  const len = source.length;
  const hasCR = source.includes("\r");
  let paths: Set<string> | null = null;

  // Scan CommonMark inline code spans with an indexOf cursor while skipping fenced
  // code blocks, avoiding an AST parse and avoiding slicing multi-KB code fences.
  while (pos !== -1 && pos < len) {
    let runEnd = pos + 1;
    while (runEnd < len && source.charCodeAt(runEnd) === 96) {
      runEnd++;
    }
    const runLen = runEnd - pos;

    if (runLen >= 3) {
      const fence = parseBacktickFenceOpener(source, pos, runEnd, hasCR);
      if (fence) {
        const afterFence = skipBacktickFence(
          source,
          fence.afterOpenLine,
          runLen,
          fence.quoteDepth,
          fence.inList,
          hasCR,
        );
        pos = afterFence < len ? source.indexOf("`", afterFence) : -1;
        continue;
      }
    }

    if (isEscapedBacktick(source, pos)) {
      pos = pos + 1 < len ? source.indexOf("`", pos + 1) : -1;
      continue;
    }

    const closePos = findClosingBacktickRun(source, runEnd, runLen, hasCR);
    if (closePos === -1) {
      pos = runEnd < len ? source.indexOf("`", runEnd) : -1;
      continue;
    }

    const value = normalizeInlineCodeValue(source.slice(runEnd, closePos), hasCR);
    if (!paths?.has(value) && isInlineCodePath(value, workspaceRoot, commandNames)) {
      (paths ??= new Set()).add(value);
    }

    const closeEnd = closePos + runLen;
    pos = closeEnd < len ? source.indexOf("`", closeEnd) : -1;
  }

  return paths ?? EMPTY_INLINE_CODE_PATHS;
}

type LinkSourceType = "markdown" | "text" | "inline-code";

export function markdownLinkSource(
  url: string,
  sourceType?: LinkSourceType,
): AssistantFileLinkSource {
  if (sourceType === "inline-code") return { href: url, text: url, sourceType };
  if (sourceType === "text") return { href: url, text: url, markup: "linkify" };
  return { href: url, text: url };
}

/**
 * Link recognition classifies matches as `text` or `inline-code`. The renderer
 * classifies parser autolinks such as `www.example.com` as `markdown`.
 */
export function isRecognizedLink(link: { sourceType?: LinkSourceType }): boolean {
  return link.sourceType === "text" || link.sourceType === "inline-code";
}

// Generated by scripts/generate-markdown-image-placeholder.mjs; reserves the image box.
export const PENDING_MARKDOWN_IMAGE =
  "data:image/png;base64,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";

export interface MarkdownImage {
  source: string;
  alt: string;
  title: string | null;
  start: number;
  end: number;
}

function workspaceHoverTitle(link: Link, markup: string, workspaceRoot?: string): string | null {
  if (link.title !== null || !workspaceRoot || !link.url.startsWith(`${workspaceRoot}/`))
    return null;
  // mdast represents both missing titles and authored empty titles as null.
  if (/\s(?:""|''|\(\))\s*\)$/.test(markup)) return null;
  return link.url.slice(workspaceRoot.length + 1);
}

// Only a link into the workspace gets an edit, its hover title. A link's URL differs from its
// source text only by backslash escapes and character references, and `&` already takes the parse.
function mayLinkIntoWorkspace(source: string, workspaceRoot?: string): boolean {
  if (!workspaceRoot || !source.includes("](")) return false;
  return source.includes(`${workspaceRoot}/`) || source.includes("\\");
}

/** Preserve source spelling; adapt workspace images, spoiler delimiters, and entity text. */
export function prepareMarkdownSource(
  source: string,
  workspaceRoot?: string,
  options: {
    supportsSvg?: boolean;
    commandNames?: ReadonlySet<string>;
    /** Regex source for forge references such as `#12`; see `@/git/forge-shorthand`. */
    forgeReferencePattern?: string;
    /**
     * Allowed link and image destinations:
     * - `"host"` (default): host/workspace file links, host images, and web URLs.
     * - `"https"`: absolute `https://` links and images only (the registry overview contract);
     *   nothing is recognized as a local file path.
     */
    destinations?: MarkdownDestinations;
  } = {},
) {
  source = normalizeMarkdownHtml(source);
  const { source: adaptedSource, mathRanges } = adaptMarkdownMath(source);
  source = adaptedSource;
  const images: MarkdownImage[] = [];
  const httpsOnly = options.destinations === "https";
  const metadata = httpsOnly
    ? {
        linkRecognition: {
          text: httpsTextPattern(options.forgeReferencePattern),
          inlineCode: HTTPS_INLINE_CODE_PATTERN,
        },
        linkSource: markdownLinkSource,
      }
    : linkMetadata(
        collectInlineCodePaths(source, workspaceRoot, options.commandNames),
        options.forgeReferencePattern,
      );
  if (
    !source.includes("![") &&
    !source.includes("||") &&
    !source.includes("&") &&
    // Match content, header, and delimiter lines; quote-only lines count as blank.
    !(source.includes("|") && source.includes("-") && TABLE_HEADER_GAP_RE.test(source)) &&
    !(!httpsOnly && mayLinkIntoWorkspace(source, workspaceRoot)) &&
    !(
      httpsOnly &&
      (source.includes("]") || (source.includes("<") && HTTPS_UNSAFE_AUTOLINK_RE.test(source)))
    )
  ) {
    return { images, ...metadata, render: () => source };
  }

  let tree: Root | undefined;
  const getTree = () =>
    (tree ??= fromMarkdown(source, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    }));
  const edits: MarkdownSourceEdit[] = [];

  let mathCursor = 0;
  function isInMath(offset: number): boolean {
    if (mathRanges.length === 0) return false;
    if (mathCursor < mathRanges.length) {
      const range = mathRanges[mathCursor];
      if (offset >= range.start) {
        if (offset < range.end) return true;
        while (mathCursor < mathRanges.length && offset >= mathRanges[mathCursor].end) {
          mathCursor++;
        }
        return mathCursor < mathRanges.length && offset >= mathRanges[mathCursor].start;
      }
      if (mathCursor === 0 || offset >= mathRanges[mathCursor - 1].end) {
        return false;
      }
    } else if (offset >= mathRanges[mathRanges.length - 1].end) {
      return false;
    }
    return isOffsetInRanges(offset, mathRanges);
  }

  const definitions = new Map<string, { url: string; title?: string | null }>();
  function definitionsIn(node: Nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if ("children" in node) node.children.forEach(definitionsIn);
  }
  definitionsIn(getTree());
  function collectImage(
    node: Extract<Nodes, { type: "image" | "imageReference" }>,
    start: number,
    end: number,
  ) {
    const target = node.type === "image" ? node : definitions.get(node.identifier);
    if (
      (httpsOnly && !pluginOverviewUrl(target?.url)) ||
      (target &&
        options.supportsSvg === false &&
        /(?:\.svg(?:[?#]|$)|^data:image\/svg\+xml)/i.test(target.url))
    ) {
      edits.push({ start, end, text: escapeMarkdownText(node.alt ?? "") });
      return;
    }
    if (target)
      images.push({
        source: target.url,
        alt: node.alt ?? "",
        title: target.title ?? null,
        start,
        end,
      });
  }
  // Line boundaries already turned into paragraph breaks, by offset of their newline.
  const splitBoundaries = new Set<number>();
  function isImageLike(node: PhrasingContent): boolean {
    if (node.type === "image" || node.type === "imageReference") return true;
    return (
      (node.type === "link" || node.type === "linkReference") &&
      node.children.length === 1 &&
      isImageLike(node.children[0])
    );
  }
  // An image alone on its line becomes its own paragraph, so every platform renders
  // it as a block. The library only treats sole-child paragraph images as blocks;
  // with hardSoftBreaks every newline is a break node, which made these inline.
  function splitStandaloneImages(paragraph: Paragraph, start: number, end: number) {
    for (const child of paragraph.children) {
      const childStart = child.position?.start.offset;
      const childEnd = child.position?.end.offset;
      if (childStart === undefined || childEnd === undefined || !isImageLike(child)) continue;
      const lineStart = source.lastIndexOf("\n", childStart - 1) + 1;
      const newline = source.indexOf("\n", childEnd);
      const lineEnd = newline === -1 ? source.length : newline;
      const prefix = source.slice(lineStart, childStart);
      const suffix = source.slice(childEnd, lineEnd);
      const aloneBefore = childStart === start || /^[\s>]*$/.test(prefix);
      const aloneAfter = /^\s*\\?$/.test(suffix);
      if (!aloneBefore || !aloneAfter) continue;
      // Continuation lines inside quotes and lists keep their quote markers on the blank line.
      const blank = prefix.replace(/[^>]/g, " ").trimEnd();
      const split = (boundary: number) => {
        if (splitBoundaries.has(boundary)) return;
        splitBoundaries.add(boundary);
        // A trailing backslash was a hard break; at a paragraph end it would render literally.
        const cut = source[boundary - 1] === "\\" ? boundary - 1 : boundary;
        edits.push({ start: cut, end: boundary + 1, text: `\n${blank}\n` });
      };
      if (lineStart > start) split(lineStart - 1);
      if (lineEnd < end) split(lineEnd);
    }
  }
  // An external link to anything but an https URL keeps its label and loses the brackets and
  // destination around it, so edits inside the label still apply.
  function dropUnsafeDestination(node: Nodes, start: number, end: number) {
    if (node.type !== "link" && node.type !== "linkReference") return;
    const target = node.type === "link" ? node : definitions.get(node.identifier);
    if (pluginOverviewUrl(target?.url)) return;
    const labelStart = node.children[0]?.position?.start.offset;
    const labelEnd = node.children.at(-1)?.position?.end.offset;
    if (labelStart === undefined || labelEnd === undefined) {
      edits.push({ start, end, text: "" });
      return;
    }
    edits.push({ start, end: labelStart, text: "" });
    edits.push({ start: labelEnd, end, text: "" });
  }
  function adaptTableHeaderGap(start: number, previous?: Nodes, line?: number) {
    if (previous?.type !== "paragraph" || previous.position?.end.line !== (line ?? -1) - 1) return;
    // MD4C only recognizes a table header on the first line of a paragraph.
    const lineStart =
      Math.max(source.lastIndexOf("\n", start - 1), source.lastIndexOf("\r", start - 1)) + 1;
    const newline = source.slice(lineStart - 2, lineStart).replace(/[^\r\n]/g, "");
    const blank = source.slice(lineStart, start).replace(/[^>]/g, " ").trimEnd();
    const boundary = lineStart - newline.length;
    edits.push({ start: boundary, end: lineStart, text: `${newline}${blank}${newline}` });
  }
  function adaptTableRow(start: number, end: number) {
    // MD4C's always-enabled spoiler extension otherwise consumes adjacent cell
    // delimiters. Spaces keep empty GFM cells empty without producing spoilers.
    const row = source.slice(start, end);
    for (const match of row.matchAll(/(?<!\\)\|(?=\|)/g)) {
      if (isInMath(start + match.index)) continue;
      edits.push({ start: start + match.index + 1, end: start + match.index + 1, text: " " });
    }
  }
  function adaptTextNode(start: number, end: number) {
    const slice = source.slice(start, end);
    const text = slice.replace(
      /(?<!\\)(?:(&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);)|(\|\|))/g,
      (match, entity: string | undefined, _bars: string | undefined, offset: number) => {
        if (isInMath(start + offset)) return match;
        if (entity) return decodeString(entity).replace(/[!-/:-@[-`{-~]/g, "\\$&");
        return "\\|\\|";
      },
    );
    if (text !== slice) edits.push({ start, end, text });
  }
  function visit(node: Nodes, previous?: Nodes) {
    const position = node.position;
    if (position?.start.offset !== undefined && position.end.offset !== undefined) {
      const start = position.start.offset;
      const end = position.end.offset;
      if (node.type === "paragraph") {
        splitStandaloneImages(node, start, end);
      } else if (node.type === "table") {
        adaptTableHeaderGap(start, previous, position.start.line);
      } else if (node.type === "tableRow") {
        adaptTableRow(start, end);
      } else if (node.type === "image" || node.type === "imageReference") {
        if (!isInMath(start)) collectImage(node, start, end);
        return;
      } else if (node.type === "text") {
        adaptTextNode(start, end);
      } else if (httpsOnly && (node.type === "link" || node.type === "linkReference")) {
        if (!isInMath(start)) dropUnsafeDestination(node, start, end);
      } else if (!httpsOnly && node.type === "link" && !isInMath(start)) {
        const title = workspaceHoverTitle(node, source.slice(start, end), workspaceRoot);
        if (title !== null) {
          edits.push({ start: end - 1, end: end - 1, text: ` ${JSON.stringify(title)}` });
        }
      }
    }
    if ("children" in node)
      node.children.forEach((child, index) => visit(child, node.children[index - 1]));
  }
  visit(getTree());
  return {
    images,
    ...metadata,
    render(
      urls: ReadonlyMap<string, string> = new Map(),
      unavailableImages: ReadonlySet<string> = new Set(),
      pendingImages: ReadonlySet<string> = new Set(),
    ) {
      let replacements: MarkdownSourceEdit[] | null = null;
      for (const image of images) {
        const unavailable = unavailableImages.has(image.source);
        const pending = pendingImages.has(image.source);
        if (!unavailable && !pending && /^(https?:|data:|blob:)/i.test(image.source)) continue;
        let url = unavailable ? undefined : urls.get(image.source);
        if (pending && !unavailable) url = PENDING_MARKDOWN_IMAGE;
        replacements ??= edits.slice();
        replacements.push({
          start: image.start,
          end: image.end,
          text: url
            ? `![${image.alt.replace(/[[\]\\]/g, "\\$&")}](<${url}>${image.title ? ` ${JSON.stringify(image.title)}` : ""})`
            : escapeMarkdownText(image.alt),
        });
      }
      return applyMarkdownEdits(source, replacements ?? edits);
    },
  };
}

export interface MarkdownSourceEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * Apply source edits in O(L + E) when already sorted or O(L + E log E) when unsorted,
 * falling back to exact descending application only if edits overlap or share a start offset.
 */
export function applyMarkdownEdits(source: string, edits: readonly MarkdownSourceEdit[]): string {
  const count = edits.length;
  if (count === 0) return source;
  if (count === 1) {
    const edit = edits[0];
    return source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  }

  let ordered: readonly MarkdownSourceEdit[] = edits;
  let sorted = true;
  let hasOverlap = false;
  for (let i = 1; i < count; i++) {
    const prev = edits[i - 1];
    const curr = edits[i];
    if (curr.start < prev.start) {
      sorted = false;
      break;
    }
    if (curr.start < prev.end || curr.start === prev.start) {
      hasOverlap = true;
    }
  }

  if (!sorted) {
    const copy = edits.slice();
    copy.sort((a, b) => a.start - b.start);
    ordered = copy;
    hasOverlap = false;
    for (let i = 1; i < count; i++) {
      const prev = copy[i - 1];
      const curr = copy[i];
      if (curr.start < prev.end || curr.start === prev.start) {
        hasOverlap = true;
        break;
      }
    }
  }

  if (hasOverlap) {
    const descending = ordered === edits ? edits.slice() : (ordered as MarkdownSourceEdit[]);
    descending.sort((a, b) => b.start - a.start);
    let result = source;
    for (let i = 0; i < count; i++) {
      const edit = descending[i];
      result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    }
    return result;
  }

  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const edit = ordered[i];
    if (edit.start > cursor) parts.push(source.slice(cursor, edit.start));
    if (edit.text.length > 0) parts.push(edit.text);
    cursor = edit.end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join("");
}

function escapeMarkdownText(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}
