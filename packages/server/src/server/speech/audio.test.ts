import { describe, expect, test } from "vitest";
import { chunkBuffer, float32ToPcm16le, pcm16leToFloat32, parsePcm16MonoWav } from "./audio.js";

describe("pcm16leToFloat32 gain", () => {
  test("non-finite gain falls back to unity instead of poisoning samples with NaN", () => {
    const pcm = Buffer.from(new Int16Array([16384, -16384]).buffer);
    expect(Array.from(pcm16leToFloat32(pcm, Number.NaN))).toEqual([0.5, -0.5]);
    expect(Array.from(pcm16leToFloat32(pcm, Number.POSITIVE_INFINITY))).toEqual([0.5, -0.5]);
  });
});

describe("chunkBuffer size", () => {
  test("fractional or NaN chunk size returns the whole buffer instead of drifting offsets", () => {
    const buf = Buffer.alloc(5);
    expect(chunkBuffer(buf, 2.5)).toEqual([buf]);
    expect(chunkBuffer(buf, Number.NaN)).toEqual([buf]);
    expect(chunkBuffer(buf, 2).map((c) => c.length)).toEqual([2, 2, 1]);
  });
});

describe("float32ToPcm16le endpoints", () => {
  test("-1 maps to -32768 and non-finite maps to 0", () => {
    const out = float32ToPcm16le(new Float32Array([-1, 1, Number.NaN]));
    expect(Array.from(new Int16Array(out.buffer, out.byteOffset, out.length / 2))).toEqual([
      -32768, 32767, 0,
    ]);
  });
});

describe("parsePcm16MonoWav chunk padding", () => {
  test("odd-sized chunk is skipped with its pad byte so the data chunk is found", () => {
    const fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(1, 0);
    fmt.writeUInt16LE(1, 2);
    fmt.writeUInt32LE(16000, 4);
    fmt.writeUInt16LE(16, 14);
    const junk = Buffer.from([1, 2, 3]); // odd size, one pad byte follows
    const header = Buffer.alloc(12);
    header.write("RIFF", 0, "ascii");
    header.write("WAVE", 8, "ascii");
    const chunk = (id: string, payload: Buffer) => {
      const h = Buffer.alloc(8);
      h.write(id, 0, "ascii");
      h.writeUInt32LE(payload.length, 4);
      return Buffer.concat([h, payload, payload.length % 2 ? Buffer.from([0]) : Buffer.alloc(0)]);
    };
    const wav = Buffer.concat([
      header,
      chunk("fmt ", fmt),
      chunk("JUNK", junk),
      chunk("data", Buffer.from(new Int16Array([100, -100]).buffer)),
    ]);
    const parsed = parsePcm16MonoWav(wav);
    expect(parsed.sampleRate).toBe(16000);
    expect(
      Array.from(
        new Int16Array(parsed.pcm16.buffer, parsed.pcm16.byteOffset, parsed.pcm16.length / 2),
      ),
    ).toEqual([100, -100]);
  });
});
