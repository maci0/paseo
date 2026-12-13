import React, { useCallback, useLayoutEffect, useState, type RefObject } from "react";
import { OverlayScrollbar, type OverlayScrollbarMetrics } from "./overlay-scrollbar";

export function DomOverlayScrollbar({
  scrollContainerRef,
  onUserScrollUp,
}: {
  scrollContainerRef: RefObject<HTMLElement | null>;
  onUserScrollUp: () => void;
}) {
  const [metrics, setMetrics] = useState<OverlayScrollbarMetrics>({
    offset: 0,
    viewportSize: 0,
    contentSize: 0,
  });
  useLayoutEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;
    let frame: number | null = null;
    const scheduleMetrics = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const offset = Math.max(0, scrollContainer.scrollTop);
        const viewportSize = Math.max(0, scrollContainer.clientHeight);
        const contentSize = Math.max(0, scrollContainer.scrollHeight);
        setMetrics((previous) =>
          previous.offset === offset &&
          previous.viewportSize === viewportSize &&
          previous.contentSize === contentSize
            ? previous
            : { offset, viewportSize, contentSize },
        );
      });
    };
    scheduleMetrics();
    scrollContainer.addEventListener("scroll", scheduleMetrics, { passive: true });
    const observer = new ResizeObserver(scheduleMetrics);
    observer.observe(scrollContainer);
    const content = scrollContainer.firstElementChild;
    if (content) observer.observe(content);
    return () => {
      scrollContainer.removeEventListener("scroll", scheduleMetrics);
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollContainerRef]);

  const scrollToOffset = useCallback(
    (offset: number) => {
      const scrollContainer = scrollContainerRef.current;
      if (scrollContainer) scrollContainer.scrollTop = offset;
    },
    [scrollContainerRef],
  );

  return (
    <OverlayScrollbar
      metrics={metrics}
      onScrollToOffset={scrollToOffset}
      onUserScrollUp={onUserScrollUp}
    />
  );
}
