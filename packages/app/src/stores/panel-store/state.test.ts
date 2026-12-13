import { IDBFactory } from "fake-indexeddb";
import { createBrowserPanelBackingStorage } from "./browser-persistence";
import { PanelPathCatalog } from "./path-catalog";
import { subscribeMobilePanelSelection } from "@/mobile-panels/selection";
import { workspaceRef } from "@/workspace/ref";
import { beforeEach, describe, expect, it } from "vitest";
import { selectExpandedPathsForWorkspace, usePanelStore } from ".";
import {
  createBucketedPanelPersistenceSchemas,
  createPanelPersistenceSchemas,
  createPanelSerializer,
  createPanelWriteSchema,
  DEFAULT_TREE_RAIL_WIDTH,
  migratePanelState,
  selectIsAgentListOpen,
  selectIsCompactFileExplorerOpen,
  setMobilePanelTarget,
  type PanelCoreState,
} from "./state";

function makePanelState(overrides: Partial<PanelCoreState> = {}): PanelCoreState {
  return {
    mobilePanel: { target: "agent", revision: 0 },
    desktop: {
      agentListOpen: false,
      focusModeEnabled: false,
    },
    ...overrides,
  };
}

it("reuses validated panel paths and checks replacement arrays", () => {
  const schema = createPanelWriteSchema();
  const paths = ["src"];
  const catalog = { workspace: paths };
  const original = schema.parse({ expandedPathsByWorkspace: catalog });
  const resized = schema.parse({ expandedPathsByWorkspace: catalog, sidebarWidth: 400 });
  expect(resized.expandedPathsByWorkspace).toBe(original.expandedPathsByWorkspace);
  const changed = schema.parse({ expandedPathsByWorkspace: { ...catalog, other: ["docs"] } });
  expect(changed.expandedPathsByWorkspace?.workspace).toBe(
    original.expandedPathsByWorkspace?.workspace,
  );
  expect(
    schema.safeParse({ expandedPathsByWorkspace: { ...catalog, workspace: [1] } }).success,
  ).toBe(false);
});

it("reuses validated path catalogs after reading storage", () => {
  const { readSchema, writeSchema } = createPanelPersistenceSchemas();
  const read = readSchema.parse({ expandedPathsByWorkspace: { workspace: ["src"] } });
  const updated = writeSchema.parse({ ...read, sidebarWidth: 420 });
  expect(updated.expandedPathsByWorkspace).toBe(read.expandedPathsByWorkspace);
  expect(readSchema.safeParse({ expandedPathsByWorkspace: { workspace: [1] } }).success).toBe(
    false,
  );
});

it("preserves the JSON envelope when cached panel paths are reused or replaced", () => {
  const serialize = createPanelSerializer();
  const expandedPathsByWorkspace = { 'workspace"': ["src\nnext"] };
  const collapsedFilePathsByWorkspace = { other: ["\\"] };
  for (const value of [
    { state: {} },
    { state: { expandedPathsByWorkspace }, version: 0 },
    { state: { expandedPathsByWorkspace, collapsedFilePathsByWorkspace, sidebarWidth: 400 } },
    { state: { expandedPathsByWorkspace: {}, collapsedFilePathsByWorkspace }, version: 17 },
  ]) {
    expect(JSON.parse(serialize(value))).toEqual(value);
  }
});

it("round-trips changed path buckets without mutating earlier snapshots", () => {
  const restored = PanelPathCatalog.fromRecord({ workspace: ["src"], other: ["docs"] });
  const changed = restored.set("workspace", ["lib"]).set("__proto__", ["special"]);
  expect(changed.get("other")).toBe(restored.get("other"));
  expect(restored.get("workspace")).toEqual(["src"]);
  expect(JSON.parse(changed.encode()!)).toEqual({ workspace: ["lib"], other: ["docs"] });
  expect(JSON.parse(restored.encode()!)).toEqual({ workspace: ["src"], other: ["docs"] });
});

it("rejects invalid paths while importing browser fragments", async () => {
  expect(await PanelPathCatalog.fromFragments(['"first":["src"]', '"second":[1]'])).toBeNull();
  expect(await PanelPathCatalog.fromFragments(['"incomplete":'])).toBeNull();
  const restored = await PanelPathCatalog.fromFragments(['"first":["src"]', '"second":["docs"]']);
  expect(restored?.get("first")).toEqual(["src"]);
  expect(restored?.get("second")).toEqual(["docs"]);
});

it("opens only the requested encoded panel path group and preserves other groups on edit", () => {
  const original = PanelPathCatalog.fromRecord({ workspace: ["src"], other: ["docs"] });
  const fragments = new Map(
    [...original.fragments()!].flatMap(([id, part]) =>
      part === undefined ? [] : [[id, part] as const],
    ),
  );
  expect(fragments.size).toBe(2);
  const catalog = PanelPathCatalog.fromEncodedGroups(fragments);
  expect(catalog.get("workspace")).toEqual(["src"]);
  const changed = catalog.set("workspace", ["lib"]);
  expect(changed.get("other")).toEqual(["docs"]);
  expect(catalog.get("workspace")).toEqual(["src"]);
  expect(JSON.parse(changed.encode()!)).toEqual({ workspace: ["lib"], other: ["docs"] });

  const invalid = [...fragments].find(([, fragment]) => fragment.includes('"workspace"'))!;
  const damaged = PanelPathCatalog.fromEncodedGroups(
    new Map(fragments).set(invalid[0], '"workspace":[1]'),
  );
  expect(damaged.get("workspace")).toBeUndefined();
  expect(damaged.get("other")).toEqual(["docs"]);
});

it("reads and replaces one encoded workspace while respecting escaped JSON", () => {
  const key = 'workspace"\\';
  const fake = 'path with ],"' + key + '":["fake"]';
  const original = { first: [fake], [key]: ["actual]", '"quoted"', "\\"], last: ["tail"] };
  const [id] = PanelPathCatalog.fromRecord({ [key]: [] })
    .fragments()!
    .keys();
  const fragment = JSON.stringify(original).slice(1, -1);
  const catalog = PanelPathCatalog.fromEncodedGroups(new Map([[id, fragment]]));
  expect(catalog.get(key)).toEqual(original[key]);
  expect(catalog.get(key)).toBe(catalog.get(key));
  const updated = catalog.set(key, ["next"]);
  expect(JSON.parse(updated.encode()!)).toEqual({ ...original, [key]: ["next"] });
  expect(catalog.get(key)).toEqual(original[key]);
});

it("restores a fragmented browser panel snapshot into path catalogs", async () => {
  const indexed = new IDBFactory();
  const values = new Map<string, string>();
  const local = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  } as Storage;
  const first = createBrowserPanelBackingStorage(() => local, indexed);
  const second = createBrowserPanelBackingStorage(() => local, indexed);
  const largePath = "a".repeat(1_000_000);
  const expandedPathsByWorkspace = PanelPathCatalog.fromRecord({
    first: [largePath],
    second: [largePath],
    third: ["docs"],
  });
  await first.write("panel", {
    version: 17,
    state: { expandedPathsByWorkspace, sidebarWidth: 420 },
  });
  expect(first.hasParts("panel")).toBe(true);
  const { readSchema } = createBucketedPanelPersistenceSchemas();
  const restored = (await second.read("panel")) as { state: unknown; version: number };
  expect(restored.version).toBe(17);
  const state = readSchema.parse(restored.state);
  expect(state.sidebarWidth).toBe(420);
  expect(state.expandedPathsByWorkspace).toBeInstanceOf(PanelPathCatalog);
  await (state.expandedPathsByWorkspace as PanelPathCatalog).load("third");
  expect((state.expandedPathsByWorkspace as PanelPathCatalog).get("third")).toEqual(["docs"]);
  await first.removeItem("panel");
});

it("validates bucketed writes and keeps the legacy flat JSON shape", () => {
  const { readSchema, writeSchema } = createBucketedPanelPersistenceSchemas();
  const serialize = createPanelSerializer();
  const paths = PanelPathCatalog.fromRecord({ workspace: ["src"], other: ["docs"] });
  const expandedPathsByWorkspace = paths.set("workspace", ["lib"]);
  const state = writeSchema.parse({ expandedPathsByWorkspace, sidebarWidth: 420 });
  expect(readSchema.parse(JSON.parse(serialize({ state, version: 17 })).state)).toEqual({
    sidebarWidth: 420,
    expandedPathsByWorkspace: { workspace: ["lib"], other: ["docs"] },
  });
  const invalid = expandedPathsByWorkspace.set("workspace", [1] as unknown as string[]);
  expect(writeSchema.safeParse({ expandedPathsByWorkspace: invalid }).success).toBe(false);
});

it("skips repeated workspace paths while saving real changes", () => {
  const panels = usePanelStore.getState();
  const workspace = workspaceRef("repeat-host", "repeat-path-fixture");
  panels.setExpandedPathsForWorkspace(workspace, [".", "src"]);
  panels.setDiffCollapsedFoldersForWorkspace(workspace.key, ["src"]);
  panels.setCollapsedFilePathsForWorkspace(workspace.key, ["file"]);
  const saved = usePanelStore.getState();
  panels.setExpandedPathsForWorkspace(workspace, (paths) => [...paths]);
  panels.setDiffCollapsedFoldersForWorkspace(workspace.key, ["src"]);
  panels.setCollapsedFilePathsForWorkspace(workspace.key, ["file"]);
  expect(usePanelStore.getState()).toBe(saved);
  panels.setExpandedPathsForWorkspace(workspace, ["."]);
  expect(usePanelStore.getState().expandedPathsByWorkspace.get(workspace.key)).toEqual(["."]);
});

it("drops the legacy expanded-paths key even when the paths are unchanged", () => {
  const workspace = workspaceRef("repeat-host", "legacy-path-fixture");
  const legacyKey = `workspace:${workspace.workspaceId}`;
  usePanelStore.setState({
    expandedPathsByWorkspace: PanelPathCatalog.fromRecord({
      [workspace.key]: ["."],
      [legacyKey]: ["src"],
    }),
  });
  usePanelStore.getState().setExpandedPathsForWorkspace(workspace, ["."]);
  expect(usePanelStore.getState().expandedPathsByWorkspace.get(workspace.key)).toEqual(["."]);
  expect(usePanelStore.getState().expandedPathsByWorkspace.get(legacyKey)).toBeUndefined();
});

describe("panel-store migration", () => {
  it("defaults hidden-file visibility to showing hidden files", () => {
    const state = migratePanelState({}, 10);

    expect(state.explorerShowHiddenFiles).toBe(true);
  });

  it("initializes diffCollapsedFoldersByWorkspace for pre-v12 state", () => {
    const state = migratePanelState({}, 11);

    expect(state.diffCollapsedFoldersByWorkspace).toEqual({});
  });

  it("preserves an existing diffCollapsedFoldersByWorkspace map", () => {
    const state = migratePanelState({ diffCollapsedFoldersByWorkspace: { ws: ["src/app"] } }, 12);

    expect(state.diffCollapsedFoldersByWorkspace).toEqual({ ws: ["src/app"] });
  });

  it("initializes and preserves collapsed diff file paths by workspace", () => {
    expect(migratePanelState({}, 14).collapsedFilePathsByWorkspace).toEqual({});
    expect(
      migratePanelState({ collapsedFilePathsByWorkspace: { ws: ["src/app.ts"] } }, 14)
        .collapsedFilePathsByWorkspace,
    ).toEqual({ ws: ["src/app.ts"] });
  });

  it("drops the retired per-file diff expansion state", () => {
    const state = migratePanelState({ diffExpandedPathsByWorkspace: { ws: ["src/app.ts"] } }, 13);

    expect(state.diffExpandedPathsByWorkspace).toBeUndefined();
  });

  it("replaces the dead explorer split ratio with the shared tree rail width", () => {
    const state = migratePanelState({ explorerFilesSplitRatio: 0.5 }, 12);

    expect(state.explorerFilesSplitRatio).toBeUndefined();
    expect(state.treeRailWidth).toBe(DEFAULT_TREE_RAIL_WIDTH);
  });

  it("narrows an existing install's tree rail to the new default width", () => {
    expect(DEFAULT_TREE_RAIL_WIDTH).toBeLessThan(320);
    expect(migratePanelState({ treeRailWidth: 320 }, 15).treeRailWidth).toBe(
      DEFAULT_TREE_RAIL_WIDTH,
    );
  });

  it("defaults the file panel tree to open and keeps it closed once closed", () => {
    expect(migratePanelState({}, 15).fileTreeVisible).toBe(true);
    expect(migratePanelState({ fileTreeVisible: false }, 16).fileTreeVisible).toBe(false);
  });

  it("drops persisted compact panel state so cold starts return to content", () => {
    const state = migratePanelState(
      { mobileView: "agent-list", mobilePanel: { target: "file-explorer", revision: 42 } },
      11,
    );

    expect(state.mobileView).toBeUndefined();
    expect(state.mobilePanel).toBeUndefined();
  });
});

describe("panel-store visibility selectors", () => {
  it("increments the mobile panel revision only when the target changes", () => {
    const initial = { target: "agent" as const, revision: 4 };

    expect(setMobilePanelTarget(initial, "agent")).toBe(initial);
    expect(setMobilePanelTarget(initial, "agent-list")).toEqual({
      target: "agent-list",
      revision: 5,
    });
  });

  it("uses the mobile panel target for compact layout visibility", () => {
    const state = makePanelState({
      mobilePanel: { target: "file-explorer", revision: 1 },
      desktop: { agentListOpen: true, focusModeEnabled: false },
    });

    expect(selectIsAgentListOpen(state, { isCompact: true })).toBe(false);
    expect(selectIsCompactFileExplorerOpen(state)).toBe(true);
  });

  it("uses the desktop flag for the expanded agent list", () => {
    const state = makePanelState({
      mobilePanel: { target: "file-explorer", revision: 1 },
      desktop: { agentListOpen: true, focusModeEnabled: false },
    });

    expect(selectIsAgentListOpen(state, { isCompact: false })).toBe(true);
  });
});

it("discards obsolete checkout selection while preserving other panel preferences", () => {
  const state = migratePanelState(
    { explorerTab: "files", explorerTabByCheckout: { checkout: "changes" }, sidebarWidth: 400 },
    16,
  );
  expect(state).not.toHaveProperty("explorerTab");
  expect(state).not.toHaveProperty("explorerTabByCheckout");
  expect(state.sidebarWidth).toBe(400);
});

describe("panel-store wide navigation overlay", () => {
  it("subscribes with the current selection and observes future commands until unsubscribe", () => {
    usePanelStore.getState().showMobileAgent();
    const published = usePanelStore.getState().mobilePanel;
    const received: (typeof published)[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) => received.push(selection));
    try {
      expect(received).toEqual([published]);
      usePanelStore.getState().showMobileAgentList();
      expect(received).toEqual([published, usePanelStore.getState().mobilePanel]);
      unsubscribe();
      const before = [...received];
      usePanelStore.getState().showMobileAgent();
      expect(received).toEqual(before);
    } finally {
      unsubscribe();
    }
  });

  beforeEach(() => {
    const panels = usePanelStore.getState();
    panels.showMobileAgent();
    panels.closeDesktopAgentList();
  });

  it.each([
    ["openDesktopAgentList", () => usePanelStore.getState().openDesktopAgentList()],
    ["toggleDesktopAgentList", () => usePanelStore.getState().toggleDesktopAgentList()],
    [
      "openAgentListForLayout",
      () => usePanelStore.getState().openAgentListForLayout({ isCompact: false }),
    ],
    [
      "toggleAgentListForLayout",
      () => usePanelStore.getState().toggleAgentListForLayout({ isCompact: false }),
    ],
  ])("drops the overlay target immediately when %s docks the sidebar", (_name, dock) => {
    usePanelStore.getState().showMobileAgentList();

    dock();

    expect(usePanelStore.getState().desktop.agentListOpen).toBe(true);
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);
  });

  it("publishes panel commands across overlay open and close transitions", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const targets: string[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) =>
      targets.push(selection.target),
    );
    panels.showMobileAgent();
    panels.showMobileAgentList();
    unsubscribe();
    expect(targets).toEqual(["agent-list", "agent", "agent-list"]);
  });

  it("reconciles leading overlay immediately and invalidates in-flight opening swipes", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const commands: { target: string; immediate: boolean }[] = [];
    const unsubscribe = subscribeMobilePanelSelection((selection) => {
      commands.push({ target: selection.target, immediate: Boolean(selection.immediate) });
    });
    panels.reconcileOverlayTarget({
      allowLeading: false,
      allowTrailing: false,
      invalidateLeadingGesture: true,
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(commands.at(-1)).toEqual({ target: "agent", immediate: true });

    // Even when an opening swipe has not committed agent-list yet, losing leading overlay
    // eligibility bumps revision so the worklet cancels the in-flight gesture.
    const startedRevision = usePanelStore.getState().mobilePanel.revision;
    panels.reconcileOverlayTarget({
      allowLeading: false,
      allowTrailing: false,
      invalidateLeadingGesture: true,
    });
    unsubscribe();
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.revision).toBeGreaterThan(startedRevision);
  });

  it("reconciles compact explorer overlay atomically without disturbing retained leading overlay", () => {
    const panels = usePanelStore.getState();
    panels.showMobileFileExplorer();
    const openedRevision = usePanelStore.getState().mobilePanel.revision;

    panels.reconcileOverlayTarget({
      allowLeading: true,
      allowTrailing: false,
      invalidateLeadingGesture: false,
    });

    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");
    expect(usePanelStore.getState().mobilePanel.revision).toBeGreaterThan(openedRevision);
    expect(usePanelStore.getState().mobilePanel.immediate).toBe(true);

    // Disallowing trailing while leading remains allowed leaves an active leading overlay untouched.
    panels.showMobileAgentList();
    const leadingRevision = usePanelStore.getState().mobilePanel.revision;
    panels.reconcileOverlayTarget({
      allowLeading: true,
      allowTrailing: false,
      invalidateLeadingGesture: false,
    });
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(usePanelStore.getState().mobilePanel.revision).toBe(leadingRevision);
  });

  it("publishes an immediate revision when snapping the mobile sidebar open", () => {
    const panels = usePanelStore.getState();
    panels.showMobileAgentList();
    const opening = usePanelStore.getState().mobilePanel;

    panels.snapMobileAgentList();
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent-list",
      revision: opening.revision + 1,
      immediate: true,
    });

    // A normal selection afterward returns to animated transitions without retaining immediate.
    panels.showMobileAgent();
    expect(usePanelStore.getState().mobilePanel).toEqual({
      target: "agent",
      revision: opening.revision + 2,
    });
  });
});
it("keeps the sidebar presented through a workspace close and ignores stale settlements", () => {
  const panels = usePanelStore.getState();
  panels.showMobileAgentList();
  panels.closeWorkspaceSidebar();
  const closing = usePanelStore.getState();
  expect(closing.mobilePanel.target).toBe("agent");
  expect(selectIsAgentListOpen(closing, { isCompact: true })).toBe(true);
  panels.showMobileAgentList();
  panels.closeWorkspaceSidebar();
  panels.finishWorkspaceClose(closing.mobilePanel.revision);
  expect(selectIsAgentListOpen(usePanelStore.getState(), { isCompact: true })).toBe(true);
  panels.finishWorkspaceClose(usePanelStore.getState().mobilePanel.revision);
  expect(selectIsAgentListOpen(usePanelStore.getState(), { isCompact: true })).toBe(false);
});

describe("panel-store expandedPathsByWorkspace", () => {
  const hostAWorkspace = workspaceRef("host-a", "ws-shared");
  const hostBWorkspace = workspaceRef("host-b", "ws-shared");

  beforeEach(() => {
    usePanelStore.setState({ expandedPathsByWorkspace: PanelPathCatalog.fromRecord() });
  });

  it("isolates expanded paths across hosts that share the same workspaceId", () => {
    const store = usePanelStore.getState();

    store.setExpandedPathsForWorkspace(hostAWorkspace, [".", "src", "src/a"]);
    store.setExpandedPathsForWorkspace(hostBWorkspace, [".", "packages", "packages/b"]);

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/a",
    ]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "packages",
      "packages/b",
    ]);

    usePanelStore
      .getState()
      .setExpandedPathsForWorkspace(hostAWorkspace, (current) => [...current, "src/nested"]);

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/a",
      "src/nested",
    ]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "packages",
      "packages/b",
    ]);
  });

  it("reads persisted legacy workspace:${workspaceId} keys through COMPAT fallback and migrates on write", () => {
    const migrated = migratePanelState(
      { expandedPathsByWorkspace: { "workspace:ws-shared": [".", "src"] } },
      17,
    );
    expect(migrated.expandedPathsByWorkspace).toEqual({
      "workspace:ws-shared": [".", "src"],
    });

    usePanelStore.setState({
      expandedPathsByWorkspace: PanelPathCatalog.fromRecord(migrated.expandedPathsByWorkspace),
    });

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
    ]);

    usePanelStore
      .getState()
      .setExpandedPathsForWorkspace(hostAWorkspace, (current) => [...current, "src/components"]);

    expect(usePanelStore.getState().expandedPathsByWorkspace.get(hostAWorkspace.key)).toEqual([
      ".",
      "src",
      "src/components",
    ]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([
      ".",
      "src",
      "src/components",
    ]);
    expect(
      selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace),
    ).toBeUndefined();
  });

  it("prefers the scoped WorkspaceRef key over a legacy key even when empty", () => {
    usePanelStore.setState({
      expandedPathsByWorkspace: PanelPathCatalog.fromRecord({
        "workspace:ws-shared": [".", "legacy-dir"],
        "host-a:ws-shared": [],
      }),
    });

    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostAWorkspace)).toEqual([]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostBWorkspace)).toEqual([
      ".",
      "legacy-dir",
    ]);
  });
});
