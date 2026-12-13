import { useEffect, type RefObject } from "react";
import type { View } from "react-native";
import { isWeb } from "@/constants/platform";
import { useWindowExit } from "@/hooks/use-window-exit";
import { createHoverSafeZoneTracker, type RectLike } from "@/hooks/hover-safe-zone-tracker";

interface UseHoverSafeZoneParams {
  enabled: boolean;
  triggerRef: RefObject<View | null>;
  contentRef: RefObject<View | null>;
  onEnterSafeZone: () => void;
  onLeaveSafeZone: () => void;
}

function readRect(ref: RefObject<View | null>): RectLike | null {
  const node = ref.current as unknown as Element | null;
  return node ? node.getBoundingClientRect() : null;
}

export function useHoverSafeZone({
  enabled,
  triggerRef,
  contentRef,
  onEnterSafeZone,
  onLeaveSafeZone,
}: UseHoverSafeZoneParams): void {
  useWindowExit({ enabled: isWeb && enabled, onExit: onLeaveSafeZone });

  useEffect(() => {
    if (!isWeb || !enabled) return;

    const tracker = createHoverSafeZoneTracker({
      getTriggerRect: () => readRect(triggerRef),
      getContentRect: () => readRect(contentRef),
      onEnterSafeZone,
      onLeaveSafeZone,
    });

    let frame: number | undefined;
    let x = 0;
    let y = 0;
    function cancelPointerFrame() {
      if (frame === undefined) return;
      cancelAnimationFrame(frame);
      frame = undefined;
    }

    function handlePointerMove(event: PointerEvent) {
      x = event.clientX;
      y = event.clientY;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        tracker.pointerMoved(x, y);
      });
    }

    document.addEventListener("pointermove", handlePointerMove, { passive: true });
    return () => {
      cancelPointerFrame();
      document.removeEventListener("pointermove", handlePointerMove);
    };
  }, [enabled, triggerRef, contentRef, onEnterSafeZone, onLeaveSafeZone]);
}
