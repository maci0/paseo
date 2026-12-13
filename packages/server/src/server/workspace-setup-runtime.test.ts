import { describe, expect, it } from "vitest";
import { WorkspaceSetupRuntime } from "./workspace-setup-runtime.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !predicate(); i++) await tick();
  expect(predicate()).toBe(true);
}

describe("WorkspaceSetupRuntime", () => {
  it("aborts and serializes a superseding run instead of orphaning the first", async () => {
    const runtime = new WorkspaceSetupRuntime();
    const order: string[] = [];
    const gate = deferred();
    runtime.start("ws-1", async (signal) => {
      order.push("first-start");
      await gate.promise;
      order.push(`first-end aborted=${String(signal.aborted)}`);
    });
    await waitFor(() => order.includes("first-start"));
    runtime.start("ws-1", async () => {
      order.push("second-start");
    });
    gate.resolve();
    await waitFor(() => order.includes("second-start"));
    expect(order).toEqual(["first-start", "first-end aborted=true", "second-start"]);
  });

  it("stop aborts the tracked run and waits for it", async () => {
    const runtime = new WorkspaceSetupRuntime();
    const seen: boolean[] = [];
    let started = false;
    const untilAbort = (signal: AbortSignal) =>
      signal.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
    runtime.start("ws-1", async (signal) => {
      started = true;
      await untilAbort(signal);
      seen.push(signal.aborted);
    });
    await waitFor(() => started);
    await runtime.stop("ws-1");
    expect(seen).toEqual([true]);
  });

  it("stop waits for a run started while stop was awaiting the aborted run", async () => {
    const runtime = new WorkspaceSetupRuntime();
    const order: string[] = [];
    const gateA = deferred();
    const gateB = deferred();
    runtime.start("ws-1", async () => {
      order.push("first-start");
      await gateA.promise;
      order.push("first-end");
    });
    await waitFor(() => order.includes("first-start"));
    let stopResolved = false;
    const stopping = runtime.stop("ws-1").then(() => {
      stopResolved = true;
      order.push("stop-resolved");
      return undefined;
    });
    runtime.start("ws-1", async () => {
      order.push("second-start");
      await gateB.promise;
      order.push("second-end");
    });
    gateA.resolve();
    gateB.resolve();
    await stopping;
    expect(stopResolved).toBe(true);
    // The replacement installed during stop is aborted before it starts, so
    // stop never resolves with a setup still live.
    expect(order).toEqual(["first-start", "first-end", "stop-resolved"]);
  });

  it("does not run a superseded operation that was aborted before starting", async () => {
    const runtime = new WorkspaceSetupRuntime();
    const gate = deferred();
    const ran: string[] = [];
    runtime.start("ws-1", async () => {
      ran.push("first-start");
      await gate.promise;
      ran.push("first-end");
    });
    await waitFor(() => ran.includes("first-start"));
    runtime.start("ws-1", async () => {
      ran.push("second");
    });
    const stopping = runtime.stop("ws-1");
    gate.resolve();
    await stopping;
    await tick();
    expect(ran).toEqual(["first-start", "first-end"]);
  });
});
