import { describe, expect, it } from "vitest";
import {
  ProviderLineReader,
  ProviderStreamLimitError,
  createBoundedNdJsonStream,
  parseOversizedJsonRpcResponseId,
} from "./provider-line-reader.js";

function runBaselineLineReader(
  limitBytes: number,
  chunks: readonly (Buffer | Uint8Array | string)[],
): { lines: string[]; limits: { limitBytes: number; lineHead: string }[] } {
  const lines: string[] = [];
  const limits: { limitBytes: number; lineHead: string }[] = [];
  let parts: Buffer[] = [];
  let bytes = 0;
  let skippingOversizedLine = false;

  const readLineHead = (headParts: Buffer[]): string => {
    const head: Buffer[] = [];
    let headBytes = 0;
    for (const part of headParts) {
      if (headBytes >= 256) break;
      head.push(part.subarray(0, 256 - headBytes));
      headBytes += head[head.length - 1]!.byteLength;
    }
    return Buffer.concat(head).toString("utf8");
  };

  const emitBufferedLine = (): void => {
    const line = Buffer.concat(parts, bytes).toString("utf8");
    parts = [];
    bytes = 0;
    lines.push(line.endsWith("\r") ? line.slice(0, -1) : line);
  };

  for (const chunk of chunks) {
    let buffer: Buffer;
    if (Buffer.isBuffer(chunk)) {
      buffer = chunk;
    } else if (typeof chunk === "string") {
      buffer = Buffer.from(chunk, "utf8");
    } else {
      buffer = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    let start = 0;
    while (start < buffer.byteLength) {
      const newline = buffer.indexOf(10, start);
      const end = newline === -1 ? buffer.byteLength : newline;
      if (skippingOversizedLine) {
        if (newline === -1) break;
        skippingOversizedLine = false;
        start = newline + 1;
        continue;
      }
      const length = end - start;
      if (length > limitBytes - bytes) {
        const head = readLineHead([...parts, buffer.subarray(start, end)]);
        parts = [];
        bytes = 0;
        skippingOversizedLine = true;
        limits.push({ limitBytes, lineHead: head });
        continue;
      }
      if (length) parts.push(buffer.subarray(start, end));
      bytes += length;
      if (newline === -1) break;
      emitBufferedLine();
      start = newline + 1;
    }
  }

  if (!skippingOversizedLine && bytes > 0) {
    emitBufferedLine();
  }

  return { lines, limits };
}

describe("parseOversizedJsonRpcResponseId", () => {
  it("extracts numeric and string request ids from response heads", () => {
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":7,"result":')).toBe(7);
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":"req-1","error":')).toBe("req-1");
    expect(parseOversizedJsonRpcResponseId('{"id":42,"result":')).toBe(42);
    expect(parseOversizedJsonRpcResponseId('{"id":42,"jsonrpc":"2.0","result":')).toBe(42);
  });

  it("returns null for notifications, server requests, and null ids", () => {
    expect(
      parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","method":"session/update"'),
    ).toBeNull();
    expect(
      parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":1,"method":"fs/read_text_file"'),
    ).toBeNull();
    expect(parseOversizedJsonRpcResponseId('{"jsonrpc":"2.0","id":null,"error":')).toBeNull();
  });
});

describe("ProviderLineReader", () => {
  it("handles LF, CRLF, empty lines, double CR, and trailing flush identically to baseline", () => {
    const chunks: (Buffer | Uint8Array | string)[] = [
      Buffer.from("\n\r\nabc\ndef\r\nghi\r\r\n", "utf8"),
      "split-cr\r",
      "\n",
      Buffer.from("trailing-cr\r", "utf8"),
    ];
    const lines: string[] = [];
    const limits: { limitBytes: number; lineHead: string }[] = [];
    const reader = new ProviderLineReader(
      1024,
      (line) => lines.push(line),
      (err) => limits.push({ limitBytes: err.limitBytes, lineHead: err.lineHead }),
    );
    for (const chunk of chunks) reader.write(chunk);
    reader.flush();
    reader.flush(); // second flush is a no-op

    expect(lines).toEqual(["", "", "abc", "def", "ghi\r", "split-cr", "trailing-cr"]);
    expect(limits).toEqual([]);
    expect({ lines, limits }).toEqual(runBaselineLineReader(1024, chunks));
  });

  it("decodes multi-byte UTF-8 split at every byte boundary including 1-byte chunks", () => {
    const payload = Buffer.from(
      '{"a":"é"}\r\n{"b":"日本語"}\n{"c":"🙂🚀"}\r\n{"d":"trailing-é🙂"}',
      "utf8",
    );
    const singleByteChunks: Uint8Array[] = [];
    for (let i = 0; i < payload.byteLength; i += 1) {
      singleByteChunks.push(new Uint8Array(payload.buffer, payload.byteOffset + i, 1));
    }

    const lines: string[] = [];
    const limits: { limitBytes: number; lineHead: string }[] = [];
    const reader = new ProviderLineReader(
      1024,
      (line) => lines.push(line),
      (err) => limits.push({ limitBytes: err.limitBytes, lineHead: err.lineHead }),
    );
    for (const chunk of singleByteChunks) reader.write(chunk);
    reader.flush();

    expect({ lines, limits }).toEqual(runBaselineLineReader(1024, singleByteChunks));
    expect(lines).toEqual(['{"a":"é"}', '{"b":"日本語"}', '{"c":"🙂🚀"}', '{"d":"trailing-é🙂"}']);
  });

  it("enforces exact byte limits including CR bytes and skips multi-chunk oversized lines", () => {
    const chunks = [
      Buffer.from("12345\n", "utf8"), // exactly 5 bytes -> allowed
      Buffer.from("1234\r\n", "utf8"), // 5 bytes including \r -> allowed
      Buffer.from("12345\r\n", "utf8"), // 6 bytes including \r -> oversized
      Buffer.from("ab", "utf8"),
      Buffer.from("cdef", "utf8"), // cumulative 6 bytes > 5 -> oversized, no newline yet
      Buffer.from("still-oversized", "utf8"),
      Buffer.from("end\nok\n", "utf8"), // terminates oversized line, emits "ok"
      Buffer.from("too-long-tail", "utf8"), // oversized without newline before flush
    ];
    const lines: string[] = [];
    const limits: { limitBytes: number; lineHead: string }[] = [];
    const reader = new ProviderLineReader(
      5,
      (line) => lines.push(line),
      (err) => limits.push({ limitBytes: err.limitBytes, lineHead: err.lineHead }),
    );
    for (const chunk of chunks) reader.write(chunk);
    reader.flush();

    expect({ lines, limits }).toEqual(runBaselineLineReader(5, chunks));
    expect(lines).toEqual(["12345", "1234", "ok"]);
    expect(limits).toEqual([
      { limitBytes: 5, lineHead: "12345\r" },
      { limitBytes: 5, lineHead: "abcdef" },
      { limitBytes: 5, lineHead: "too-long-tail" },
    ]);
  });

  it("honors close() stop semantics inside onLine and onLimit", () => {
    const lines: string[] = [];
    const reader1 = new ProviderLineReader(
      1024,
      (line) => {
        lines.push(line);
        if (line === "stop") reader1.close();
      },
      () => undefined,
    );
    reader1.write(Buffer.from("first\nstop\nafter\n", "utf8"));
    reader1.write(Buffer.from("ignored\n", "utf8"));
    reader1.flush();
    expect(lines).toEqual(["first", "stop"]);

    const lines2: string[] = [];
    const limits2: string[] = [];
    const reader2 = new ProviderLineReader(
      4,
      (line) => lines2.push(line),
      (err) => {
        limits2.push(err.lineHead);
        reader2.close();
      },
    );
    reader2.write(Buffer.from("ok\n12345\nafter\n", "utf8"));
    reader2.flush();
    expect(lines2).toEqual(["ok"]);
    expect(limits2).toEqual(["12345"]);
  });

  it("matches baseline across a 5,000-line mixed LF/CRLF/UTF-8 burst with varied chunking", () => {
    const rawLines: string[] = [];
    for (let i = 0; i < 5000; i += 1) {
      const eol = i % 3 === 0 ? "\r\n" : "\n";
      rawLines.push(
        `{"jsonrpc":"2.0","id":${i},"result":{"text":"line-${i}-é🙂","ok":true}}${eol}`,
      );
    }
    const full = Buffer.from(rawLines.join(""), "utf8");
    const chunks: Buffer[] = [];
    let offset = 0;
    let step = 73;
    while (offset < full.byteLength) {
      const next = Math.min(full.byteLength, offset + step);
      chunks.push(full.subarray(offset, next));
      offset = next;
      step = ((step * 37) % 4096) + 17;
    }

    const lines: string[] = [];
    const limits: { limitBytes: number; lineHead: string }[] = [];
    const reader = new ProviderLineReader(
      1024 * 1024,
      (line) => lines.push(line),
      (err) => limits.push({ limitBytes: err.limitBytes, lineHead: err.lineHead }),
    );
    for (const chunk of chunks) reader.write(chunk);
    reader.flush();

    expect({ lines, limits }).toEqual(runBaselineLineReader(1024 * 1024, chunks));
    expect(lines).toHaveLength(5000);
  });
});

describe("createBoundedNdJsonStream", () => {
  it("decodes split UTF-8 chunks, CRLF, and trailing line without newline", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    const first = Buffer.from('{"text":"é🙂"}\r\n', "utf8");
    const split = first.indexOf(Buffer.from("🙂")) + 1;
    await writer.write(first.subarray(0, split));
    await writer.write(first.subarray(split));
    await writer.write(Buffer.from('{"tail":true}', "utf8"));
    await writer.close();

    expect((await reader.read()).value).toEqual({ text: "é🙂" });
    expect((await reader.read()).value).toEqual({ tail: true });
    expect((await reader.read()).done).toBe(true);
    reader.releaseLock();
  });

  it("synthesizes a JSON-RPC error response for oversized response lines and continues", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
      { limitBytes: 128 },
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(Buffer.from(`{"jsonrpc":"2.0","id":3,"result":"${"x".repeat(256)}"}\n`));
    await writer.write(Buffer.from('{"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n'));
    await writer.close();

    expect((await reader.read()).value).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: {
        code: -32603,
        message: expect.stringContaining("Start a new thread or reduce the provider response size"),
      },
    });
    expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 4, result: { ok: true } });
    reader.releaseLock();
  });

  it("errors the stream on oversized non-response lines", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const limitErrors: ProviderStreamLimitError[] = [];
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input.readable as never,
      {
        limitBytes: 128,
        onStreamLimit: (error) => limitErrors.push(error),
      },
    );
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer
      .write(
        Buffer.from(`{"jsonrpc":"2.0","method":"session/update","params":"${"x".repeat(256)}"}\n`),
      )
      .catch(() => undefined);

    await expect(reader.read()).rejects.toBeInstanceOf(ProviderStreamLimitError);
    expect(limitErrors).toHaveLength(1);
    reader.releaseLock();
  });

  it("closes readable cleanly instead of erroring on underlying read errors when closeOnStreamLimit is enabled", async () => {
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("Premature close"));
      },
    });
    const stream = createBoundedNdJsonStream<Record<string, unknown>>(
      output.writable as never,
      input as never,
      { closeOnStreamLimit: true },
    );
    const reader = stream.readable.getReader();

    await expect(reader.read()).resolves.toEqual({ value: undefined, done: true });
    reader.releaseLock();
  });

  it("drains a large 5,000-line single-chunk burst in exact order with blank lines, invalid JSON, and async hooks", async () => {
    const count = 5000;
    const rawLines: string[] = [];
    for (let i = 0; i < count; i += 1) {
      if (i % 500 === 0) rawLines.push("   \r\n");
      if (i % 1000 === 5) rawLines.push("not-json\n");
      rawLines.push(`{"id":${i},"label":"item-${i}-é"}${i % 2 === 0 ? "\r\n" : "\n"}`);
    }
    const payload = Buffer.from(rawLines.join(""), "utf8");
    const invalidLines: string[] = [];

    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<{ id: number; label: string }>(
      output.writable as never,
      input as never,
      {
        onInvalidJson: ({ line }) => {
          invalidLines.push(line);
        },
        onParsedMessage: ({ message }) => {
          const record = message as { id: number; label: string };
          return record.id % 2 === 0 ? record : undefined;
        },
      },
    );

    const reader = stream.readable.getReader();
    const received: { id: number; label: string }[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received.push(value);
    }
    reader.releaseLock();

    expect(invalidLines).toEqual(["not-json", "not-json", "not-json", "not-json", "not-json"]);
    expect(received).toHaveLength(count / 2);
    expect(received[0]).toEqual({ id: 0, label: "item-0-é" });
    expect(received[received.length - 1]).toEqual({
      id: count - 2,
      label: `item-${count - 2}-é`,
    });
  });

  it("stops draining when reader is cancelled mid-burst", async () => {
    const rawLines: string[] = [];
    for (let i = 0; i < 2000; i += 1) {
      rawLines.push(`{"id":${i}}\n`);
    }
    const payload = Buffer.from(rawLines.join(""), "utf8");
    let parsedCount = 0;

    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const stream = createBoundedNdJsonStream<{ id: number }>(
      output.writable as never,
      input as never,
      {
        onParsedMessage: async ({ message }) => {
          parsedCount += 1;
          await Promise.resolve();
          return message as { id: number };
        },
      },
    );

    const reader = stream.readable.getReader();
    const first = await reader.read();
    expect(first.value).toEqual({ id: 0 });
    await reader.cancel("stop");
    const countAfterCancel = parsedCount;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(parsedCount).toBeLessThan(100);
    expect(parsedCount).toBeLessThanOrEqual(countAfterCancel + 1);
  });
});
