import { describe, expect, it } from "vitest";
import type { ArchivedWorkspace } from "@/archived-workspaces";
import { sidebarSectionHeight } from "@/components/sidebar/sidebar-metrics";
import { ROW_HEIGHTS } from "@/styles/density";
import { ARCHIVED_GROUP_LIMIT, recordRowHeight, selectArchivedGroup } from "./rows";

function archived(workspaceId: string): ArchivedWorkspace {
  return {
    key: `host:${workspaceId}`,
    serverId: "host",
    workspaceId,
    name: workspaceId,
    projectName: "payments",
    projectKey: "prj-payments",
    branch: null,
    archivedAt: new Date("2026-11-01T10:00:00.000Z"),
    agents: [],
  };
}

/** Room for every row the group can show. */
const ON_A_TALL_SIDEBAR = { space: 2000, sizing: "pointer", rowHeight: null } as const;

const LATEST = ["1", "2", "3", "4", "5", "6", "7"].map(archived);

function names(group: ReturnType<typeof selectArchivedGroup>) {
  return group?.rows.map((row) => row.workspaceId);
}

describe("selectArchivedGroup", () => {
  it("is absent when nothing is archived", () => {
    expect(
      selectArchivedGroup({
        latest: [],
        hasMore: false,
        open: null,
        expanded: true,
        ...ON_A_TALL_SIDEBAR,
        selection: null,
      }),
    ).toBe(null);
  });

  it("shows only its header while collapsed", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: true,
      open: null,
      expanded: false,
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(group).toEqual({ rows: [], showMore: false, closedRow: null });
  });

  it("keeps the open archived workspace under the collapsed header", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: LATEST[3],
      expanded: false,
      ...ON_A_TALL_SIDEBAR,
      selection: { serverId: "host", workspaceId: "4" },
    });

    expect(names(group)).toEqual(["4"]);
  });

  it("keeps an open workspace from the latest under the collapsed header before its lookup answers", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: null,
      expanded: false,
      ...ON_A_TALL_SIDEBAR,
      selection: { serverId: "host", workspaceId: "3" },
    });

    expect(names(group)).toEqual(["3"]);
  });

  it("shows seven rows and offers the rest", () => {
    expect(ARCHIVED_GROUP_LIMIT).toBe(7);
    const group = selectArchivedGroup({
      latest: [...LATEST, archived("8")],
      hasMore: false,
      open: null,
      expanded: true,
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(names(group)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(group?.showMore).toBe(true);
  });

  it("offers nothing more when seven is all there is", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: null,
      expanded: true,
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(group?.showMore).toBe(false);
  });

  it("gives the last of the seven rows to an older open workspace", () => {
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: true,
      open: archived("older"),
      expanded: true,
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(names(group)).toEqual(["1", "2", "3", "4", "5", "6", "older"]);
    expect(group?.showMore).toBe(true);
  });

  it("offers the row an open workspace from outside the list displaced", () => {
    // A background workspace is not among the latest, and exactly seven others are.
    const group = selectArchivedGroup({
      latest: LATEST,
      hasMore: false,
      open: archived("background"),
      expanded: true,
      ...ON_A_TALL_SIDEBAR,
      selection: null,
    });

    expect(group?.showMore).toBe(true);
  });

  describe("on a short sidebar", () => {
    // The group may take half the space it shares with the list above it.
    function spaceFor(items: Parameters<typeof sidebarSectionHeight>[0]) {
      return 2 * sidebarSectionHeight(items, "touch");
    }

    it("shows the rows that fit in half the space and offers the rest", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "3"]);
      expect(group?.showMore).toBe(true);
    });

    it("needs no room for Show all when every archived workspace fits", () => {
      const group = selectArchivedGroup({
        latest: LATEST.slice(0, 4),
        hasMore: false,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "row"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "3", "4"]);
      expect(group?.showMore).toBe(false);
    });

    it("gives the last row that fits to an older open workspace", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: false,
        open: archived("older"),
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1", "2", "older"]);
      expect(group?.showMore).toBe(true);
    });

    it("fits fewer rows when the rendered rows are taller than one line", () => {
      // A row with a host, project or branch line under its title.
      const twoLineRow = ROW_HEIGHTS.touch + 16;
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]),
        sizing: "touch",
        rowHeight: twoLineRow,
      });

      expect(names(group)).toEqual(["1", "2"]);
      expect(group?.showMore).toBe(true);
    });

    it("fits more rows when the rendered rows have no line under the title", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: true,
        open: null,
        expanded: true,
        selection: null,
        space: spaceFor(["row", "row", "row", "link"]) + 2 * ROW_HEIGHTS.touch,
        sizing: "touch",
        rowHeight: ROW_HEIGHTS.touch,
      });

      expect(names(group)).toEqual(["1", "2", "3", "4"]);
      expect(group?.showMore).toBe(true);
    });

    it("keeps one row however little room there is", () => {
      const group = selectArchivedGroup({
        latest: LATEST,
        hasMore: false,
        open: null,
        expanded: true,
        selection: null,
        space: 0,
        sizing: "touch",
        rowHeight: null,
      });

      expect(names(group)).toEqual(["1"]);
      expect(group?.showMore).toBe(true);
    });
  });
});

describe("recordRowHeight", () => {
  const twoLineRow = ROW_HEIGHTS.touch + 16;
  const oneLineRow = ROW_HEIGHTS.touch;
  // The first three rows are rendered; the other four were measured before the sidebar shortened.
  const rendered = LATEST.slice(0, 3).map((row) => row.key);

  function measuredTall() {
    let heights: ReadonlyMap<string, number> = new Map();
    for (const row of LATEST) {
      heights = recordRowHeight(heights, { workspaceKey: row.key, height: twoLineRow }, rendered);
    }
    return heights;
  }

  it("forgets rows no longer rendered once a row's height changes", () => {
    let heights = measuredTall();

    // Turning off the line under each title shrinks the rendered rows; hidden rows never report.
    for (const key of rendered) {
      heights = recordRowHeight(heights, { workspaceKey: key, height: oneLineRow }, rendered);
    }

    expect(heights).toEqual(new Map(rendered.map((key) => [key, oneLineRow])));
  });

  it("keeps a rendered row that did not change when another one shrinks", () => {
    let heights = measuredTall();

    // The first row keeps its branch line, so it stays tall and does not report again.
    for (const key of rendered.slice(1)) {
      heights = recordRowHeight(heights, { workspaceKey: key, height: oneLineRow }, rendered);
    }

    expect(heights).toEqual(
      new Map([
        [rendered[0], twoLineRow],
        [rendered[1], oneLineRow],
        [rendered[2], oneLineRow],
      ]),
    );
  });

  it("returns the same map reference when the measured height is unchanged", () => {
    const heights = measuredTall();

    const next = recordRowHeight(
      heights,
      { workspaceKey: rendered[0], height: twoLineRow },
      rendered,
    );

    expect(next).toBe(heights);
  });

  it("adds a new measurement at the end without pruning existing entries or mutating input", () => {
    const initial = new Map<string, number>([
      ["host:a", twoLineRow],
      ["host:b", oneLineRow],
    ]);

    const next = recordRowHeight(initial, { workspaceKey: "host:c", height: twoLineRow }, [
      "host:b",
    ]);

    expect(next).not.toBe(initial);
    expect([...initial.entries()]).toEqual([
      ["host:a", twoLineRow],
      ["host:b", oneLineRow],
    ]);
    expect([...next.entries()]).toEqual([
      ["host:a", twoLineRow],
      ["host:b", oneLineRow],
      ["host:c", twoLineRow],
    ]);
  });

  it("preserves insertion order on height change when rendered has >4 entries", () => {
    const heights = new Map<string, number>([
      ["host:1", 40],
      ["host:2", 40],
      ["host:3", 40],
      ["host:4", 40],
      ["host:5", 40],
      ["host:6", 40],
      ["host:7", 40],
    ]);
    // 5 rendered keys in a different order than `heights` insertion order.
    const manyRendered = ["host:6", "host:4", "host:2", "host:7", "host:1"];

    const next = recordRowHeight(heights, { workspaceKey: "host:4", height: 56 }, manyRendered);

    expect([...next.entries()]).toEqual([
      ["host:1", 40],
      ["host:2", 40],
      ["host:4", 56],
      ["host:6", 40],
      ["host:7", 40],
    ]);
  });

  it("appends the changed key at the end when it is no longer in rendered", () => {
    const heights = new Map<string, number>([
      ["host:1", 40],
      ["host:2", 40],
      ["host:3", 40],
      ["host:4", 40],
      ["host:5", 40],
      ["host:6", 40],
    ]);
    const manyRendered = ["host:1", "host:3", "host:4", "host:5", "host:6"];

    const next = recordRowHeight(heights, { workspaceKey: "host:2", height: 56 }, manyRendered);

    expect([...next.entries()]).toEqual([
      ["host:1", 40],
      ["host:3", 40],
      ["host:4", 40],
      ["host:5", 40],
      ["host:6", 40],
      ["host:2", 56],
    ]);
  });

  it("handles an empty rendered list on height change", () => {
    const heights = new Map<string, number>([
      ["host:1", 40],
      ["host:2", 48],
    ]);

    const next = recordRowHeight(heights, { workspaceKey: "host:1", height: 56 }, []);

    expect([...next.entries()]).toEqual([["host:1", 56]]);
  });

  it("matches baseline behavior and insertion order across boundary sizes", () => {
    function baselineRecordRowHeight(
      heights: ReadonlyMap<string, number>,
      measured: { workspaceKey: string; height: number },
      renderedKeys: readonly string[],
    ): ReadonlyMap<string, number> {
      const previous = heights.get(measured.workspaceKey);
      if (previous === measured.height) return heights;
      const kept =
        previous === undefined
          ? heights
          : new Map([...heights].filter(([key]) => renderedKeys.includes(key)));
      return new Map(kept).set(measured.workspaceKey, measured.height);
    }

    const baseHeights = new Map<string, number>(
      Array.from({ length: 20 }, (_, i) => [`host:${i}`, 32 + (i % 3) * 8]),
    );

    const renderedCases: string[][] = [
      [],
      ["host:3"],
      ["host:10", "host:2", "host:19", "host:5"],
      ["host:10", "host:2", "host:19", "host:5", "host:0"],
      ["host:15", "host:1", "host:1", "host:8", "host:12", "host:4", "host:18"],
    ];

    const measuredCases = [
      { workspaceKey: "host:2", height: 32 + (2 % 3) * 8 }, // unchanged
      { workspaceKey: "host:2", height: 64 }, // changed, in most rendered lists
      { workspaceKey: "host:7", height: 64 }, // changed, not in rendered lists
      { workspaceKey: "host:new", height: 44 }, // new measurement
    ];

    for (const renderedKeys of renderedCases) {
      for (const measured of measuredCases) {
        const expected = baselineRecordRowHeight(baseHeights, measured, renderedKeys);
        const actual = recordRowHeight(baseHeights, measured, renderedKeys);

        expect(actual === baseHeights).toBe(expected === baseHeights);
        expect([...actual.entries()]).toEqual([...expected.entries()]);
      }
    }
  });
});
