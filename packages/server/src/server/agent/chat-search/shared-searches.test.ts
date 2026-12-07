import { expect, it, vi } from "vitest";
import { SharedTimelineSearches } from "./shared-searches.js";

it("shares work and lets one caller cancel without aborting the other", async () => {
  const searches = new SharedTimelineSearches<string>();
  const result = Promise.withResolvers<string>();
  const search = vi.fn(async (signal: AbortSignal) => {
    const value = await result.promise;
    signal.throwIfAborted();
    return value;
  });
  const first = new AbortController();
  const cancelled = searches.run("snapshot", first.signal, search);
  const other = searches.run("snapshot", undefined, search);
  first.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  result.resolve("found");
  await expect(other).resolves.toBe("found");
  expect(search).toHaveBeenCalledTimes(1);
  await expect(searches.run("snapshot", undefined, search)).resolves.toBe("found");
  expect(search).toHaveBeenCalledTimes(2);
});

it("aborts abandoned work and starts a fresh scan without joining it", async () => {
  const searches = new SharedTimelineSearches<string>();
  const entered = Promise.withResolvers<AbortSignal>();
  const old = Promise.withResolvers<string>();
  const search = vi.fn(async (signal: AbortSignal) => {
    entered.resolve(signal);
    return old.promise;
  });
  const callers = [new AbortController(), new AbortController()];
  const requests = callers.map(({ signal }) => searches.run("snapshot", signal, search));
  const shared = await entered.promise;
  callers[0]!.abort();
  await expect(requests[0]).rejects.toMatchObject({ name: "AbortError" });
  expect(shared.aborted).toBe(false);
  callers[1]!.abort();
  await expect(requests[1]).rejects.toMatchObject({ name: "AbortError" });
  expect(shared.aborted).toBe(true);

  const fresh = Promise.withResolvers<string>();
  const nextSearch = vi.fn(() => fresh.promise);
  const next = searches.run("snapshot", undefined, nextSearch);
  old.reject(new Error("old scan exited"));
  await Promise.resolve();
  const joined = searches.run("snapshot", undefined, nextSearch);
  const different = searches.run("different-snapshot", undefined, async () => "different");
  fresh.resolve("fresh");
  await expect(Promise.all([next, joined, different])).resolves.toEqual([
    "fresh",
    "fresh",
    "different",
  ]);
  expect(nextSearch).toHaveBeenCalledTimes(1);
});
