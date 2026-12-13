import { writeFile } from "node:fs/promises";
import { test as base, type BrowserContext, type TestInfo } from "@playwright/test";

interface Sample {
  event: string;
  target: string;
  dispatchMs: number | null;
  nextFrameMs: number | null;
}

const binding = "__paseoReportUiActions";

async function measureUiActions(context: BrowserContext, testInfo: TestInfo) {
  const samples: Sample[] = [];
  await context.exposeBinding(binding, (_source, batch: Sample[]) => {
    for (const sample of batch) samples.push(sample);
  });
  await context.addInitScript((reportName) => {
    const report = Reflect.get(window, reportName) as (batch: Sample[]) => Promise<void>;
    const pending: Array<{ start: number; sample: Sample }> = [];
    const recorded: Sample[] = [];
    // Playwright may replace the page clock before or after this script runs.
    const realClock = performance instanceof Performance;
    const now = performance.now.bind(performance);
    const eventTime = Object.getOwnPropertyDescriptor(Event.prototype, "timeStamp")!.get!;
    const requestFrame = realClock ? requestAnimationFrame.bind(window) : undefined;
    const cancelFrame = cancelAnimationFrame.bind(window);
    const setTimer = setTimeout.bind(window);
    const clearTimer = clearTimeout.bind(window);
    let frame = 0;
    function flush(timestamp: number | null) {
      if (frame) cancelFrame(frame);
      frame = 0;
      const time = now();
      for (const { start, sample } of pending) {
        sample.nextFrameMs = timestamp === null ? null : Math.max(0, time - start);
        recorded.push(sample);
      }
      pending.length = 0;
      if (recorded.length && (timestamp === null || recorded.length >= 128)) {
        return report(recorded.splice(0));
      }
    }

    function capture(event: Event) {
      if (!event.isTrusted || document.visibilityState !== "visible") return;
      const origin = event.composedPath().find((node): node is Element => node instanceof Element);
      const control = origin?.closest(
        "[data-testid], button, a, input, textarea, select, [role], [contenteditable]",
      );
      const target = control ?? origin;
      const testId = origin?.closest("[data-testid]")?.getAttribute("data-testid");
      const role = target?.getAttribute("role");
      const fallback = role ? `role:${role}` : (target?.localName ?? "document");
      const start = realClock ? (eventTime.call(event) as number) : null;
      const sample: Sample = {
        event: event.type,
        target: testId ? `testid:${testId}` : fallback,
        dispatchMs: start === null ? null : Math.max(0, now() - start),
        nextFrameMs: null,
      };
      if (!requestFrame || start === null) {
        recorded.push(sample);
        if (recorded.length >= 128) void report(recorded.splice(0));
        return;
      }
      pending.push({ start, sample });
      if (!frame) frame = requestFrame(flush);
    }

    for (const event of [
      "touchstart",
      "touchmove",
      "touchend",
      "touchcancel",
      "pointerover",
      "pointerout",
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
      "click",
      "dblclick",
      "auxclick",
      "contextmenu",
      "keydown",
      "keyup",
      "beforeinput",
      "input",
      "change",
      "submit",
      "focusin",
      "focusout",
      "wheel",
      "scroll",
      "dragstart",
      "dragover",
      "drop",
      "dragend",
      "copy",
      "cut",
      "paste",
      "compositionstart",
      "compositionend",
    ]) {
      window.addEventListener(event, capture, { capture: true, passive: true });
    }
    window.addEventListener("pagehide", () => flush(null));
    Reflect.set(window, "__paseoFlushUiActions", async () => {
      if (pending.length && requestFrame && document.visibilityState === "visible") {
        await new Promise<void>((resolve) => {
          // Hidden or throttled frames may not paint before teardown.
          const timeout = setTimer(resolve, 100);
          requestFrame(() => {
            clearTimer(timeout);
            resolve();
          });
        });
      }
      return flush(null);
    });
  }, binding);

  return async () => {
    await Promise.allSettled(
      context
        .pages()
        .flatMap((page) =>
          page
            .frames()
            .map((frame) => frame.evaluate(() => Reflect.get(window, "__paseoFlushUiActions")?.())),
        ),
    );
    const path = testInfo.outputPath("ui-action-timing.json");
    await writeFile(
      path,
      JSON.stringify({ test: testInfo.titlePath, status: testInfo.status, samples }),
    );
    await testInfo.attach("ui-action-timing", { contentType: "application/json", path });
  };
}

export const timingTest = base.extend<{ uiActionTiming: void }>({
  uiActionTiming: [
    async ({ context }, provide, testInfo) => {
      const finish =
        process.env.PASEO_UI_ACTION_TIMING === "1"
          ? await measureUiActions(context, testInfo)
          : undefined;
      try {
        await provide();
      } finally {
        await finish?.();
      }
    },
    { auto: true },
  ],
});
