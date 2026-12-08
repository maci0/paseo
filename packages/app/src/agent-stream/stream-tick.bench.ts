import { bench, describe } from "vitest";
import type { StreamItem, ToolCallItem } from "@/types/stream";
import {
  prepareToolCallHistory,
  projectToolCallDetailLevel,
  type PreparedToolCallHistory,
} from "@/tool-calls/detail-level/projection";
import { findMountedWindowStart, getMountedRecentStreamItems } from "./history-window";
import { layoutStream } from "./layout";
import { buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";

// One coalesced delta replaces the stream head. This is the pure work AgentStreamView
// does per delta on a long timeline, without React:
//   npx vitest bench --project unit src/agent-stream/stream-tick.bench.ts

const TICKS = 200;

// Exported so results stay observable: without a sink the optimizer may delete
// the timed work.
export const benchSink = { value: 0 };

function timestamp(seed: number): Date {
  return new Date(1_700_000_000_000 + seed * 1000);
}

function toolCall(id: string, seed: number): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: timestamp(seed),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: id },
      },
    },
  };
}

function buildTimeline(count: number): StreamItem[] {
  const items: StreamItem[] = [];
  let seed = 0;
  while (items.length < count) {
    const turn = items.length;
    items.push({
      kind: "user_message",
      id: `u${turn}`,
      text: "prompt",
      timestamp: timestamp(seed++),
    });
    items.push(toolCall(`t${turn}a`, seed++));
    items.push(toolCall(`t${turn}b`, seed++));
    items.push({
      kind: "assistant_message",
      id: `a${turn}`,
      text: "answer",
      timestamp: timestamp(seed++),
    });
  }
  return items.slice(0, count);
}

function buildHeads(base: StreamItem[], ticks: number): StreamItem[][] {
  let text = "";
  const heads: StreamItem[][] = [];
  for (let tick = 0; tick < ticks; tick += 1) {
    text += "token ";
    heads.push([
      {
        kind: "assistant_message",
        id: "live",
        text,
        timestamp: timestamp(base.length + tick),
      },
    ]);
  }
  return heads;
}

function runTicks(input: {
  tail: StreamItem[];
  historyStart: number;
  heads: StreamItem[][];
  prepared: PreparedToolCallHistory;
}) {
  const { tail, historyStart, heads, prepared } = input;
  const strategy = resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false });
  const activeTurnStartedAt = tail.at(-1)?.timestamp ?? null;
  for (const head of heads) {
    const projected = projectToolCallDetailLevel({
      level: "overview",
      tail,
      head,
      preparedHistory: prepared,
      isTurnActive: true,
    });
    const model = buildAgentStreamRenderModel({
      isTurnActive: true,
      activeTurnStartedAt,
      tail: projected.tail,
      head: projected.head,
      platform: "web",
      isMobileBreakpoint: false,
      historyStart,
    });
    const layout = layoutStream({
      strategy,
      isTurnActive: true,
      history: model.history,
      liveHead: model.segments.liveHead,
      timingByItemId: model.turnTiming.byItemId,
    });
    benchSink.value += layout.history.length + layout.liveHead.length;
  }
}

for (const count of [2_000, 40_000]) {
  const tail = buildTimeline(count);
  const heads = buildHeads(tail, TICKS);
  const prepared = prepareToolCallHistory("overview", tail);
  if (!prepared) throw new Error("Could not prepare overview history");
  // The retained rows never change in this workload, so the view computes
  // its initial boundary once on the projected tail.
  const defaultWindowStart = findMountedWindowStart({
    items: prepared.grouped.tail,
    minMountedCount: getMountedRecentStreamItems(),
  });

  describe(`${TICKS} streamed deltas over a ${count}-item timeline`, () => {
    bench("default mounted window (recent items only)", () => {
      runTicks({ tail, historyStart: defaultWindowStart, heads, prepared });
    });
    bench("history fully revealed (scrolled to top)", () => {
      runTicks({ tail, historyStart: 0, heads, prepared });
    });
  });
}
