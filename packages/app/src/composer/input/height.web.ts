import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { ComposerHeightResult } from "./height.types";

interface ComposerHeightArgs {
  getText: () => string;
  textareaRef: RefObject<HTMLElement | null>;
  minHeight: number;
  maxHeight: number;
  onRenderedLinesChange?: (lines: number) => void;
  presentationKey?: boolean;
}

const COPIED_STYLES = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "whiteSpace",
  "wordWrap",
  "overflowWrap",
  "wordBreak",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
] as const;

function prefixThroughHardLines(text: string, lines: number): string {
  let lineEnd = -1;
  for (let line = 0; line < lines; line += 1) {
    lineEnd = text.indexOf("\n", lineEnd + 1);
    if (lineEnd === -1) return text;
  }
  return text.slice(0, lineEnd + 1);
}

function createMeasurementMirror(): HTMLTextAreaElement {
  const mirror = document.createElement("textarea");
  mirror.setAttribute("aria-hidden", "true");
  mirror.setAttribute("tabindex", "-1");
  mirror.readOnly = true;
  mirror.rows = 1;
  Object.assign(mirror.style, {
    position: "absolute",
    top: "0",
    left: "0",
    visibility: "hidden",
    pointerEvents: "none",
    overflow: "hidden",
    border: "0",
    margin: "0",
    resize: "none",
    zIndex: "-1",
    boxSizing: "border-box",
  });
  document.body.appendChild(mirror);
  return mirror;
}

export function useComposerHeight({
  getText,
  textareaRef,
  minHeight,
  maxHeight,
  onRenderedLinesChange,
  presentationKey,
}: ComposerHeightArgs): ComposerHeightResult {
  const [height, setHeight] = useState(minHeight);
  const heightRef = useRef(minHeight);
  const measurementRef = useRef({ height: minHeight, complete: true });
  const paramsRef = useRef({ getText, minHeight, maxHeight, onRenderedLinesChange });
  paramsRef.current = { getText, minHeight, maxHeight, onRenderedLinesChange };
  const mirrorRef = useRef<HTMLTextAreaElement | null>(null);

  const setBoundedHeight = useCallback((nextHeight: number) => {
    const { minHeight: currentMin, maxHeight: currentMax } = paramsRef.current;
    const bounded = Math.max(currentMin, Math.min(currentMax, nextHeight));
    if (Math.abs(heightRef.current - bounded) < 1) return;
    heightRef.current = bounded;
    setHeight(bounded);
  }, []);

  const measure = useCallback(
    (text: string) => {
      const source = textareaRef.current;
      if (!source || typeof window === "undefined") return;

      const computedStyle = window.getComputedStyle(source);
      const padding =
        parseFloat(computedStyle.paddingTop) + parseFloat(computedStyle.paddingBottom);
      const lineHeight = parseFloat(computedStyle.lineHeight);
      const {
        minHeight: currentMin,
        maxHeight: currentMax,
        onRenderedLinesChange: reportLines,
      } = paramsRef.current;
      // An empty textarea needs one line. When it fits the minimum, skip mirror layout.
      if (text === "" && lineHeight > 0 && Math.ceil(lineHeight + padding) <= currentMin) {
        measurementRef.current = { height: currentMin, complete: true };
        reportLines?.(1);
        setBoundedHeight(currentMin);
        return;
      }

      const sourceWidth = source.clientWidth;
      if (sourceWidth <= 0) return;
      const mirror = (mirrorRef.current ??= createMeasurementMirror());
      for (const property of COPIED_STYLES) {
        mirror.style[property] = computedStyle[property];
      }
      mirror.style.width = `${sourceWidth}px`;
      // Complete hard lines can prove the height cap and the three-line fullscreen threshold.
      // Keep measuring the whole draft when the prefix cannot prove both.
      const measuredText =
        Number.isFinite(currentMax) && lineHeight > 0
          ? prefixThroughHardLines(
              text,
              Math.max(3, Math.ceil((currentMax - padding) / lineHeight)),
            )
          : text;
      mirror.value = measuredText.endsWith("\n") ? `${measuredText} ` : measuredText;
      let scrollHeight = mirror.scrollHeight;
      let complete = measuredText === text;
      if (!complete && scrollHeight < currentMax) {
        mirror.value = text.endsWith("\n") ? `${text} ` : text;
        scrollHeight = mirror.scrollHeight;
        complete = true;
      }
      measurementRef.current = { height: scrollHeight, complete };
      if (lineHeight > 0) {
        reportLines?.(Math.round((scrollHeight - padding) / lineHeight));
      }
      setBoundedHeight(scrollHeight);
    },
    [setBoundedHeight, textareaRef],
  );

  useEffect(
    () => () => {
      mirrorRef.current?.remove();
      mirrorRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    measure(getText());
  }, [getText, measure, presentationKey]);

  useLayoutEffect(() => {
    const measurement = measurementRef.current;
    // A truncated measurement is a lower bound on the draft height.
    if (measurement.complete || maxHeight <= measurement.height) {
      setBoundedHeight(measurement.height);
    } else {
      measure(paramsRef.current.getText());
    }
  }, [maxHeight, minHeight, measure, setBoundedHeight]);

  useEffect(() => {
    const source = textareaRef.current;
    if (!source || typeof ResizeObserver === "undefined") return;
    let previousWidth: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      // Hint padding changes the width text wraps at even when clientWidth stays fixed.
      const nextWidth = entry.contentRect.width;
      if (nextWidth === previousWidth) return;
      previousWidth = nextWidth;
      measure(paramsRef.current.getText());
    });
    observer.observe(source);
    return () => observer.disconnect();
  }, [measure, textareaRef, presentationKey]);

  const onTextChange = useCallback(
    (_previousText: string, nextText: string) => measure(nextText),
    [measure],
  );
  const reset = useCallback(() => {
    measurementRef.current = { height: minHeight, complete: true };
    setBoundedHeight(minHeight);
  }, [minHeight, setBoundedHeight]);
  // The mirror already clamps the textarea. Only its effective height changes the CSS rule.
  const visibleHeight = Math.min(height, maxHeight);
  const style = useMemo(() => ({ height: visibleHeight, minHeight }), [visibleHeight, minHeight]);

  return {
    mode: "measured",
    style,
    scrollEnabled: height >= maxHeight,
    onTextChange,
    reset,
  };
}
