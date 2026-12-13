import { expect, it } from "vitest";
import type { TimelineSearchPage } from "../timeline-projection.js";
import { readSearchBatches, searchTimeline } from "./index.js";
import { SqliteTimelineBackend } from "../timeline/internal/sqlite-backend.js";
import { openTestTimelineDatabase } from "../timeline/testing.js";
import { buildSearchPageFilter, compileSearchPageFilter } from "./page-filter.js";

it("keeps every matching page after normalizing projected text", async () => {
  const pages: TimelineSearchPage["rows"][] = [
    [
      {
        seqEnd: 1,
        item: { type: "assistant_message", text: "KELVIN &amp; BREA\rK and **split** words" },
      },
    ],
    [{ seqEnd: 2, item: { type: "user_message", text: "before\0marker 1234567" } }],
    [
      {
        seqEnd: 3,
        item: { type: "assistant_message", text: "emoji 🧪 and a surrogate \uD800 suffix" },
      },
    ],
    [{ seqEnd: 4, item: { type: "assistant_message", text: "before\t\tlast" } }],
  ];
  async function* scan(candidates: TimelineSearchPage["rows"][]) {
    yield* candidates;
  }
  const indexed = pages.map((rows) => ({ rows, bits: buildSearchPageFilter(rows) }));
  for (const query of [
    "kelvin",
    "break and",
    "split words",
    "marker 1234567",
    "surrogate",
    "before last",
    "absent marker",
  ]) {
    const predicate = compileSearchPageFilter(query)!;
    const candidates = indexed.filter(({ bits }) => predicate(bits)).map(({ rows }) => rows);
    expect(await searchTimeline({ query, batches: scan(candidates) })).toEqual(
      await searchTimeline({ query, batches: scan(pages) }),
    );
  }
  expect(compileSearchPageFilter("kelvin & break")).toBeUndefined();
  expect(compileSearchPageFilter("a")).toBeUndefined();
  expect(compileSearchPageFilter("🧪")).toBeUndefined();
});

it("learns completed SQLite pages and preserves matches after append, rewind, and replacement", async () => {
  const database = openTestTimelineDatabase();
  try {
    const backend = new SqliteTimelineBackend(database);
    const scope = { agentId: "indexed-history" };
    const prompts = Array.from({ length: 2047 }, (_, index) => ({
      item: { type: "user_message" as const, text: `plain prompt ${index}` },
      turnId: String(index),
    }));
    const reply = {
      item: { type: "assistant_message" as const, messageId: "reply", text: "old tailmarker" },
      turnId: "2046",
    };
    backend.create(scope, { entries: [...prompts, reply], epoch: "first" });
    async function search(query: string, indexed: boolean) {
      const filter = indexed ? compileSearchPageFilter(query) : undefined;
      const head = backend.head(scope)!;
      const batches = readSearchBatches(
        async (after, through) => backend.searchRows(scope, after, through, filter),
        head.seq,
      );
      return searchTimeline({ query, batches });
    }
    async function check(query: string, count: number) {
      const expected = await search(query, false);
      expect(expected.locations).toHaveLength(count);
      expect(await search(query, true)).toEqual(expected);
    }
    await check("absent marker", 0);
    const cachedPages = () =>
      database.read(
        (sql) => sql.get<{ n: number }>("SELECT count(*) AS n FROM timeline_search_pages")!.n,
      );
    expect(cachedPages()).toBe(4);
    expect(backend.searchRows(scope, 0, 2048, compileSearchPageFilter("absent marker"))).toEqual({
      rows: [],
      endSeq: 2048,
    });
    expect(backend.searchRows(scope, 500, 505, compileSearchPageFilter("absent marker"))).toEqual({
      rows: [],
      endSeq: 505,
    });
    backend.append(scope, [{ ...reply, item: { ...reply.item, text: " revisedneedle" } }]);
    await check("revisedneedle", 1);
    await check("tailmarker", 1);

    backend.retire(scope, { retireFromSeq: 2047, selectChildren: () => [] });
    backend.append(scope, [
      { item: { type: "user_message", text: "new prompt one" }, turnId: "new-one" },
      { item: { type: "user_message", text: "replacementneedle" }, turnId: "new-two" },
    ]);
    await check("tailmarker", 0);
    await check("replacementneedle", 1);
    expect(cachedPages()).toBe(4);

    backend.create(scope, {
      entries: [
        ...prompts,
        {
          ...reply,
          item: { ...reply.item, text: "epochneedle" },
        },
      ],
      epoch: "first",
    });
    expect(cachedPages()).toBe(0);
    await check("epochneedle", 1);
    await check("replacementneedle", 0);
  } finally {
    database.close();
  }
});

it("matches the baseline bloom filter bit-for-bit across ASCII, entities, CR, Unicode, and queries", () => {
  const ALPHABET = 36;
  const ROLE_BYTES = 2048;
  const HASH_MASK = ROLE_BYTES * 8 - 1;
  const TRIGRAM_SPACE = ALPHABET ** 3;
  const ENTITY_PATTERN = /&(?:amp|lt|gt|quot|#39|apos|nbsp);/g;
  const ENTITIES: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
  };

  function baselineGrams(text: string, width: 3 | 5, visit: (gram: number) => void): void {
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

  function baselineHashBits(gram: number, visit: (bit: number) => void): void {
    const hash = Math.imul(gram ^ (gram >>> 16), 0x45d9f3b);
    visit((hash ^ (hash >>> 16)) & HASH_MASK);
    visit((Math.imul(hash ^ (hash >>> 11), 0x27d4eb2d) >>> 12) & HASH_MASK);
  }

  function baselineBuild(rows: TimelineSearchPage["rows"]): Uint8Array {
    const bits = new Uint8Array(ROLE_BYTES * 2);
    let offset = 0;
    const mark = (bit: number) => {
      bits[offset + (bit >> 3)]! |= 1 << (bit & 7);
    };
    const markGram = (gram: number) => baselineHashBits(gram, mark);
    for (const { item } of rows) {
      offset = item.type === "assistant_message" ? ROLE_BYTES : 0;
      const stripped = item.text.includes("\r") ? item.text.replace(/\r/g, "") : item.text;
      const decoded = stripped.includes("&")
        ? stripped.replace(ENTITY_PATTERN, (e) => ENTITIES[e] ?? e)
        : stripped;
      const text = decoded.toLowerCase();
      baselineGrams(text, 3, markGram);
      baselineGrams(text, 5, markGram);
    }
    return bits;
  }

  function baselineCompile(query: string): ((bits: Uint8Array) => boolean) | undefined {
    const terms = query.trim().toLowerCase().split(/\s+/);
    if (terms.some((term) => !/^[a-z0-9]{3,}$/.test(term))) return;
    const required = new Set<number>();
    for (const term of terms) {
      baselineGrams(term, term.length >= 5 ? 5 : 3, (gram) =>
        baselineHashBits(gram, (bit) => required.add(bit)),
      );
    }
    const queryBits = [...required];
    return (bits) => {
      if (bits.length !== ROLE_BYTES * 2) return true;
      const matches = (offset: number) =>
        queryBits.every((bit) => (bits[offset + (bit >> 3)]! & (1 << (bit & 7))) !== 0);
      return matches(0) || matches(ROLE_BYTES);
    };
  }

  const samples: string[] = [
    "",
    "a",
    "ab",
    "abc",
    "abcd",
    "abcde",
    "abcdef",
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
    "const result = items.filter((x) => x.count >= 42).map((x) => x.id);",
    "KELVIN &amp; BREA\rK and **split** words",
    "prefix1234Ksuffix5678",
    "abKcd",
    "İstanbul and café naïve résumé",
    "emoji 🧪 mid-sentence and lone surrogate \uD800 tail",
    "Greek Σ sigma and CJK 日本語テスト plus ascii_token_99",
    "entities: &lt;div&gt; &quot;quoted&quot; &#39;single&#39; &apos;apos&apos; &nbsp; &unknown;",
    "line1\r\nline2\rline3\n",
    "x".repeat(2000),
  ];

  const cases: TimelineSearchPage["rows"][] = [
    [],
    ...samples.map((text, idx): TimelineSearchPage["rows"] => [
      {
        seqEnd: idx + 1,
        item: { type: idx % 2 === 0 ? "user_message" : "assistant_message", text },
      },
    ]),
    samples.map((text, idx) => ({
      seqEnd: idx + 1,
      item: { type: idx % 3 === 0 ? "assistant_message" : "user_message", text },
    })),
  ];

  const queries = [
    "abc",
    "abcd",
    "abcde",
    "kelvin",
    "prefix1234ksuffix5678",
    "break split words",
    "items filter count",
    "absent marker",
    "01234 56789",
    "a",
    "ab",
    "kelvin & break",
    "🧪",
    "",
  ];

  for (const rows of cases) {
    const actual = buildSearchPageFilter(rows);
    const expected = baselineBuild(rows);
    expect(actual).toEqual(expected);

    for (const query of queries) {
      const actualFilter = compileSearchPageFilter(query);
      const expectedFilter = baselineCompile(query);
      if (expectedFilter === undefined) {
        expect(actualFilter).toBeUndefined();
      } else {
        expect(actualFilter).toBeDefined();
        expect(actualFilter!(actual)).toBe(expectedFilter(expected));
        expect(actualFilter!(new Uint8Array(10))).toBe(expectedFilter(new Uint8Array(10)));
      }
    }
  }
});
