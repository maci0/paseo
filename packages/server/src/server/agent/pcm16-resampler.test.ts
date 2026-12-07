import { describe, expect, test } from "vitest";
import { Pcm16MonoResampler } from "./pcm16-resampler.js";

describe("Pcm16MonoResampler", () => {
  test("rejects zero, negative and non-finite rates instead of poisoning step", () => {
    expect(() => new Pcm16MonoResampler({ inputRate: 0, outputRate: 16_000 })).toThrow(
      "inputRate must be positive finite",
    );
    expect(() => new Pcm16MonoResampler({ inputRate: 16_000, outputRate: 0 })).toThrow(
      "outputRate must be positive finite",
    );
    expect(() => new Pcm16MonoResampler({ inputRate: Number.NaN, outputRate: 16_000 })).toThrow(
      "inputRate must be positive finite",
    );
    expect(
      () => new Pcm16MonoResampler({ inputRate: 16_000, outputRate: Number.POSITIVE_INFINITY }),
    ).toThrow("outputRate must be positive finite");
  });

  test("resamples at identity rate", () => {
    const resampler = new Pcm16MonoResampler({ inputRate: 16_000, outputRate: 16_000 });
    const out = resampler.processChunk(Buffer.from([0, 0, 0, 64]));
    expect(out.length).toBeGreaterThan(0);
  });
});
