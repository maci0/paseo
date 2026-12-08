import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { ScrollView } from "react-native";
import {
  resolveWorkspaceTabsScrollElement,
  resolveWorkspaceTabsWheelScroll,
} from "./workspace-tabs-wheel-scroll-core";

/** Scroll the overflowing strip on tab selection or a vertical mouse wheel. */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
): RefObject<ScrollView | null> {
  const scrollRef = useRef<ScrollView>(null);

  useLayoutEffect(() => {
    if (!enabled || activeTabKey === null) {
      return;
    }
    // Give the selected tab and its content a chance to paint before measuring the strip.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const strip = resolveWorkspaceTabsScrollElement(scrollRef.current);
        if (!(strip instanceof HTMLElement)) {
          return;
        }
        const tab = strip.querySelector('[aria-selected="true"]');
        if (!tab) {
          return;
        }

        // Only move the strip, even when it sits inside another scroll container.
        const left = strip.getBoundingClientRect().left + strip.clientLeft;
        const right = left + strip.clientWidth;
        const tabBounds = tab.getBoundingClientRect();
        if (tabBounds.left < left) {
          strip.scrollLeft += tabBounds.left - left;
        } else if (tabBounds.right > right) {
          strip.scrollLeft += tabBounds.right - right;
        }
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled, activeTabKey]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const node = resolveWorkspaceTabsScrollElement(scrollRef.current);
    if (!node) {
      return;
    }
    const handleWheel = (event: unknown) => {
      const wheelEvent = event as WheelEvent;
      const result = resolveWorkspaceTabsWheelScroll({
        scrollLeft: node.scrollLeft,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        deltaX: wheelEvent.deltaX,
        deltaY: wheelEvent.deltaY,
        deltaMode: wheelEvent.deltaMode,
        shiftKey: wheelEvent.shiftKey,
        ctrlKey: wheelEvent.ctrlKey,
      });
      if (!result.handled) {
        return;
      }
      node.scrollLeft = result.scrollLeft;
      wheelEvent.preventDefault();
    };

    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => node.removeEventListener("wheel", handleWheel);
  }, [enabled]);

  return scrollRef;
}
