import { expect, test, vi } from "vitest";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import { SortablePager } from "../pagination/sortable-pager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentDirectoryCandidate } from "./directory.js";
import {
  cacheAgentPagePlacements,
  collectAgentDirectoryPage,
  collectAgentDirectoryBatches,
  collectAgentDirectorySearchPage,
} from "./directory-page.js";

function agent(id: string, workspaceId: string, title = "Invoice"): AgentSnapshotPayload {
  return { id, workspaceId, title, labels: {}, status: "idle" } as AgentSnapshotPayload;
}

const placement = {
  projectKey: "billing",
  projectName: "Billing",
  workspaceName: "Stripe",
  checkout: { currentBranch: "main" },
} as ProjectPlacementPayload;

test("async placement batches keep ranked order and stop after the next-page probe", async () => {
  let finish!: (value: ProjectPlacementPayload) => void;
  const slow = new Promise<ProjectPlacementPayload>((resolve) => (finish = resolve));
  const load = vi.fn((id) => (id === "slow" ? slow : Promise.resolve(placement)));
  const lookup = cacheAgentPagePlacements(load);
  const entries = collectAgentDirectoryPage({
    candidates: [
      agent("first", "slow"),
      agent("wrong-title", "fast", "Other task"),
      agent("second", "fast"),
      agent("third", "fast"),
    ],
    getPlacement: lookup,
    search: "stripe invoice",
    limit: 1,
  });
  expect(load.mock.calls.map(([id]) => id)).toEqual(["slow", "fast"]);
  finish(placement);
  expect((await entries).map((entry) => entry.agent.id)).toEqual(["first", "second"]);
  expect(lookup("fast")).toBe(placement);
  expect(lookup("slow")).toBe(placement);
});

test("known missing placements stay synchronous and skipped on later rows", async () => {
  const load = vi.fn(async () => null);
  const lookup = cacheAgentPagePlacements(load);
  await expect(
    collectAgentDirectoryPage({
      candidates: [agent("one", "missing"), agent("two", "missing")],
      getPlacement: lookup,
      limit: 1,
    }),
  ).resolves.toEqual([]);
  expect(lookup("missing")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});

test("a late placement cannot overwrite a newer lookup after eviction", async () => {
  let finish!: (value: ProjectPlacementPayload) => void;
  const slow = new Promise<ProjectPlacementPayload>((resolve) => (finish = resolve));
  let calls = 0;
  const lookup = cacheAgentPagePlacements((id) => {
    if (id !== "slow") return null;
    return calls++ === 0 ? slow : null;
  });
  const original = lookup("slow");
  for (let index = 0; index < 4096; index++) lookup(String(index));
  expect(lookup("slow")).toBeNull();
  finish(placement);
  expect(await original).toBe(placement);
  expect(lookup("slow")).toBeNull();
  expect(calls).toBe(2);
});

test("a large synchronous search yields before reading every candidate", async () => {
  let yielded = false;
  setImmediate(() => {
    yielded = true;
  });
  const unmatched = agent("other", "workspace", "Other task");
  function* candidates() {
    for (let index = 0; index < 20_000; index++) yield unmatched;
    expect(yielded).toBe(true);
  }
  await expect(
    collectAgentDirectoryPage({
      candidates: candidates(),
      getPlacement: () => placement,
      limit: 20,
      search: "invoice",
    }),
  ).resolves.toEqual([]);
});

test("selective search keeps exact cursor order when the ranked prefix has too few matches", async () => {
  const pager = new SortablePager<AgentDirectoryCandidate, "rank">({
    validKeys: ["rank"],
    defaultSort: [{ key: "rank", direction: "desc" }],
    label: "test",
    getId: (row) => ("stored" in row ? row.stored : row).id,
    getSortValue: (row) => Number(("stored" in row ? row.stored : row).id) % 30,
  });
  const candidates = Array.from({ length: 2000 }, (_, index) =>
    agent(String(index), index % 2 ? "billing" : "missing", index % 13 ? "Other" : "Invoice"),
  );
  const sort = pager.normalizeSort(undefined);
  const ordered = pager.sorted(candidates, sort);
  const cursor = pager.decode(pager.encode(ordered[917]!, sort), sort);
  const options = {
    limit: 10,
    getPlacement: (id: string | undefined) => (id === "billing" ? placement : null),
    filter: { statuses: ["idle"] } as const,
    search: "stripe invoice",
  };
  const expected = await collectAgentDirectoryPage({
    ...options,
    filter: { statuses: [...options.filter.statuses] },
    candidates: pager.sorted(candidates, sort, cursor),
  });
  expect(expected).toHaveLength(11);
  const result = await collectAgentDirectorySearchPage({
    ...options,
    filter: { statuses: [...options.filter.statuses] },
    candidates,
    pager,
    sort,
    cursor,
  });
  async function* batches() {
    for (let offset = 0; offset < candidates.length; offset += 17) {
      yield candidates.slice(offset, offset + 17);
    }
  }
  expect(
    await collectAgentDirectoryBatches({
      ...options,
      filter: { statuses: [...options.filter.statuses] },
      batches: batches(),
      pager,
      sort,
      cursor,
    }),
  ).toEqual(expected);
  expect(result).toEqual(expected);
});

test("unfiltered batches preserve cursor order and stop resolving lower-ranked placements", async () => {
  const pager = new SortablePager<AgentDirectoryCandidate, "rank">({
    validKeys: ["rank"],
    defaultSort: [{ key: "rank", direction: "desc" }],
    label: "test",
    getId: (row) => ("stored" in row ? row.stored : row).id,
    getSortValue: (row) => Number(("stored" in row ? row.stored : row).id),
  });
  const sort = pager.normalizeSort(undefined);
  const rows = Array.from({ length: 100 }, (_, index) =>
    agent(String(index), index % 2 === 0 ? "visible" : "missing"),
  );
  const cursor = pager.decode(pager.encode(rows[97]!, sort), sort);
  const getPlacement = vi.fn((id) => (id === "visible" ? placement : null));
  async function* batches() {
    yield rows.slice(0, 50);
    yield rows.slice(50);
  }
  const result = await collectAgentDirectoryBatches({
    batches: batches(),
    getPlacement,
    pager,
    sort,
    cursor,
    limit: 2,
  });
  expect(result.map((entry) => entry.agent.id)).toEqual(["96", "94", "92"]);
  expect(getPlacement).toHaveBeenCalledTimes(11);
});

test("search projects only the selected stored tail when filtering on stored fields", async () => {
  const pager = new SortablePager<AgentDirectoryCandidate, "rank">({
    validKeys: ["rank"],
    defaultSort: [{ key: "rank", direction: "desc" }],
    label: "test",
    getId: (row) => ("stored" in row ? row.stored : row).id,
    getSortValue: (row) => Number(("stored" in row ? row.stored : row).id),
  });
  const projected: string[] = [];
  const candidates = Array.from({ length: 1000 }, (_, index) => {
    const id = String(index);
    const title = index < 900 ? "Invoice" : "Other";
    const labels = { team: index % 2 ? "billing" : "ops" };
    return {
      stored: {
        id,
        workspaceId: "billing",
        title,
        labels,
        lastStatus: "idle",
      } as StoredAgentRecord,
      snapshot: () => {
        projected.push(id);
        return { ...agent(id, "billing", title), labels };
      },
    };
  });
  const results = await collectAgentDirectorySearchPage({
    candidates,
    pager,
    sort: pager.normalizeSort(undefined),
    search: "stripe invoice",
    getPlacement: () => placement,
    filter: { labels: { team: "billing" }, statuses: ["idle"] },
    limit: 2,
  });
  expect(results.map((entry) => entry.agent.id)).toEqual(["899", "897", "895"]);
  expect(projected).toEqual(["899", "897", "895"]);
});

test("chronological batches resolve timestamp ties before stopping", async () => {
  const pager = new SortablePager<AgentDirectoryCandidate, "updated_at">({
    validKeys: ["updated_at"],
    defaultSort: [{ key: "updated_at", direction: "desc" }],
    label: "test",
    getId: (row) => ("stored" in row ? row.stored : row).id,
    getSortValue: (row) => Date.parse(("stored" in row ? row.stored : row).updatedAt),
  });
  const recent = "2026-01-02T00:00:00Z";
  const older = "2026-01-01T00:00:00Z";
  let oldest = Date.parse(recent);
  async function* batches() {
    yield ["x", "y", "z"].map((id) => Object.assign(agent(id, "visible"), { updatedAt: recent }));
    oldest = Date.parse(older);
    yield [
      { ...agent("a", "visible"), updatedAt: recent },
      { ...agent("old", "visible"), updatedAt: older },
    ];
    throw new Error("A completely older batch should never be read");
  }
  const result = await collectAgentDirectoryBatches({
    batches: Object.assign(batches(), { historyBoundary: () => ({ updatedAt: oldest }) }),
    getPlacement: () => placement,
    pager,
    sort: pager.normalizeSort(undefined),
    limit: 2,
  });
  expect(result.map((entry) => entry.agent.id)).toEqual(["a", "x", "y"]);
});
