import type { TimelineSearchPage } from "../timeline-projection.js";
import { normalizeSearchText, stripSearchCarriageReturns } from "./search-text.js";

const ALPHABET = 36;
const ROLE_BYTES = 2048;

export type SearchPageFilter = (bits: Uint8Array) => boolean;
const HASH_MASK = ROLE_BYTES * 8 - 1;
const TRIGRAM_SPACE = ALPHABET ** 3;
const VALID_TERM = /^[a-z0-9]{3,}$/;

// Lookup table for ASCII characters: 0-25 for a-z / A-Z, 26-35 for 0-9,
// -2 for '&' / '\r' (triggers entity/CR fallback in markAsciiGrams), -1 otherwise.
const ASCII_VALUE = new Int8Array(128).fill(-1);
for (let c = 97; c <= 122; c++) ASCII_VALUE[c] = c - 97;
for (let c = 65; c <= 90; c++) ASCII_VALUE[c] = c - 65;
for (let c = 48; c <= 57; c++) ASCII_VALUE[c] = c - 22;
ASCII_VALUE[38] = -2;
ASCII_VALUE[13] = -2;

function markLowercasedGrams(text: string, bits: Uint8Array, offset: number): void {
  const ascii = ASCII_VALUE;
  const mask = HASH_MASK;
  const trigramSpace = TRIGRAM_SPACE;
  let v0 = 0;
  let v1 = 0;
  let v2 = 0;
  let v3 = 0;
  let length = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text.charCodeAt(index);
    const value = char < 128 ? ascii[char]! : -1;
    if (value < 0) {
      length = 0;
      continue;
    }
    length++;
    if (length >= 3) {
      const gram3 = (v2 * 36 + v3) * 36 + value;
      const hash3 = Math.imul(gram3 ^ (gram3 >>> 16), 0x45d9f3b);
      const b3a = (hash3 ^ (hash3 >>> 16)) & mask;
      const b3b = (Math.imul(hash3 ^ (hash3 >>> 11), 0x27d4eb2d) >>> 12) & mask;
      bits[offset + (b3a >> 3)]! |= 1 << (b3a & 7);
      bits[offset + (b3b >> 3)]! |= 1 << (b3b & 7);
      if (length >= 5) {
        const gram5 = (v0 * 36 + v1 + 1) * trigramSpace + gram3;
        const hash5 = Math.imul(gram5 ^ (gram5 >>> 16), 0x45d9f3b);
        const b5a = (hash5 ^ (hash5 >>> 16)) & mask;
        const b5b = (Math.imul(hash5 ^ (hash5 >>> 11), 0x27d4eb2d) >>> 12) & mask;
        bits[offset + (b5a >> 3)]! |= 1 << (b5a & 7);
        bits[offset + (b5b >> 3)]! |= 1 << (b5b & 7);
      }
    }
    v0 = v1;
    v1 = v2;
    v2 = v3;
    v3 = value;
  }
}

function markAsciiGrams(raw: string, bits: Uint8Array, offset: number): number {
  const ascii = ASCII_VALUE;
  const mask = HASH_MASK;
  const trigramSpace = TRIGRAM_SPACE;
  let v0 = 0;
  let v1 = 0;
  let v2 = 0;
  let v3 = 0;
  let length = 0;
  for (let index = 0; index < raw.length; index++) {
    const char = raw.charCodeAt(index);
    if (char >= 128) return index;
    const value = ascii[char]!;
    if (value < 0) {
      if (value === -2) return index;
      length = 0;
      continue;
    }
    length++;
    if (length >= 3) {
      const gram3 = (v2 * 36 + v3) * 36 + value;
      const hash3 = Math.imul(gram3 ^ (gram3 >>> 16), 0x45d9f3b);
      const b3a = (hash3 ^ (hash3 >>> 16)) & mask;
      const b3b = (Math.imul(hash3 ^ (hash3 >>> 11), 0x27d4eb2d) >>> 12) & mask;
      bits[offset + (b3a >> 3)]! |= 1 << (b3a & 7);
      bits[offset + (b3b >> 3)]! |= 1 << (b3b & 7);
      if (length >= 5) {
        const gram5 = (v0 * 36 + v1 + 1) * trigramSpace + gram3;
        const hash5 = Math.imul(gram5 ^ (gram5 >>> 16), 0x45d9f3b);
        const b5a = (hash5 ^ (hash5 >>> 16)) & mask;
        const b5b = (Math.imul(hash5 ^ (hash5 >>> 11), 0x27d4eb2d) >>> 12) & mask;
        bits[offset + (b5a >> 3)]! |= 1 << (b5a & 7);
        bits[offset + (b5b >> 3)]! |= 1 << (b5b & 7);
      }
    }
    v0 = v1;
    v1 = v2;
    v2 = v3;
    v3 = value;
  }
  return -1;
}

/** The bits describe a superset of the terms present in each message role. */
export function buildSearchPageFilter(rows: TimelineSearchPage["rows"]): Uint8Array {
  const bits = new Uint8Array(ROLE_BYTES * 2);
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i]!.item;
    const offset = item.type === "assistant_message" ? ROLE_BYTES : 0;
    const raw = item.text;
    const fallbackAt = markAsciiGrams(raw, bits, offset);
    if (fallbackAt >= 0) {
      const slice = fallbackAt > 4 ? raw.slice(fallbackAt - 4) : raw;
      markLowercasedGrams(normalizeSearchText(stripSearchCarriageReturns(slice)), bits, offset);
    }
  }
  return bits;
}

/** Return undefined when the query needs the regular scan. A true result still needs verification. */
export function compileSearchPageFilter(query: string): SearchPageFilter | undefined {
  const terms = query.trim().toLowerCase().split(/\s+/);
  for (let i = 0; i < terms.length; i++) {
    if (!VALID_TERM.test(terms[i]!)) return;
  }
  const maskByByte = new Map<number, number>();
  const addGram = (gram: number) => {
    const hash = Math.imul(gram ^ (gram >>> 16), 0x45d9f3b);
    const b1 = (hash ^ (hash >>> 16)) & HASH_MASK;
    const idx1 = b1 >> 3;
    maskByByte.set(idx1, (maskByByte.get(idx1) ?? 0) | (1 << (b1 & 7)));
    const b2 = (Math.imul(hash ^ (hash >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK;
    const idx2 = b2 >> 3;
    maskByByte.set(idx2, (maskByByte.get(idx2) ?? 0) | (1 << (b2 & 7)));
  };
  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!;
    if (term.length >= 5) {
      let v0 = ASCII_VALUE[term.charCodeAt(0)]!;
      let v1 = ASCII_VALUE[term.charCodeAt(1)]!;
      let v2 = ASCII_VALUE[term.charCodeAt(2)]!;
      let v3 = ASCII_VALUE[term.charCodeAt(3)]!;
      for (let i = 4; i < term.length; i++) {
        const value = ASCII_VALUE[term.charCodeAt(i)]!;
        const gram3 = (v2 * ALPHABET + v3) * ALPHABET + value;
        addGram((v0 * ALPHABET + v1 + 1) * TRIGRAM_SPACE + gram3);
        v0 = v1;
        v1 = v2;
        v2 = v3;
        v3 = value;
      }
    } else {
      let v2 = ASCII_VALUE[term.charCodeAt(0)]!;
      let v3 = ASCII_VALUE[term.charCodeAt(1)]!;
      for (let i = 2; i < term.length; i++) {
        const value = ASCII_VALUE[term.charCodeAt(i)]!;
        addGram((v2 * ALPHABET + v3) * ALPHABET + value);
        v2 = v3;
        v3 = value;
      }
    }
  }
  const count = maskByByte.size;
  const byteIndices = new Uint16Array(count);
  const byteMasks = new Uint8Array(count);
  let pos = 0;
  for (const [byteIndex, mask] of maskByByte) {
    byteIndices[pos] = byteIndex;
    byteMasks[pos] = mask;
    pos++;
  }
  const roleBytes = ROLE_BYTES;
  const totalBytes = roleBytes * 2;
  return (bits) => {
    if (bits.length !== totalBytes) return true;
    let matched = true;
    for (let i = 0; i < count; i++) {
      const mask = byteMasks[i]!;
      if ((bits[byteIndices[i]!]! & mask) !== mask) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
    for (let i = 0; i < count; i++) {
      const mask = byteMasks[i]!;
      if ((bits[roleBytes + byteIndices[i]!]! & mask) !== mask) {
        return false;
      }
    }
    return true;
  };
}
