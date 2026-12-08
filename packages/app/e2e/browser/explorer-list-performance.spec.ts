import { utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";

type MeasurementWindow = Window & { explorerPaint?: Promise<number> };
test.use({ video: "off" });

async function measurePaint(
  page: Page,
  trigger: Locator,
  triggerTestId: string,
  text: string,
  visible: boolean,
  selector = '[data-testid="file-explorer-tree-scroll"]',
  hover = false,
): Promise<number> {
  await trigger.evaluate(
    (element, target) => {
      (window as MeasurementWindow).explorerPaint = new Promise<number>((resolve, reject) => {
        const timeout = window.setTimeout(
          () =>
            reject(
              new Error(`Explorer did not update for ${target.triggerTestId}: ${target.text}`),
            ),
          10_000,
        );
        element.addEventListener(
          target.hover ? "pointerover" : "click",
          () => {
            const started = performance.now();
            const sample = () => {
              const root = document.querySelector(target.selector);
              if (
                root &&
                (target.hover
                  ? getComputedStyle(root).opacity === "1"
                  : root.textContent?.includes(target.text) === target.visible)
              ) {
                clearTimeout(timeout);
                requestAnimationFrame(() => resolve(performance.now() - started));
              } else if (performance.now() - started < 10_000) {
                requestAnimationFrame(sample);
              }
            };
            requestAnimationFrame(sample);
          },
          { capture: true, once: true },
        );
      });
    },
    { triggerTestId, selector, text, visible, hover },
  );
  if (hover) await trigger.hover();
  else await trigger.click();
  return page.evaluate(() => (window as MeasurementWindow).explorerPaint!);
}

test("measures file Explorer interaction paint with a large listing", async ({ page }) => {
  const count = Number(process.env.PASEO_EXPLORER_LIST_PERF_FILES ?? 0);
  test.skip(!count, "Set PASEO_EXPLORER_LIST_PERF_FILES to enable the large-list workload");
  expect(Number.isSafeInteger(count) && count >= 100).toBe(true);
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({
    repoPrefix: "explorer-list-perf-",
    repo: {
      files: [
        { path: "bench-folder/child.txt", content: "child" },
        { path: ".bench-hidden.txt", content: "hidden" },
        { path: "zzz-newest.txt", content: "newest" },
      ],
    },
  });
  try {
    for (let start = 0; start < count; start += 128) {
      await Promise.all(
        Array.from({ length: Math.min(128, count - start) }, (_, index) =>
          writeFile(
            path.join(
              workspace.workspaceDirectory,
              `file-${String(start + index).padStart(8, "0")}.txt`,
            ),
            "",
          ),
        ),
      );
    }
    await utimes(
      path.join(workspace.workspaceDirectory, "zzz-newest.txt"),
      new Date(),
      new Date("2030-01-01T00:00:00Z"),
    );
    await page.setViewportSize({ width: 1440, height: 1000 });
    await gotoWorkspace(page, workspace.workspaceId);
    await openFileExplorer(page);
    const tree = page.getByTestId("file-explorer-tree-scroll");
    const folder = tree.getByText("bench-folder", { exact: true });
    await expect(folder).toBeVisible();
    const row = folder.locator(
      "xpath=ancestor::*[starts-with(@data-testid, 'file-explorer-row-')][1]",
    );
    const id = await row.getAttribute("data-testid");
    expect(id).toBeTruthy();
    await folder.click();
    await expect(tree.getByText("child.txt", { exact: true })).toBeVisible();
    await folder.click();
    await expect(tree.getByText("child.txt", { exact: true })).toBeHidden();

    await page.mouse.move(5, 5);
    const hoverMs = await measurePaint(
      page,
      folder,
      id!,
      "",
      true,
      `[data-testid="${id}-name"]`,
      true,
    );
    const expandMs = await measurePaint(page, folder, id!, "child.txt", true);
    const collapseMs = await measurePaint(page, folder, id!, "child.txt", false);
    const sortMs = await measurePaint(
      page,
      page.getByTestId("files-sort-trigger"),
      "files-sort-trigger",
      "zzz-newest.txt",
      true,
    );
    const sort = page.getByTestId("files-sort-trigger");
    await expect(page.getByTestId("files-sort-label")).toHaveText("Modified");
    await sort.click();
    await sort.click();
    await expect(page.getByTestId("files-sort-label")).toHaveText("Name");
    const hiddenToggle = page.getByTestId("files-hidden-toggle");
    await expect(tree.getByText(".bench-hidden.txt", { exact: true })).toBeVisible();
    const hideMs = await measurePaint(
      page,
      hiddenToggle,
      "files-hidden-toggle",
      ".bench-hidden.txt",
      false,
    );
    const showMs = await measurePaint(
      page,
      hiddenToggle,
      "files-hidden-toggle",
      ".bench-hidden.txt",
      true,
    );
    await writeFile(path.join(workspace.workspaceDirectory, "000-refreshed.txt"), "new");
    const refreshMs = await measurePaint(
      page,
      page.getByTestId("files-refresh"),
      "files-refresh",
      "000-refreshed.txt",
      true,
    );
    await folder.click();
    await expect(tree.getByText("child.txt", { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const raw = localStorage.getItem("panel-state");
          if (!raw) return false;
          const envelope = JSON.parse(raw) as {
            state?: { expandedPathsByWorkspace?: Record<string, string[]> };
          };
          for (const paths of Object.values(envelope.state?.expandedPathsByWorkspace ?? {})) {
            if (paths.includes("bench-folder")) return true;
          }
          return false;
        }),
      )
      .toBe(true);
    await page.reload();
    await openFileExplorer(page);
    await expect(tree.getByText("child.txt", { exact: true })).toBeVisible();
    console.log(
      JSON.stringify({ count, hoverMs, expandMs, collapseMs, sortMs, hideMs, showMs, refreshMs }),
    );
  } finally {
    await page.close().catch(() => undefined);
    await workspace.cleanup();
  }
});
