import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createReadStream } = require("./node-pty-bun-readstream.cjs") as {
  createReadStream: (
    masterFd: number,
    options?: {
      fs?: {
        read: (
          fd: number,
          buffer: Buffer,
          offset: number,
          length: number,
          position: number | null,
          callback: (err: NodeJS.ErrnoException | null, bytesRead: number, buffer: Buffer) => void,
        ) => void;
        close: (fd: number, callback: (err: NodeJS.ErrnoException | null) => void) => void;
      };
      minDelayMs?: number;
      maxDelayMs?: number;
      fastPolls?: number;
      setTimeout?: (fn: () => void, delay: number) => number;
      clearTimeout?: (id: number) => void;
    },
  ) => NodeJS.ReadableStream & {
    destroyed: boolean;
    destroy: (error?: Error) => void;
    wake: () => void;
  };
};

function makeErrno(code: string): NodeJS.ErrnoException {
  const err = new Error(code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function flushTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; at: number; delay: number }>();
  const delays: number[] = [];
  const cleared: number[] = [];

  return {
    get now() {
      return now;
    },
    delays,
    cleared,
    pendingCount() {
      return scheduled.size;
    },
    setTimeout(fn: () => void, delay: number) {
      const id = nextId++;
      delays.push(delay);
      scheduled.set(id, { fn, at: now + delay, delay });
      return id;
    },
    clearTimeout(id: number) {
      if (scheduled.delete(id)) {
        cleared.push(id);
      }
    },
    async advanceBy(ms: number) {
      await flushTurn();
      const target = now + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, entry] of scheduled) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = scheduled.get(earliestId)!;
        scheduled.delete(earliestId);
        now = entry.at;
        entry.fn();
        await flushTurn();
      }
      now = target;
    },
  };
}

describe("node-pty-bun-readstream", () => {
  test("survives repeated EAGAIN/EWOULDBLOCK and backs off 1->2->4->8->16->32ms, resetting on data", async () => {
    const clock = createFakeClock();
    let reads = 0;
    let closes = 0;
    const chunks: string[] = [];

    const stream = createReadStream(42, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          closes += 1;
          cb(null);
        },
        read(_fd, buffer, offset, _length, _position, cb) {
          reads += 1;
          if (reads <= 10) {
            cb(makeErrno(reads === 2 ? "EWOULDBLOCK" : "EAGAIN"), 0, buffer);
            return;
          }
          if (reads === 11) {
            const bytes = buffer.write("hello", offset);
            cb(null, bytes, buffer);
            return;
          }
          if (reads <= 13) {
            cb(makeErrno("EAGAIN"), 0, buffer);
            return;
          }
          cb(null, 0, buffer);
        },
      },
    });

    const ended = new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));
      stream.on("error", reject);
      stream.on("end", resolve);
    });

    // Advance enough virtual time to drive all 10 initial EAGAINs + data + 2 EAGAINs + EOF.
    await clock.advanceBy(200);
    await ended;

    // 3 fast polls at 1ms, then exponential backoff capped at 32ms, then reset to 1ms after data.
    expect(clock.delays).toEqual([1, 1, 1, 2, 4, 8, 16, 32, 32, 32, 1, 1]);
    expect(chunks.join("")).toBe("hello");
    expect(closes).toBe(1);
    expect(clock.pendingCount()).toBe(0);
  });

  test("reduces 1-second idle fs.read syscall count by >3x in steady state", async () => {
    const clock = createFakeClock();
    let readCalls = 0;

    const stream = createReadStream(7, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          cb(null);
        },
        read(_fd, buffer, _offset, _length, _position, cb) {
          readCalls += 1;
          cb(makeErrno("EAGAIN"), 0, buffer);
        },
      },
    });

    stream.on("data", () => {});

    // First idle second (includes 1->2->4->8->16->32ms ramp).
    await clock.advanceBy(1000);
    const firstSecondCalls = readCalls;

    // Steady-state idle second (already at 32ms cap).
    readCalls = 0;
    await clock.advanceBy(1000);
    const steadySecondCalls = readCalls;

    stream.destroy();

    // Fixed 10ms polling issues ~100 calls/sec; adaptive backoff drops to ~38 (ramp) and ~31 (steady).
    expect(firstSecondCalls).toBeGreaterThanOrEqual(30);
    expect(firstSecondCalls).toBeLessThanOrEqual(40);
    expect(steadySecondCalls).toBeGreaterThanOrEqual(30);
    expect(steadySecondCalls).toBeLessThanOrEqual(32);
    expect(clock.pendingCount()).toBe(0);
  });

  test("delivers active interactive bursts with low latency", async () => {
    let pendingPayload: string | null = null;
    let eof = false;

    const stream = createReadStream(9, {
      fs: {
        close(_fd, cb) {
          cb(null);
        },
        read(_fd, buffer, offset, _length, _position, cb) {
          if (pendingPayload !== null) {
            const payload = pendingPayload;
            pendingPayload = null;
            const bytes = buffer.write(payload, offset);
            cb(null, bytes, buffer);
            return;
          }
          if (eof) {
            cb(null, 0, buffer);
            return;
          }
          cb(makeErrno("EAGAIN"), 0, buffer);
        },
      },
    });

    const latencies: number[] = [];
    let sentAt = 0;
    let receivedCount = 0;
    let resolveNext: (() => void) | null = null;

    stream.on("data", () => {
      latencies.push(performance.now() - sentAt);
      receivedCount += 1;
      const done = resolveNext;
      resolveNext = null;
      done?.();
    });

    // Trigger an initial chunk so stream is in active fast-poll mode.
    for (let i = 0; i < 8; i += 1) {
      await new Promise((r) => setTimeout(r, 2));
      sentAt = performance.now();
      pendingPayload = `k${i}`;
      await new Promise<void>((r) => {
        resolveNext = r;
      });
    }

    eof = true;
    await new Promise<void>((resolve) => {
      stream.once("end", resolve);
    });

    expect(receivedCount).toBe(8);
    // Skip first sample (startup jitter), check active burst average latency is well below fixed 10ms (~5ms avg).
    const activeLatencies = latencies.slice(1);
    const avgMs = activeLatencies.reduce((sum, v) => sum + v, 0) / activeLatencies.length;
    expect(avgMs).toBeLessThan(4);
  });

  test("wake() cancels pending backoff timer, polls immediately, and resets delay to 1ms", async () => {
    const clock = createFakeClock();
    let payload: string | null = null;
    const chunks: string[] = [];

    const stream = createReadStream(12, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          cb(null);
        },
        read(_fd, buffer, offset, _length, _position, cb) {
          if (payload !== null) {
            const text = payload;
            payload = null;
            const bytes = buffer.write(text, offset);
            cb(null, bytes, buffer);
            return;
          }
          cb(makeErrno("EAGAIN"), 0, buffer);
        },
      },
    });

    stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    // Idle until backed off to 32ms.
    await clock.advanceBy(200);
    expect(clock.delays.at(-1)).toBe(32);
    expect(clock.pendingCount()).toBe(1);

    // Caller writes to PTY and wakes stream while 32ms timer is pending.
    payload = "echo";
    stream.wake();
    await flushTurn();

    expect(clock.cleared.length).toBe(1);
    expect(chunks).toEqual(["echo"]);
    // Next EAGAIN after wake/data uses fast 1ms poll again.
    expect(clock.delays.at(-1)).toBe(1);

    stream.destroy();
    expect(clock.pendingCount()).toBe(0);
  });

  test("destroy() cancels pending retry timer immediately and does not leak reads", async () => {
    const clock = createFakeClock();
    let readCalls = 0;
    let closeCalls = 0;
    const errors: Error[] = [];

    const stream = createReadStream(15, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          closeCalls += 1;
          cb(null);
        },
        read(_fd, buffer, _offset, _length, _position, cb) {
          readCalls += 1;
          cb(makeErrno("EAGAIN"), 0, buffer);
        },
      },
    });

    stream.on("data", () => {});
    stream.on("error", (err: Error) => errors.push(err));
    await flushTurn();

    expect(readCalls).toBe(1);
    expect(clock.pendingCount()).toBe(1);

    stream.destroy();

    expect(clock.pendingCount()).toBe(0);
    expect(clock.cleared.length).toBe(1);
    expect(closeCalls).toBe(1);

    // Advancing time must not trigger any further reads.
    await clock.advanceBy(500);
    expect(readCalls).toBe(1);
    expect(errors).toEqual([]);
  });

  test("destroy() during in-flight async fs.read prevents scheduling a new EAGAIN timer", async () => {
    const clock = createFakeClock();
    let inFlightCb:
      | ((err: NodeJS.ErrnoException | null, bytesRead: number, buffer: Buffer) => void)
      | null = null;
    let inFlightBuf: Buffer | null = null;
    let readCalls = 0;

    const stream = createReadStream(16, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          cb(null);
        },
        read(_fd, buffer, _offset, _length, _position, cb) {
          readCalls += 1;
          inFlightCb = cb;
          inFlightBuf = buffer;
        },
      },
    });

    stream.on("data", () => {});
    await flushTurn();

    expect(readCalls).toBe(1);
    expect(inFlightCb).not.toBeNull();

    stream.destroy();

    // Simulate async fs.read completing with EAGAIN after destroy().
    inFlightCb!(makeErrno("EAGAIN"), 0, inFlightBuf!);
    expect(clock.pendingCount()).toBe(0);
    expect(clock.delays).toEqual([]);
    expect(readCalls).toBe(1);
  });

  test("propagates non-EAGAIN errors without retrying", async () => {
    const clock = createFakeClock();
    let readCalls = 0;

    const stream = createReadStream(17, {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fs: {
        close(_fd, cb) {
          cb(null);
        },
        read(_fd, buffer, _offset, _length, _position, cb) {
          readCalls += 1;
          cb(makeErrno("EIO"), 0, buffer);
        },
      },
    });

    const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
      stream.on("error", resolve);
      stream.on("data", () => {});
    });

    expect(err.code).toBe("EIO");
    expect(readCalls).toBe(1);
    expect(clock.pendingCount()).toBe(0);
  });
});
