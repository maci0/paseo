export function stripSearchCarriageReturns(text: string): string {
  return text.includes("\r") ? text.replace(/\r/g, "") : text;
}

const SEARCH_ENTITY_DECODINGS: readonly (readonly [RegExp, string])[] = [
  [/&amp;/g, "&"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&quot;/g, '"'],
  [/&#39;/g, "'"],
  [/&apos;/g, "'"],
  [/&nbsp;/g, " "],
];

export function normalizeSearchText(raw: string): string {
  let haystack = raw;
  if (raw.includes("&")) {
    for (const [pattern, replacement] of SEARCH_ENTITY_DECODINGS) {
      if (pattern.test(haystack)) haystack = haystack.replace(pattern, replacement);
    }
  }
  return haystack.toLowerCase();
}
