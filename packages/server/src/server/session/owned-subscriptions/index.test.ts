import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { SessionDelivery } from "./index.js";

function retainedPromiseBytes(cycles: number): number {
  const fixture = fileURLToPath(new URL("./test-utils/memory-repro.ts", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", fixture, String(cycles)],
    {
      encoding: "utf8",
    },
  );
  return Number(output);
}

test("closed deliveries do not increase memory used by unrelated promises", () => {
  const control = retainedPromiseBytes(0);
  const afterChurn = retainedPromiseBytes(40);
  expect(control).toBeGreaterThan(0);
  expect(afterChurn).toBeLessThan(control * 4);
});

test("concurrent requests keep their source through asynchronous work", async () => {
  const delivery = new SessionDelivery(() => {});
  const sources = [{}, {}];
  for (const source of sources) delivery.attach(source, true);

  const requests: Promise<void>[] = [];
  for (const [index, source] of sources.entries()) {
    requests.push(
      delivery.request(source, { type: "ping", requestId: String(index) }, async () => {
        await Promise.resolve();
        expect(delivery.currentSource).toBe(source);
        expect(delivery.forSource(sources[1 - index], () => delivery.currentSource)).toBe(
          sources[1 - index],
        );
        expect(delivery.currentSource).toBe(source);
      }),
    );
  }
  await Promise.all(requests);
  await delivery.close();
});

test("an asynchronous projection keeps its source after close without delaying cleanup", async () => {
  const delivery = new SessionDelivery(() => {});
  const other = new SessionDelivery(() => {});
  const source = {};
  const otherSource = {};
  delivery.attach(source, true);
  other.attach(otherSource, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const projection = delivery.forSource(source, async () => {
    await paused;
    expect(delivery.currentSource).toBe(source);
    expect(other.currentSource).toBeUndefined();
  });

  await delivery.close();
  await other.request(otherSource, { type: "ping", requestId: "other" }, async () => {
    await Promise.resolve();
    expect(other.currentSource).toBe(otherSource);
    expect(delivery.currentSource).toBeUndefined();
  });
  resume();
  await projection;
  await other.close();
});

test("close finishes with a paused request and late work sees cancellation without leaking a reply", async () => {
  const sent: string[] = [];
  const delivery = new SessionDelivery((_source, message) => sent.push(message.type));
  const other = new SessionDelivery((_source, message) => sent.push(`other:${message.type}`));
  const source = {};
  const otherSource = {};
  delivery.attach(source, true);
  other.attach(otherSource, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let stopped = false;
  const request = delivery.request(source, { type: "ping", requestId: "pending" }, async () => {
    delivery.begin("test", undefined, () => {
      stopped = true;
    });
    await paused;
    expect(delivery.currentSource).toBe(source);
    expect(delivery.requestSignal.aborted).toBe(true);
    expect(other.currentSource).toBeUndefined();
    expect(
      delivery.reply({
        type: "pong",
        payload: { requestId: "pending", clientSentAt: 1, serverReceivedAt: 1, serverSentAt: 1 },
      }),
    ).toBe(true);
  });
  const closing = delivery.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
    return undefined;
  });
  const outcome = await Promise.race([
    closing.then(() => "closed"),
    new Promise<string>((resolve) => setImmediate(() => resolve("blocked"))),
  ]);
  resume();
  await request;
  await closing;
  expect(outcome).toBe("closed");
  expect(closed).toBe(true);
  expect(stopped).toBe(true);
  expect(delivery.registrationCount).toBe(0);
  await other.request(otherSource, { type: "ping", requestId: "other" }, async () => {
    await Promise.resolve();
    expect(other.currentSource).toBe(otherSource);
    expect(delivery.currentSource).toBeUndefined();
    expect(
      other.reply({
        type: "pong",
        payload: { requestId: "other", clientSentAt: 1, serverReceivedAt: 1, serverSentAt: 1 },
      }),
    ).toBe(true);
  });
  expect(sent).toEqual(["other:pong"]);
  await other.close();
});

test("a failed in-flight request does not fail delivery teardown", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const request = delivery.request(source, { type: "ping", requestId: "failed" }, async () => {
    await paused;
    throw new Error("request canceled");
  });

  const closing = delivery.close();
  resume();
  await expect(request).rejects.toThrow("request canceled");
  await expect(closing).resolves.toBeUndefined();
});

test("failed teardown still closes the delivery and rejects late work", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, true);
  await delivery.request(source, { type: "ping", requestId: "subscribe" }, async () => {
    delivery.begin("test", undefined, () => {
      throw new Error("teardown failed");
    });
  });

  await expect(delivery.close()).rejects.toThrow("teardown failed");
  await expect(delivery.close()).rejects.toThrow("teardown failed");
  expect(() => delivery.attach({}, true)).toThrow("Session delivery is closed");
  expect(() => delivery.forSource(source, () => {})).toThrow("Session delivery is closed");
  await expect(
    delivery.request(source, { type: "ping", requestId: "late" }, async () => {}),
  ).rejects.toThrow("Session delivery is closed");
});

test("owned send completion retains source proofs and reports physical failures to awaiting producers", async () => {
  const source = {};
  const failure = new Error("Physical send failed");
  const delivery = new SessionDelivery(
    async (socket, message) => {
      expect(socket).toBe(source);
      expect(delivery.permits(socket, message)).toBe(true);
      throw failure;
    },
    async (socket, frame) => {
      expect(socket).toBe(source);
      expect(delivery.permitsBinary(socket, frame)).toBe(true);
      throw failure;
    },
  );
  delivery.attach(source, true);
  await delivery.request(
    source,
    { type: "hosts.link.open.request", requestId: "open", channelId: "scope" },
    async () => {
      const owner = delivery.begin("host-link", undefined, () => {});
      await expect(
        owner.emitAndWait({
          type: "hosts.route.frame",
          payload: { subscriptionId: owner.id, data: "text", binary: false },
        }),
      ).rejects.toBe(failure);
      await expect(owner.emitBinaryAndWait(new Uint8Array([0, 255]))).rejects.toBe(failure);
      await owner.release();
      await expect(owner.emitBinaryAndWait(new Uint8Array([0]))).rejects.toThrow(
        "Subscription source is closed",
      );
    },
  );
  await delivery.close();
});

test("legacy slot replacement keeps the new owner after the previous teardown completes", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, false);
  let finishFirst!: () => void;
  const firstStop = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  let stopped = 0;
  await delivery.request(source, { type: "ping" }, async () => {
    const first = delivery.begin("terminal", undefined, () => firstStop, "workspace");
    const other = delivery.begin(
      "terminal",
      undefined,
      () => {
        stopped++;
      },
      "other",
    );
    const next = delivery.begin(
      "terminal",
      undefined,
      () => {
        stopped++;
      },
      "workspace",
    );
    expect(first.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    finishFirst();
    await first.release();
    await delivery.releaseLegacySlot("workspace");
    expect(next.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    expect(stopped).toBe(1);
  });
  await delivery.close();
  expect(stopped).toBe(2);
});

test("legacy replacement retains a failed teardown for close to report", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  delivery.attach(source, false);
  const failure = new Error("Legacy teardown failed");
  await delivery.request(source, { type: "ping" }, async () => {
    delivery.begin(
      "terminal",
      undefined,
      () => {
        throw failure;
      },
      "workspace",
    );
    const next = delivery.begin("terminal", undefined, () => {}, "workspace");
    await expect(delivery.releaseLegacySlot("workspace")).rejects.toBe(failure);
    expect(next.signal.aborted).toBe(false);
  });
  await expect(delivery.close()).rejects.toBe(failure);
});

test("legacy response aliases release owners in registration order and stay source-local", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  const otherSource = {};
  const stopped: string[] = [];
  const begin = (socket: object, slot: string) =>
    delivery.request(socket, { type: "ping" }, async () => {
      delivery.begin(
        "terminal",
        "alias",
        () => {
          stopped.push(slot);
        },
        slot,
      );
    });
  await begin(source, "first");
  await begin(source, "second");
  await begin(otherSource, "other");
  await delivery.request(source, { type: "ping" }, async () => {
    await delivery.release("alias");
    expect(stopped).toEqual(["first"]);
    await delivery.release("alias");
    await delivery.release("alias");
    expect(stopped).toEqual(["first", "second"]);
  });
  await delivery.close();
  expect(stopped).toEqual(["first", "second", "other"]);
});

test("demand tracks active owners across sources through release and detach", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  const otherSource = {};
  let released = 0;
  const demandOnAbort: Array<[string, boolean]> = [];
  const begin = async (socket: object, family: string) => {
    delivery.attach(socket, true);
    return delivery.request(socket, { type: "ping", requestId: family }, async () => {
      const owner = delivery.begin(family, undefined, () => {
        released++;
      });
      owner.signal.addEventListener("abort", () => {
        demandOnAbort.push([family, delivery.hasDemand(family)]);
      });
    });
  };

  await begin(source, "events");
  await begin(source, "terminal");
  await begin(otherSource, "events");
  expect(delivery.hasDemand("events")).toBe(true);
  expect(delivery.hasDemand("terminal")).toBe(true);
  expect(delivery.hasDemand("agents")).toBe(false);

  await Promise.all([delivery.detach(source), delivery.detach(source)]);
  expect(delivery.hasDemand("events")).toBe(true);
  expect(delivery.hasDemand("terminal")).toBe(false);
  await delivery.releaseFamily("events");
  expect(delivery.hasDemand("events")).toBe(false);
  await delivery.close();
  expect(released).toBe(3);
  expect(demandOnAbort).toEqual([
    ["events", true],
    ["terminal", false],
    ["events", false],
  ]);
});

test("family lookups isolate sources and hide owners while cleanup is pending", async () => {
  const delivery = new SessionDelivery(() => {});
  const firstSource = {};
  const secondSource = {};
  const finished: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });

  await delivery.request(firstSource, { type: "ping" }, async () => {
    const first = delivery.begin(
      "agents",
      undefined,
      async () => {
        await pending;
        finished.push("first");
      },
      "first",
    );
    delivery.begin("terminal", undefined, () => {
      finished.push("terminal");
    });
    const next = delivery.begin(
      "agents",
      undefined,
      () => {
        finished.push("next");
      },
      "next",
    );
    expect(delivery.subscriptionIds(firstSource, "agents")).toEqual([first.id, next.id]);
  });
  await delivery.request(secondSource, { type: "ping" }, async () => {
    delivery.begin("agents", undefined, () => {
      finished.push("second");
    });
  });
  expect(delivery.hasLegacySources()).toBe(true);
  const releasing = delivery.releaseFamily("agents");
  expect(delivery.subscriptionIds(firstSource, "agents")).toEqual([]);
  expect(delivery.subscriptionIds(secondSource, "agents")).toEqual([]);
  expect(finished).toEqual(["next", "second"]);
  finish();
  await releasing;
  await Promise.all([delivery.detach(firstSource), delivery.detach(firstSource)]);
  expect(delivery.hasLegacySources()).toBe(true);
  await delivery.close();
  expect(delivery.hasLegacySources()).toBe(false);
  expect(finished).toEqual(["next", "second", "first", "terminal"]);
});
