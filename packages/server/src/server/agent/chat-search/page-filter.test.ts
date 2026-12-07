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
      epoch: "second",
    });
    expect(cachedPages()).toBe(0);
    await check("epochneedle", 1);
    await check("replacementneedle", 0);
  } finally {
    database.close();
  }
});
