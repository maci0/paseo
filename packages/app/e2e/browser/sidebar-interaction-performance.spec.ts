import { appendFile, writeFile } from "node:fs/promises";
import type { CDPSession, Page, TestInfo } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo } from "../support/helpers/workspace";
import { getServerId } from "../support/helpers/server-id";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { ensureExplorerSidebar } from "../support/helpers/workspace-tabs";
import {
  WORKSPACE_LAYOUT_OVERFLOW_DATABASE,
  WORKSPACE_LAYOUT_OVERFLOW_MARKER,
  WORKSPACE_LAYOUT_OVERFLOW_STORE,
} from "../../src/storage/persist-overflow";

const enabled = process.env.PASEO_SIDEBAR_INTERACTION_PERF_E2E === "1";
const workload = Number(process.env.PASEO_SIDEBAR_INTERACTION_WORKSPACES ?? 24);
const chatCount = Number(process.env.PASEO_SIDEBAR_INTERACTION_CHATS ?? 8);
const statusGrouping = process.env.PASEO_SIDEBAR_INTERACTION_STATUS_GROUPING === "1";
const cachedLayouts = Number(process.env.PASEO_SIDEBAR_INTERACTION_CACHED_LAYOUTS ?? 0);
const localCachedLayouts = process.env.PASEO_SIDEBAR_INTERACTION_LOCAL_LAYOUTS === "1";
const samples = 12;

async function metrics(cdp: CDPSession) {
  return Object.fromEntries(
    (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]),
  );
}

async function measure(cdp: CDPSession, action: () => Promise<void>) {
  const before = await metrics(cdp);
  const start = performance.now();
  await action();
  const automationWallMs = performance.now() - start;
  const after = await metrics(cdp);
  const ms = (key: string) => ((after[key] ?? 0) - (before[key] ?? 0)) * 1000;
  return {
    taskMs: ms("TaskDuration"),
    scriptMs: ms("ScriptDuration"),
    layoutMs: ms("LayoutDuration"),
    styleMs: ms("RecalcStyleDuration"),
    automationWallMs,
    jsHeapBeforeBytes: before.JSHeapUsedSize,
    jsHeapAfterBytes: after.JSHeapUsedSize,
    domNodesAfter: after.Nodes,
    documentsAfter: after.Documents,
  };
}

async function observeActions(cdp: CDPSession, testInfo: TestInfo) {
  const collectCpuProfile = process.env.PASEO_SIDEBAR_INTERACTION_CPU_PROFILE === "1";
  const profiledAction = process.env.PASEO_SIDEBAR_INTERACTION_PROFILE_ACTION;
  if (collectCpuProfile || profiledAction) await cdp.send("Profiler.enable");
  if (collectCpuProfile && !profiledAction) {
    await cdp.send("Profiler.start");
  }
  const byAction: Record<string, Awaited<ReturnType<typeof measure>>[]> = {};
  const gcCheckpoints = process.env.PASEO_SIDEBAR_INTERACTION_GC_CHECKPOINTS === "1";
  async function recordGcCheckpoint(action: string) {
    const before = await metrics(cdp);
    await cdp.send("HeapProfiler.collectGarbage");
    const after = await metrics(cdp);
    await appendFile(
      testInfo.outputPath("interaction-memory-checkpoints.jsonl"),
      JSON.stringify({
        action,
        heapBeforeBytes: before.JSHeapUsedSize,
        heapAfterBytes: after.JSHeapUsedSize,
        nodesBefore: before.Nodes,
        nodesAfter: after.Nodes,
        documentsBefore: before.Documents,
        documentsAfter: after.Documents,
      }) + "\n",
    );
  }
  if (gcCheckpoints) await recordGcCheckpoint("ready");
  async function saveCpuProfile(name: string) {
    const { profile } = await cdp.send("Profiler.stop");
    const path = testInfo.outputPath(name);
    await writeFile(path, JSON.stringify(profile));
    await testInfo.attach(name, { path, contentType: "application/json" });
  }

  async function sample(action: string, operation: () => Promise<void>) {
    const results = (byAction[action] ??= []);
    const progress = testInfo.outputPath("interaction-progress.jsonl");
    await appendFile(progress, JSON.stringify({ action, sample: results.length + 1 }) + "\n");
    const capture = action === profiledAction;
    if (capture) await cdp.send("Profiler.start");
    const measurement = await measure(cdp, operation);
    results.push(measurement);
    await appendFile(
      progress,
      JSON.stringify({ action, sample: results.length, measurement }) + "\n",
    );
    if (capture) await saveCpuProfile(`${action}-${results.length}.cpuprofile`);
    if (
      gcCheckpoints &&
      results.length === 1 &&
      /^(explorer-resize-drag|workspace-switch|history-scroll|settings-back)$/.test(action)
    ) {
      await recordGcCheckpoint(action);
    }
  }

  function finish() {
    if (profiledAction) {
      expect(
        byAction[profiledAction]?.length ?? 0,
        `No samples for ${profiledAction}`,
      ).toBeGreaterThan(0);
    } else if (collectCpuProfile) {
      return saveCpuProfile("sidebar-interaction.cpuprofile");
    }
  }

  return { byAction, sample, finish };
}

async function point(page: Page, testId: string) {
  const row = page.getByTestId(testId).first();
  await expect(row).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  const bounds = await row.boundingBox();
  if (!bounds) throw new Error(`Cannot measure ${testId}`);
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

interface HistoryOpenTiming {
  cached: boolean;
  searchFieldMs: number | null;
  firstRowMs: number;
  mountedRows: number;
}

const HISTORY_ROW = '[role="button"][data-testid^="agent-row-"]';

async function trackHistoryOpen(page: Page) {
  await page.getByTestId("sidebar-sessions").evaluate((button, rowSelector) => {
    Reflect.deleteProperty(window, "__paseoHistoryOpen");
    button.addEventListener(
      "click",
      (event) => {
        const start = event.timeStamp;
        let searchFieldMs: number | null = null;
        const observer = new MutationObserver(() => {
          if (
            searchFieldMs === null &&
            document.querySelector('[data-testid="sessions-search-input"]')
          ) {
            searchFieldMs = performance.now() - start;
          }
          const row = document.querySelector(rowSelector);
          if (!row) return;
          observer.disconnect();
          Reflect.set(window, "__paseoHistoryOpen", {
            searchFieldMs,
            firstRowMs: performance.now() - start,
          });
        });
        observer.observe(document.body, { childList: true, subtree: true });
      },
      { capture: true, once: true },
    );
  }, HISTORY_ROW);
}

async function sampleHistoryNavigation(
  page: Page,
  sample: (action: string, operation: () => Promise<void>) => Promise<void>,
): Promise<HistoryOpenTiming[]> {
  const historyButton = page.getByTestId("sidebar-sessions");
  const chatRows = page.locator(HISTORY_ROW);
  const outcomes: HistoryOpenTiming[] = [];
  for (let index = 0; index < 4; index++) {
    const target = await point(page, "sidebar-sessions");
    await trackHistoryOpen(page);
    const cached = index > 0;
    await sample(cached ? "history-open-cached" : "history-open-first", async () => {
      await page.mouse.click(target.x, target.y);
      await expect(chatRows.first()).toBeVisible();
    });
    const outcome = await page.evaluate(
      () =>
        Reflect.get(window, "__paseoHistoryOpen") as
          | Omit<HistoryOpenTiming, "cached" | "mountedRows">
          | undefined,
    );
    if (!outcome) throw Error("History opened without an observed row insertion");
    // Measure the mounted render window after the list has filled its initial batches.
    await page.waitForTimeout(750);
    outcomes.push({ cached, ...outcome, mountedRows: await chatRows.count() });
    if (index === 3 && chatCount >= 100) {
      const firstRow = chatRows.first();
      const previousId = await firstRow.getAttribute("data-testid");
      const bounds = await firstRow.boundingBox();
      if (!bounds) throw Error("History row has no visible bounds");
      const scrollPoint = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      await page.mouse.move(scrollPoint.x, scrollPoint.y);
      await sample("history-scroll", async () => {
        await page.mouse.wheel(0, 1_000);
        await expect
          .poll(() =>
            page.evaluate(
              ({ x, y, selector, originalId }) => {
                const row = document.elementFromPoint(x, y)?.closest(selector);
                return Boolean(row && row.getAttribute("data-testid") !== originalId);
              },
              { ...scrollPoint, selector: HISTORY_ROW, originalId: previousId },
            ),
          )
          .toBe(true);
      });
    }
    await page.goBack({ waitUntil: "commit" });
    await expect(historyButton).toBeVisible();
    await expect(chatRows).toHaveCount(0);
  }
  return outcomes;
}

async function sampleSettingsNavigation(
  page: Page,
  sample: (action: string, operation: () => Promise<void>) => Promise<void>,
) {
  const content = page.getByText("Language", { exact: true }).first();
  for (let index = 0; index < 4; index++) {
    const target = await point(page, "sidebar-settings");
    await sample(index === 0 ? "settings-open-first" : "settings-open-repeat", async () => {
      await page.mouse.click(target.x, target.y);
      await expect(content).toBeVisible();
    });
    await sample("settings-back", async () => {
      await page.goBack({ waitUntil: "commit" });
      await expect(content).toHaveCount(0);
    });
  }
}

async function sampleProjectWorkspace(
  page: Page,
  sample: (action: string, operation: () => Promise<void>) => Promise<void>,
) {
  if (statusGrouping) return;
  const project = page
    .getByTestId(/^sidebar-project-row-/)
    .filter({ visible: true })
    .first();
  const projectTestId = await project.getAttribute("data-testid");
  expect(projectTestId).toBeTruthy();
  const actionTestId = projectTestId!.replace(
    "sidebar-project-row-",
    "sidebar-project-new-worktree-",
  );
  const action = page.getByTestId(actionTestId).filter({ visible: true }).first();
  const projectPoint = await point(page, projectTestId!);
  const outside = await point(page, "sidebar-sessions");
  for (let index = 0; index < 4; index++) {
    await page.mouse.move(outside.x, outside.y);
    await expect(action).toHaveCSS("opacity", "0");
    await sample("project-new-workspace-reveal", async () => {
      await page.mouse.move(projectPoint.x, projectPoint.y);
      await expect(action).toHaveCSS("opacity", "1");
    });
  }
  const target = await point(page, actionTestId);
  await sample("project-new-workspace-open", async () => {
    await page.mouse.click(target.x, target.y);
    await expect(page).toHaveURL(/\/new(?:\?.*)?$/);
    await expect(page.getByTestId("new-workspace-import-session")).toBeVisible();
  });
  await page.goBack({ waitUntil: "commit" });
  await expect(page).not.toHaveURL(/\/new(?:\?.*)?$/);
}

async function sampleNewChat(
  page: Page,
  sample: (action: string, operation: () => Promise<void>) => Promise<void>,
) {
  await page.getByTestId("workspace-new-tab-button").filter({ visible: true }).first().click();
  const target = await point(page, "workspace-new-tab-menu-agent");
  const selectedDraft = page.locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]');
  await sample("new-chat-open", async () => {
    await page.mouse.click(target.x, target.y);
    await expect(selectedDraft).toBeVisible();
    await expect(
      page.getByTestId("message-input-root").filter({ visible: true }).first(),
    ).toBeVisible();
  });
}

async function sampleGlobalNewWorkspace(
  page: Page,
  sample: (action: string, operation: () => Promise<void>) => Promise<void>,
) {
  const buttonId = "sidebar-global-new-workspace";
  const resultId = "new-workspace-project-picker-trigger";
  const outcomes: number[] = [];
  for (let index = 0; index < 4; index++) {
    const target = await point(page, buttonId);
    await expect(page.getByTestId(resultId)).toBeHidden();
    await page.getByTestId(buttonId).evaluate((button) => {
      Reflect.deleteProperty(window, "__paseoNewWorkspaceClick");
      button.addEventListener(
        "click",
        (event) => Reflect.set(window, "__paseoNewWorkspaceClick", event.timeStamp),
        { capture: true, once: true },
      );
    });
    await sample(
      index === 0 ? "global-new-workspace-first" : "global-new-workspace-repeat",
      async () => {
        await page.mouse.click(target.x, target.y);
        const visible = await page.waitForFunction((id) => {
          const start = Reflect.get(window, "__paseoNewWorkspaceClick");
          if (typeof start !== "number") return false;
          const result = document.querySelector(`[data-testid="${id}"]`);
          if (!result?.checkVisibility({ visibilityProperty: true })) return false;
          return { ms: performance.now() - start };
        }, resultId);
        const measurement = await visible.jsonValue();
        await visible.dispose();
        if (!measurement) throw new Error("The project trigger never became visible");
        outcomes.push(measurement.ms);
      },
    );
    await page.goBack({ waitUntil: "commit" });
    await expect(page.getByTestId(resultId)).toBeHidden();
  }
  return outcomes;
}

async function seedProfileWorkspace(
  client: Awaited<ReturnType<typeof connectSeedClient>>,
  index: number,
) {
  const repo = await createTempGitRepo(`sidebar-perf-${index}-`);
  try {
    const { workspace, error } = await client.createWorkspace({
      source: { kind: "directory", path: repo.path },
    });
    if (!workspace) throw new Error(error ?? `Failed to create workspace ${index}`);
    return {
      workspaceId: workspace.id,
      projectId: workspace.projectId,
      repoPath: repo.path,
      cleanup: repo.cleanup,
    };
  } catch (error) {
    await repo.cleanup();
    throw error;
  }
}

function readSavedLayoutMetric(page: Page, metric: { widthKey: string } | { prefix: string }) {
  return page.evaluate(
    async ({ filter, marker, database, store }) => {
      const key = "workspace-layout-state";
      let raw = localStorage.getItem(key);
      if (raw === marker) {
        raw = await new Promise<string | null>((resolve, reject) => {
          const open = indexedDB.open(database);
          open.addEventListener("error", () => reject(open.error));
          open.addEventListener("success", () => {
            const db = open.result;
            const transaction = db.transaction(store);
            const request = transaction.objectStore(store).get(key);
            request.addEventListener("success", () => resolve(request.result ?? null));
            request.addEventListener("error", () => reject(request.error));
            db.close();
          });
        });
      }
      const state = raw ? JSON.parse(raw).state : null;
      if ("widthKey" in filter)
        return state?.explorerSidebarWidthByWorkspace?.[filter.widthKey] ?? null;
      return Object.keys(state?.layoutByWorkspace ?? {}).filter((layoutKey) =>
        layoutKey.startsWith(filter.prefix),
      ).length;
    },
    {
      filter: metric,
      marker: WORKSPACE_LAYOUT_OVERFLOW_MARKER,
      database: WORKSPACE_LAYOUT_OVERFLOW_DATABASE,
      store: WORKSPACE_LAYOUT_OVERFLOW_STORE,
    },
  );
}

async function sampleExplorerResize(
  page: Page,
  workspaceKey: string,
  sample: Awaited<ReturnType<typeof observeActions>>["sample"],
) {
  if (process.env.PASEO_EXPLORER_RESIZE_SPLIT === "1") {
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    await runWorkspaceActionFromCommandCenter(page, "Split pane down");
    await expect(
      page.getByTestId("workspace-split-resize-handle").filter({ visible: true }),
    ).toHaveCount(2);
  }
  const explorer = await ensureExplorerSidebar(page);
  const separator = page
    .getByTestId("workspace-explorer-sidebar-resize-handle")
    .getByRole("separator");
  const steps = Number(process.env.PASEO_EXPLORER_RESIZE_STEPS ?? 12);
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error("Expected positive resize steps");
  const widths: number[] = [];
  for (const delta of [-60, 30, -30, 60]) {
    const before = await explorer.boundingBox();
    const bounds = await separator.boundingBox({ timeout: 10_000 });
    if (!before || !bounds) throw Error("Explorer resize handle is unavailable");
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await sample("explorer-resize-drag", async () => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + delta, y, { steps });
      await page.mouse.up();
    });
    await expect
      .poll(
        async () => {
          const persisted = await readSavedLayoutMetric(page, { widthKey: workspaceKey });
          const width = (await explorer.boundingBox())?.width;
          return {
            moved: width !== undefined && Math.abs(width - before.width) > 10,
            saved:
              width !== undefined &&
              typeof persisted === "number" &&
              Math.abs(persisted - width) < 2,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ moved: true, saved: true });
    widths.push((await explorer.boundingBox())!.width);
  }
  return widths;
}

async function sampleCachedLayoutRestore(page: Page, tabTestId: string, testInfo: TestInfo) {
  const layoutReloads = Number(process.env.PASEO_SIDEBAR_INTERACTION_LAYOUT_RELOADS ?? 3);
  if (!Number.isSafeInteger(layoutReloads) || layoutReloads < 1) {
    throw Error("Expected at least one cached layout reload");
  }
  await page.addInitScript((testId) => {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    if (navigation.type !== "reload") return;
    const selector = `[data-testid="${CSS.escape(testId)}"][aria-selected="true"]`;
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return;
      performance.mark("paseo-restored-chat-selection");
      observer.disconnect();
    });
    observer.observe(document, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-selected", "data-testid"],
    });
  }, tabTestId);
  const timings: number[] = [];
  for (let attempt = 0; attempt < layoutReloads; attempt++) {
    await page.reload({ waitUntil: "commit" });
    await page.waitForFunction(
      () => performance.getEntriesByName("paseo-restored-chat-selection").length,
      undefined,
      { timeout: 90_000 },
    );
    timings.push(
      await page.evaluate(
        () => performance.getEntriesByName("paseo-restored-chat-selection")[0]!.startTime,
      ),
    );
    await writeFile(testInfo.outputPath("cached-layout-reloads.json"), JSON.stringify(timings));
  }
  return timings;
}

async function sampleWorkspaceSwitcher(
  page: Page,
  sample: Awaited<ReturnType<typeof observeActions>>["sample"],
) {
  const switcher = page.getByTestId("workspace-switcher-hud");
  const beforeSwitcher = page.url();
  for (let index = 0; index < 5; index++) {
    await page.keyboard.down("Alt");
    try {
      await sample(
        index === 0 ? "workspace-switcher-first-open" : "workspace-switcher-reopen",
        async () => {
          await page.keyboard.press("Backquote");
          await expect(switcher).toBeVisible();
          await expect(switcher.getByRole("menuitem")).toHaveCount(5);
        },
      );
      await sample("workspace-switcher-cancel", async () => {
        await page.keyboard.press("Escape");
        await expect(switcher).toBeHidden();
      });
    } finally {
      await page.keyboard.up("Alt");
    }
    await expect(page).toHaveURL(beforeSwitcher);
  }
}

test("profile populated sidebar interactions", async ({ page }, testInfo) => {
  test.skip(!enabled, "Run with PASEO_SIDEBAR_INTERACTION_PERF_E2E=1");
  if (!Number.isSafeInteger(workload) || workload < 4)
    throw Error("Expected at least four workspaces");
  if (!Number.isSafeInteger(chatCount) || chatCount < 5)
    throw Error("Expected at least five chats");
  test.setTimeout(Math.max(180_000, workload * 1_000 + chatCount * 500));
  if (!Number.isSafeInteger(cachedLayouts) || cachedLayouts < 0) {
    throw Error("Expected a nonnegative saved layout count");
  }
  const client = await connectSeedClient();
  const workspaces: Awaited<ReturnType<typeof seedProfileWorkspace>>[] = [];
  try {
    const started = performance.now();
    for (let index = 0; index < workload; index++) {
      workspaces.push(await seedProfileWorkspace(client, index));
    }
    const seedWorkspacesMs = performance.now() - started;
    const workspace = workspaces.at(-1)!;
    const agents = [];
    for (let offset = 0; offset < chatCount; offset += 8) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(8, chatCount - offset) }, (_, index) =>
          client.createAgent({
            provider: "mock",
            modeId: "load-test",
            model: "ten-second-stream",
            cwd: workspace.repoPath,
            workspaceId: workspace.workspaceId,
            title: `Chat ${offset + index}`,
          }),
        ),
      );
      agents.push(...batch);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agents[0]!.id });
    const initialTabId = `workspace-tab-agent_${agents[0]!.id}`;
    const initialChat = page.getByTestId(initialTabId).first();
    await expect(initialChat).toHaveAttribute("aria-selected", "true", { timeout: 90_000 });
    const cachedLayoutPrefix = `${localCachedLayouts ? getServerId() : "srv_unconnected"}:wks_cached_`;
    let cachedLayoutRestoreMs: number[] = [];
    if (cachedLayouts > 0) {
      const layoutKey = `${getServerId()}:${workspace.workspaceId}`;
      await page.waitForFunction((key) => {
        const stored = localStorage.getItem("workspace-layout-state");
        return stored && Boolean(JSON.parse(stored).state.layoutByWorkspace[key]);
      }, layoutKey);
      await page.evaluate(
        ({ count, prefix }) => {
          const stored = localStorage.getItem("workspace-layout-state");
          if (!stored) throw new Error("Workspace layout was not persisted");
          const envelope = JSON.parse(stored);
          const layouts = envelope.state.layoutByWorkspace;
          // Keep the inactive layouts independent of the active chat workload.
          const layout = {
            focusedPaneId: "main",
            root: {
              kind: "pane",
              pane: {
                id: "main",
                tabIds: ["cached-new"],
                focusedTabId: "cached-new",
                tabs: [{ tabId: "cached-new", target: { kind: "new_tab" }, createdAt: 0 }],
              },
            },
          };
          for (let index = 0; index < count; index++) {
            layouts[`${prefix}${index}`] = layout;
          }
          localStorage.setItem("workspace-layout-state", JSON.stringify(envelope));
        },
        { count: cachedLayouts, prefix: cachedLayoutPrefix },
      );
      cachedLayoutRestoreMs = await sampleCachedLayoutRestore(page, initialTabId, testInfo);
    }
    const restoredChatTabs = await page
      .getByTestId("workspace-tabs-scroll")
      .getByTestId(/^workspace-tab-agent_/)
      .count();
    const rowPrefix = `sidebar-workspace-row-${getServerId()}:`;
    const rows = page.getByTestId(new RegExp(`^${rowPrefix}`));
    await expect(rows.first()).toBeVisible({ timeout: 90_000 });
    if (statusGrouping) {
      await selectSidebarStatusGrouping(page);
      await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible();
    }
    const targets = await rows.evaluateAll((nodes) =>
      nodes.flatMap((node) => {
        const bounds = node.getBoundingClientRect();
        if (bounds.top < 0 || bounds.bottom > innerHeight || bounds.height === 0) return [];
        const x = bounds.x + Math.min(60, bounds.width / 2);
        const y = bounds.y + bounds.height / 2;
        if (!node.contains(document.elementFromPoint(x, y))) return [];
        return [{ x, y, id: node.getAttribute("data-testid")! }];
      }),
    );
    expect(targets.length).toBeGreaterThanOrEqual(4);
    await expect(page.getByTestId(`workspace-tab-agent_${agents[0]!.id}`).first()).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const { byAction, sample, finish } = await observeActions(cdp, testInfo);

    for (let index = 0; index < samples; index++) {
      const target = targets[index % targets.length]!;
      await sample("workspace-pointer-enter", async () => {
        await page.mouse.move(target.x, target.y);
      });
    }

    const chatTargets = await Promise.all(
      agents.slice(0, 4).map((agent) => point(page, `workspace-tab-agent_${agent.id}`)),
    );
    for (let index = 0; index < samples; index++) {
      const target = chatTargets[index % chatTargets.length]!;
      await sample("chat-pointer-enter", async () => {
        await page.mouse.move(target.x, target.y);
      });
    }

    const chatPoint = chatTargets[0]!;
    await page.mouse.move(chatPoint.x, chatPoint.y);
    const closePoint = await point(page, `workspace-agent-close-${agents[0]!.id}`);
    for (let index = 0; index < samples; index++) {
      await sample("chat-close-pointer-enter", async () => {
        await page.mouse.move(closePoint.x, closePoint.y);
      });
      await sample("chat-close-pointer-leave", async () => {
        await page.mouse.move(chatPoint.x, chatPoint.y);
      });
    }

    const workspacePoint = targets[0]!;
    const key = workspacePoint.id.slice("sidebar-workspace-row-".length);
    for (let index = 0; index < 4; index++) {
      await sample("workspace-menu-open", async () => {
        await page.mouse.click(workspacePoint.x, workspacePoint.y, { button: "right" });
        await expect(page.getByTestId(`sidebar-workspace-context-menu-${key}`)).toBeVisible();
      });
      await sample("workspace-menu-close", async () => {
        await page.keyboard.press("Escape");
        await expect(page.getByTestId(`sidebar-workspace-context-menu-${key}`)).toBeHidden();
      });
    }

    for (const agent of agents.slice(1, 5)) {
      const target = await point(page, `workspace-tab-agent_${agent.id}`);
      await sample("chat-switch", async () => {
        await page.mouse.click(target.x, target.y);
        await expect(page.getByTestId(`workspace-tab-agent_${agent.id}`).first()).toHaveAttribute(
          "aria-selected",
          "true",
        );
      });
    }

    const explorerResizeWidths = await sampleExplorerResize(
      page,
      `${getServerId()}:${workspace.workspaceId}`,
      sample,
    );

    for (const row of targets.slice(0, 4)) {
      const target = await point(page, row.id);
      const workspaceId = row.id.slice(rowPrefix.length);
      await sample("workspace-switch", async () => {
        await page.mouse.click(target.x, target.y);
        await expect(page).toHaveURL(new RegExp(workspaceId));
      });
    }

    await sampleWorkspaceSwitcher(page, sample);
    const historyOpenTimings = await sampleHistoryNavigation(page, sample);
    await sampleSettingsNavigation(page, sample);
    const globalNewWorkspaceVisibleMs = await sampleGlobalNewWorkspace(page, sample);
    await sampleProjectWorkspace(page, sample);
    await sampleNewChat(page, sample);

    await finish();

    if (cachedLayouts > 0) {
      const retained = await readSavedLayoutMetric(page, { prefix: cachedLayoutPrefix });
      expect(retained).toBe(cachedLayouts);
    }

    const data = JSON.stringify(
      {
        workspaces: workload,
        chats: chatCount,
        seedWorkspacesMs,
        cachedLayouts,
        localCachedLayouts,
        cachedLayoutRestoreMs,
        restoredChatTabs,
        grouping: statusGrouping ? "status" : "project",
        visibleRows: targets.length,
        byAction,
        historyOpenTimings,
        explorerResizeWidths,
        globalNewWorkspaceVisibleMs,
      },
      null,
      2,
    );
    console.log(data);
    await testInfo.attach("sidebar-interaction-measurements.json", {
      body: data,
      contentType: "application/json",
    });
  } finally {
    await Promise.allSettled(workspaces.map(({ projectId }) => client.removeProject(projectId)));
    await client.close().catch(() => undefined);
    await Promise.allSettled(workspaces.map((workspace) => workspace.cleanup()));
  }
});
