// @vitest-environment jsdom

import { fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PluginListItem } from "@getpaseo/protocol/messages";

vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("expo-router", () => ({ router: { push: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("react-native", () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
}));
vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (fn: unknown) =>
      typeof fn === "function"
        ? (fn as (theme: Record<string, unknown>) => Record<string, unknown>)({
            spacing: { 3: 12, 6: 24 },
            colors: new Proxy({}, { get: () => "#000" }),
            fontSize: new Proxy({}, { get: () => 14 }),
          })
        : fn,
  },
}));
vi.mock("@/components/settings", () => ({
  SettingsCard: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  SettingsSection: ({
    children,
    testID,
  }: {
    children?: ReactNode;
    title?: string;
    trailing?: ReactNode;
    testID?: string;
  }) => <section data-testid={testID}>{children}</section>,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    testID,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/components/ui/status-badge", () => ({ StatusBadge: () => null }));
vi.mock("@/components/ui/switch", () => ({ Switch: () => null }));
vi.mock("@/contexts/toast-api-context", () => ({ useToast: () => ({ show: vi.fn() }) }));
vi.mock("@/runtime/host-runtime", () => ({ useHostRuntimeClient: () => null }));
vi.mock("@/plugins/registry", () => ({ usePluginEvaluationError: () => undefined }));
vi.mock("@/plugins/execution-approval", () => ({ usePluginExecutionDecision: () => undefined }));
vi.mock("@/styles/settings", () => ({ settingsStyles: { rowHint: {} } }));
vi.mock("./actions", () => ({ usePluginActions: () => ({ pending: undefined, run: vi.fn() }) }));
vi.mock("./operations", () => ({
  updatePlugins: vi.fn(),
  usePluginOperation: () => undefined,
}));
vi.mock("./plugin-row", () => ({
  PluginRow: ({ name, testID }: { name: string; testID?: string }) => (
    <div data-testid={testID}>{name}</div>
  ),
}));
vi.mock("./queries", () => ({
  usePluginUpdates: () => ({ data: undefined }),
  usePrefetchPluginListing: () => vi.fn(),
}));

import { INSTALLED_PAGE, InstalledTab } from "./installed-tab";

function makeInstalled(count: number): PluginListItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `plugin-${index}`,
    name: `Plugin ${index}`,
    description: index % 2 === 0 ? "Even workflow" : "Odd helper",
    path: `/plugins/plugin-${index}`,
    enabled: true,
    status: "running",
  }));
}

describe("InstalledTab pagination and filtering", () => {
  it("mounts only INSTALLED_PAGE items initially, loads more on demand, and resets page on query change", () => {
    const plugins = makeInstalled(INSTALLED_PAGE * 2 + 10);
    const listings = new Map();
    const onBrowse = vi.fn();

    const { queryAllByTestId, queryByTestId, rerender } = render(
      <InstalledTab
        serverId="srv-1"
        plugins={plugins}
        listings={listings}
        query=""
        onBrowse={onBrowse}
      />,
    );

    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE);
    const showMore = queryByTestId("plugin-installed-more");
    expect(showMore).not.toBeNull();

    // Load second page
    fireEvent.click(showMore!);
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE * 2);
    expect(queryByTestId("plugin-installed-more")).not.toBeNull();

    // Load remaining items
    fireEvent.click(queryByTestId("plugin-installed-more")!);
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(plugins.length);
    expect(queryByTestId("plugin-installed-more")).toBeNull();

    // Changing query filters results and resets pagination back to INSTALLED_PAGE
    rerender(
      <InstalledTab
        serverId="srv-1"
        plugins={plugins}
        listings={listings}
        query="even"
        onBrowse={onBrowse}
      />,
    );
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(INSTALLED_PAGE);
    expect(queryByTestId("plugin-installed-more")).not.toBeNull();

    // Unmatched query renders empty state without show-more button
    rerender(
      <InstalledTab
        serverId="srv-1"
        plugins={plugins}
        listings={listings}
        query="no-such-plugin"
        onBrowse={onBrowse}
      />,
    );
    expect(queryAllByTestId(/^plugin-row-/)).toHaveLength(0);
    expect(queryByTestId("plugin-installed-more")).toBeNull();
  });
});
