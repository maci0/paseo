import type { StreamItem } from "@/types/stream";
import { startsNewTurn, isTurnTrigger } from "@/agent-stream/turn-membership";

export interface TurnTiming {
  completedAt: Date;
  durationMs: number | null;
}

export interface StreamTurnTiming {
  byItemId: ReadonlyMap<string, TurnTiming>;
  runningStartedAt: Date | null;
}

interface OpenTurn {
  userAt: Date | null;
  lastItemAt: Date | null;
  itemIds: readonly string[];
  previousItem: StreamItem | null;
}

interface HeadTurnTiming {
  additions: Map<string, TurnTiming>;
  byItemId: ReadonlyMap<string, TurnTiming>;
}

interface TailTurnTiming {
  completed: Map<string, TurnTiming>;
  openTurn: OpenTurn;
  lastHead: HeadTurnTiming | null;
}

const EMPTY_OPEN_TURN: OpenTurn = {
  userAt: null,
  lastItemAt: null,
  itemIds: [],
  previousItem: null,
};

function closeTurn(turn: OpenTurn, into: Map<string, TurnTiming>): void {
  if (!turn.lastItemAt) {
    return;
  }
  const timing: TurnTiming = {
    completedAt: turn.lastItemAt,
    durationMs: turn.userAt ? Math.max(0, turn.lastItemAt.getTime() - turn.userAt.getTime()) : null,
  };
  for (const id of turn.itemIds) {
    into.set(id, timing);
  }
}

function walkTurns(
  items: readonly StreamItem[],
  from: OpenTurn,
  into: Map<string, TurnTiming>,
): OpenTurn {
  let userAt = from.userAt;
  let lastItemAt = from.lastItemAt;
  // The carried ids are copied only once this walk extends them, so a walk that adds no
  // item to the open turn returns it without allocating.
  let itemIds: readonly string[] = from.itemIds;
  let ownIds: string[] | null = null;
  let previousItem = from.previousItem;
  for (const item of items) {
    const trigger = isTurnTrigger(item);
    if (startsNewTurn(item, previousItem)) {
      closeTurn({ userAt, lastItemAt, itemIds, previousItem }, into);
      userAt = trigger ? item.timestamp : null;
      lastItemAt = null;
      ownIds = [];
      itemIds = ownIds;
    }
    lastItemAt = item.timestamp;
    if (!trigger) {
      if (ownIds === null) {
        ownIds = [...itemIds];
        itemIds = ownIds;
      }
      ownIds.push(item.id);
    }
    previousItem = item;
  }
  return { userAt, lastItemAt, itemIds, previousItem };
}

function areTimingsEqual(a: Map<string, TurnTiming>, b: Map<string, TurnTiming>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [id, timing] of a) {
    const other = b.get(id);
    if (
      !other ||
      other.completedAt.getTime() !== timing.completedAt.getTime() ||
      other.durationMs !== timing.durationMs
    ) {
      return false;
    }
  }
  return true;
}

// The tail walk is cached by array identity so a streamed delta, which only replaces the
// head, walks the head from the carried open turn. The returned Map keeps its identity
// while the head adds no completed turn, so memos keyed on it do not miss per tick.
const tailTurnTimingCache = new WeakMap<StreamItem[], TailTurnTiming>();

function getTailTurnTiming(tail: StreamItem[]): TailTurnTiming {
  const cached = tailTurnTimingCache.get(tail);
  if (cached) {
    return cached;
  }
  const completed = new Map<string, TurnTiming>();
  const openTurn = walkTurns(tail, EMPTY_OPEN_TURN, completed);
  const timing: TailTurnTiming = { completed, openTurn, lastHead: null };
  tailTurnTimingCache.set(tail, timing);
  return timing;
}

function createLayeredTurnTimingMap(
  base: ReadonlyMap<string, TurnTiming>,
  overlay: ReadonlyMap<string, TurnTiming>,
): ReadonlyMap<string, TurnTiming> {
  let addedNewCount = 0;
  for (const id of overlay.keys()) {
    if (!base.has(id)) {
      addedNewCount += 1;
    }
  }
  const totalSize = base.size + addedNewCount;

  const entries = function* (): Generator<[string, TurnTiming], undefined, unknown> {
    for (const entry of base.entries()) {
      const overridden = overlay.get(entry[0]);
      yield overridden !== undefined ? [entry[0], overridden] : entry;
    }
    for (const entry of overlay.entries()) {
      if (!base.has(entry[0])) {
        yield entry;
      }
    }
  };

  return {
    get size() {
      return totalSize;
    },
    get(key: string) {
      const value = overlay.get(key);
      return value !== undefined ? value : base.get(key);
    },
    has(key: string) {
      return overlay.has(key) || base.has(key);
    },
    forEach(callbackfn, thisArg) {
      for (const [key, value] of entries()) {
        callbackfn.call(thisArg, value, key, this);
      }
    },
    entries: () => entries() as unknown as MapIterator<[string, TurnTiming]>,
    keys() {
      return (function* () {
        for (const [key] of entries()) {
          yield key;
        }
      })() as unknown as MapIterator<string>;
    },
    values() {
      return (function* () {
        for (const [, value] of entries()) {
          yield value;
        }
      })() as unknown as MapIterator<TurnTiming>;
    },
    [Symbol.iterator]() {
      return entries() as unknown as MapIterator<[string, TurnTiming]>;
    },
  };
}

function resolveByItemId(
  tail: TailTurnTiming,
  additions: Map<string, TurnTiming>,
): ReadonlyMap<string, TurnTiming> {
  if (additions.size === 0) {
    return tail.completed;
  }
  if (tail.lastHead && areTimingsEqual(tail.lastHead.additions, additions)) {
    return tail.lastHead.byItemId;
  }
  const byItemId = createLayeredTurnTimingMap(tail.completed, additions);
  tail.lastHead = { additions, byItemId };
  return byItemId;
}

export function deriveStreamTurnTiming(params: {
  isTurnActive: boolean;
  activeTurnStartedAt: Date | null;
  tail: StreamItem[];
  head: StreamItem[];
}): StreamTurnTiming {
  const tail = getTailTurnTiming(params.tail);
  const additions = new Map<string, TurnTiming>();
  const openTurn = walkTurns(params.head, tail.openTurn, additions);
  if (!params.isTurnActive) {
    closeTurn(openTurn, additions);
  }
  return {
    byItemId: resolveByItemId(tail, additions),
    runningStartedAt: params.isTurnActive ? params.activeTurnStartedAt : null,
  };
}
