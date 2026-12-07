import { writeFile } from "node:fs/promises";
import { test as base, type BrowserContext, type TestInfo } from "@playwright/test";

interface Sample {
  event: string;
  target: string;
  dispatchMs: number;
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
    let frame = 0;
    function flush(timestamp: number | null) {
      cancelAnimationFrame(frame);
      frame = 0;
      const now = performance.now();
      for (const { start, sample } of pending) {
        sample.nextFrameMs = timestamp === null ? null : Math.max(0, now - start);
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
      pending.push({
        start: event.timeStamp,
        sample: {
          event: event.type,
          target: testId ? `testid:${testId}` : fallback,
          dispatchMs: Math.max(0, performance.now() - event.timeStamp),
          nextFrameMs: null,
        },
      });
      if (!frame) frame = requestAnimationFrame(flush);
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
    Reflect.set(window, "__paseoFlushUiActions", () => flush(null));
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
