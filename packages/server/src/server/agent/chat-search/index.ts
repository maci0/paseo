import MarkdownIt from "markdown-it";
import { setImmediate } from "node:timers/promises";
import type { AgentTimelineRow } from "../agent-timeline-store-types.js";
import { projectTimelineRows, type TimelineSearchPage } from "../timeline-projection.js";

const markdown = new MarkdownIt({ html: false });
const PAGE_SIZE = 200;
export interface SearchLocation {
  seq: number;
  role: "user" | "assistant";
  count: number;
}
type SearchInput = { query: string; cursor?: number } & (
  | { rows: readonly AgentTimelineRow[] }
  | { batches: AsyncIterable<TimelineSearchPage["rows"]> }
);

/** A merged reply is searchable once its last source sequence is in the page's coverage. */
export async function* readSearchBatches(
  read: (afterSeq: number, throughSeq: number) => Promise<TimelineSearchPage>,
  maxSeq: number,
  cursor = 0,
  signal?: AbortSignal,
) {
  while (cursor < maxSeq) {
    signal?.throwIfAborted();
    const page = await read(cursor, maxSeq);
    signal?.throwIfAborted();
    if (page.endSeq <= cursor) throw new Error("History search did not advance");
    yield page.rows;
    cursor = page.endSeq;
    await setImmediate();
  }
}

// Discovery is deliberately approximate. Only the client can verify displayed text, so
// `count` estimates rendered occurrences and the client replaces it with the rendered
// count once the message is on screen. Blocks are counted separately, and the Markdown
// source is never searched whole, because a match the client cannot highlight — across
// a block boundary, or on syntax the reader never sees — still inflates the total until
// navigation reaches that message and drops it.
function searchableBlocks(text: string): string[] {
  return markdown
    .parse(text, {})
    .map((token) => {
      if (token.type === "inline") {
        return (token.children ?? [])
          .map((child) => {
            if (child.type === "text" || child.type === "code_inline") return child.content;
            if (child.type === "softbreak" || child.type === "hardbreak") return "\n";
            return "";
          })
          .join("");
      }
      if (token.type === "fence" || token.type === "code_block") return token.content;
      return "";
    })
    .filter(Boolean);
}

function searchPattern(query: string): RegExp {
  const source = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(source, "giu");
}

// A match needs every query term in one rendered block. Most messages contain
// none of the terms at all, so a case-folded substring check on the raw text
// skips the Markdown parse for those. The check is its own prefilter and is
// never counted: the parsed blocks still decide the count. Raw text keeps
// Markdown syntax and entities (`&amp;`), so decode the entities the renderer
// resolves and check each term, not the joined phrase, since terms may sit on
// opposite sides of formatting. A term split by inline markup (`he**l**lo`)
// misses this check; that is the accepted cost of skipping the parse.
const SEARCH_ENTITY_DECODINGS: readonly (readonly [RegExp, string])[] = [
  [/&amp;/g, "&"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&quot;/g, '"'],
  [/&#39;/g, "'"],
  [/&apos;/g, "'"],
  [/&nbsp;/g, " "],
];

function mayContainQuery(raw: string, terms: readonly string[]): boolean {
  let haystack = raw;
  if (raw.includes("&")) {
    for (const [pattern, replacement] of SEARCH_ENTITY_DECODINGS) {
      if (pattern.test(haystack)) haystack = haystack.replace(pattern, replacement);
    }
  }
  const folded = haystack.toLowerCase();
  for (const term of terms) {
    if (!folded.includes(term)) return false;
  }
  return true;
}

function countMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count += 1;
  return count;
}

export async function searchTimeline(input: SearchInput) {
  const { query, cursor = 0 } = input;
  const locations: SearchLocation[] = [];
  if (!query.trim()) return { locations, nextCursor: null };
  const pattern = searchPattern(query);
  const terms = query
    .trim()
    .split(/\s+/)
    .map((term) => term.toLowerCase());
  let lastYield = performance.now();
  let inspected = 0;
  const batches =
    "batches" in input
      ? input.batches
      : [projectTimelineRows({ rows: input.rows, mode: "projected" })];
  for await (const batch of batches) {
    for (const entry of batch) {
      const item = entry.item;
      const text =
        entry.seqEnd > cursor && (item.type === "user_message" || item.type === "assistant_message")
          ? item.text
          : undefined;
      const raw = text?.includes("\r") ? text.replace(/\r/g, "") : text;
      const candidate = raw !== undefined && mayContainQuery(raw, terms);
      // Check the clock before parsing Markdown and periodically while scanning misses.
      if ((candidate || (++inspected & 31) === 0) && performance.now() - lastYield >= 8) {
        await setImmediate();
        lastYield = performance.now();
      }
      if (!candidate) continue;
      // Single-line letters, digits, and spaces cannot introduce markup, and
      // stripping an indented code block's leading spaces cannot change a trimmed query.
      const count =
        item.type === "assistant_message" && /[^a-zA-Z0-9 ]/.test(raw)
          ? searchableBlocks(raw).reduce((sum, block) => sum + countMatches(block, pattern), 0)
          : countMatches(raw, pattern);
      if (!count) continue;
      if (locations.length === PAGE_SIZE) {
        return { locations, nextCursor: locations[PAGE_SIZE - 1]!.seq };
      }
      locations.push({
        seq: entry.seqEnd,
        role: item.type === "user_message" ? "user" : "assistant",
        count,
      });
    }
  }
  return { locations, nextCursor: null };
}
