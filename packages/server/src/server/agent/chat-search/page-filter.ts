import type { TimelineSearchPage } from "../timeline-projection.js";
import { normalizeSearchText, stripSearchCarriageReturns } from "./search-text.js";

const ALPHABET = 36;
const ROLE_BYTES = 2048;

export type SearchPageFilter = (bits: Uint8Array) => boolean;
const HASH_MASK = ROLE_BYTES * 8 - 1;
const TRIGRAM_SPACE = ALPHABET ** 3;

function grams(text: string, width: 3 | 5, visit: (gram: number) => void): void {
  const prefixSpace = ALPHABET ** (width - 1);
  const salt = width === 5 ? TRIGRAM_SPACE : 0;
  let rolling = 0;
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    let value = -1;
    if (char >= 97 && char <= 122) value = char - 97;
    else if (char >= 48 && char <= 57) value = char - 22;
    if (value < 0) {
      rolling = 0;
      length = 0;
      continue;
    }
    rolling = (rolling % prefixSpace) * ALPHABET + value;
    if (++length >= width) visit(rolling + salt);
  }
}

function hashBits(gram: number, visit: (bit: number) => void): void {
  const hash = Math.imul(gram ^ (gram >>> 16), 0x45d9f3b);
  visit((hash ^ (hash >>> 16)) & HASH_MASK);
  visit((Math.imul(hash ^ (hash >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK);
}

/** The bits describe a superset of the terms present in each message role. */
export function buildSearchPageFilter(rows: TimelineSearchPage["rows"]): Uint8Array {
  const bits = new Uint8Array(ROLE_BYTES * 2);
  let offset = 0;
  const mark = (bit: number) => {
    bits[offset + (bit >> 3)]! |= 1 << (bit & 7);
  };
  const markGram = (gram: number) => hashBits(gram, mark);
  for (const { item } of rows) {
    offset = item.type === "assistant_message" ? ROLE_BYTES : 0;
    const text = normalizeSearchText(stripSearchCarriageReturns(item.text));
    grams(text, 3, markGram);
    grams(text, 5, markGram);
  }
  return bits;
}

/** Return undefined when the query needs the regular scan. A true result still needs verification. */
export function compileSearchPageFilter(query: string): SearchPageFilter | undefined {
  const terms = query.trim().toLowerCase().split(/\s+/);
  if (terms.some((term) => !/^[a-z0-9]{3,}$/.test(term))) return;
  const required = new Set<number>();
  for (const term of terms) {
    grams(term, term.length >= 5 ? 5 : 3, (gram) => hashBits(gram, (bit) => required.add(bit)));
  }
  const queryBits = [...required];
  return (bits) => {
    if (bits.length !== ROLE_BYTES * 2) return true;
    const matches = (offset: number) =>
      queryBits.every((bit) => (bits[offset + (bit >> 3)]! & (1 << (bit & 7))) !== 0);
    return matches(0) || matches(ROLE_BYTES);
  };
}
