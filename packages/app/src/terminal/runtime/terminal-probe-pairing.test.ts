import { describe, expect, test } from "vitest";

import {
  pairCommitLatencies,
  pairStageLatencies,
} from "../../../e2e/support/helpers/terminal-probes";

// The in-page probe defines the same consuming pairing inside its serialized
// init script (terminal-probes.ts). These tests pin the exported copy; the
// init-script copy must be kept in step with it (see the comment there).

describe("pairStageLatencies", () => {
  test("pairs each downstream event with at most one upstream event", () => {
    const keydowns = [{ at: 100 }, { at: 105 }, { at: 300 }];
    const frames = [{ at: 200 }, { at: 310 }];
    // First-at-or-after pairing credited both early keydowns to the 200ms
    // frame; consuming pairing gives the second keydown the next frame.
    expect(pairStageLatencies(keydowns, frames)).toEqual([100, 205]);
  });

  test("drops trailing upstream events with no downstream match", () => {
    expect(pairStageLatencies([{ at: 100 }, { at: 500 }], [{ at: 110 }])).toEqual([10]);
  });

  test("empty sides produce no latencies", () => {
    expect(pairStageLatencies([], [{ at: 1 }])).toEqual([]);
    expect(pairStageLatencies([{ at: 1 }], [])).toEqual([]);
  });
});

describe("pairCommitLatencies", () => {
  test("pairs keydowns with committed writes in order, skipping uncommitted", () => {
    const writes = [
      { at: 120, committedAt: 150 },
      { at: 130, committedAt: null },
      { at: 140, committedAt: 400 },
    ];
    expect(pairCommitLatencies([{ at: 100 }, { at: 105 }], writes)).toEqual([50, 295]);
  });
});
