import { ComposerEditingScope } from "@/composer/editing-session";
import React, { useMemo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { RenderErrorBoundary } from "@/components/render-error-boundary";
import { RenderErrorFallback } from "@/components/render-error-fallback";
import {
  useSwitchDestination,
  useSwitchDestinationReport,
  type FirstContent,
} from "@/mobile-panels/switch-cover";
import {
  createPaneFocusContextValue,
  PaneFocusProvider,
  PaneProvider,
  type PaneContextValue,
} from "@/panels/pane-context";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getPanelRegistration } from "@/panels/panel-registry";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { RenderProfile } from "@/utils/render-profiler";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import type { OpenInSidePaneSource } from "@/workspace-tabs/open-beside";
import type { PaneHost } from "@/panels/panel-manifest";
import type { WorkspaceRef } from "@/workspace/ref";

export interface WorkspacePaneContentModel {
  key: string;
  Component: ComponentType;
  paneContextValue: PaneContextValue;
}

export interface BuildWorkspacePaneContentModelInput {
  tab: WorkspaceTabDescriptor;
  workspace: WorkspaceRef;
  host: PaneHost;
  panelRevision?: number;
  onOpenTab: (target: WorkspaceTabDescriptor["target"]) => void;
  onOpenPreferredTarget: (
    target: WorkspaceTabDescriptor["target"],
    source: OpenInSidePaneSource,
  ) => void;
  onOpenTargetToSide?: (target: WorkspaceTabDescriptor["target"]) => void;
  onCloseCurrentTab: () => void;
  onRetargetCurrentTab: (target: WorkspaceTabDescriptor["target"]) => void;
  onSetCurrentTabState: (state: WorkspaceTabDescriptor["state"]) => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
  onOpenImportSheet: () => void;
}

export function buildWorkspacePaneContentModel({
  tab,
  workspace,
  host,
  panelRevision,
  onOpenTab,
  onOpenPreferredTarget,
  onOpenTargetToSide,
  onCloseCurrentTab,
  onRetargetCurrentTab,
  onSetCurrentTabState,
  onOpenWorkspaceFile,
  onOpenImportSheet,
}: BuildWorkspacePaneContentModelInput): WorkspacePaneContentModel {
  const registration = getPanelRegistration(tab.kind);
  invariant(registration, `No panel registration for kind: ${tab.kind}`);
  return {
    key: `${workspace.key}:${tab.tabId}`,
    Component: registration.component,
    paneContextValue: {
      workspace,
      host,
      tabId: tab.tabId,
      target: tab.target,
      state: tab.state,
      panelRevision,
      openTab: onOpenTab,
      openPreferredTarget: onOpenPreferredTarget,
      openTargetToSide: onOpenTargetToSide,
      closeCurrentTab: onCloseCurrentTab,
      retargetCurrentTab: onRetargetCurrentTab,
      setCurrentTabState: onSetCurrentTabState,
      openFileInWorkspace: onOpenWorkspaceFile,
      openImportSheet: onOpenImportSheet,
    },
  };
}

export interface WorkspacePaneContentProps {
  content: WorkspacePaneContentModel;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onFocusPane?: () => void;
}

function logPanelRenderError(error: unknown, componentStack: string | null | undefined): void {
  console.error("[WorkspacePanel] Render failed", error, componentStack);
}

function renderPanelError(error: string, retry: () => void) {
  return <PanelRenderError error={error} onRetry={retry} />;
}

const PANEL_ERROR_CONTENT: FirstContent = { kind: "usable", view: "error" };

function PanelRenderError({ error, onRetry }: { error: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const switchDestination = useSwitchDestination();
  useSwitchDestinationReport(switchDestination, PANEL_ERROR_CONTENT);
  return (
    <RenderErrorFallback
      title={t("panels.renderError.title")}
      error={error}
      onRetry={onRetry}
      style={styles.renderError}
      testID="panel-render-error"
      retryTestID="panel-render-error-retry"
    />
  );
}

function encodeOptionalString(value: string | undefined): string {
  return value === undefined ? "0:" : `1:${value.length}:${value}`;
}

function encodePluginParams(params: Record<string, string | number> | undefined): string {
  if (params === undefined) return "0";
  let out = "1";
  for (const key in params) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const value = params[key];
    if (typeof value === "string") {
      out += `:${key.length}:${key}=s${value.length}:${value}`;
    } else {
      out += `:${key.length}:${key}=n${String(value)}`;
    }
  }
  return out;
}

export function workspaceTabTargetKey(target: WorkspaceTabDescriptor["target"]): string {
  switch (target.kind) {
    case "new_tab":
    case "changes_tree":
    case "files":
    case "pull_request":
      return target.kind;
    case "agent":
      return `agent:${target.agentId}`;
    case "terminal":
      return `terminal:${target.terminalId}`;
    case "browser":
      return `browser:${target.browserId}`;
    case "setup":
      return `setup:${target.workspaceId}`;
    case "commit_diff":
      return `commit_diff:${target.sha}`;
    case "provider_subagent":
      return `provider_subagent:${target.parentAgentId.length}:${target.parentAgentId}:${target.subagentId}`;
    case "file":
      return `file:${target.path.length}:${target.path}:${target.lineStart === undefined ? "" : target.lineStart}:${target.lineEnd === undefined ? "" : target.lineEnd}`;
    case "working_diff":
      return `working_diff:${encodeOptionalString(target.focusPath)}:${target.focusRequestId === undefined ? "" : target.focusRequestId}`;
    case "draft":
      return target.setup === undefined
        ? `draft:0:${target.draftId}`
        : `draft:1:${target.draftId.length}:${target.draftId}:${JSON.stringify(target.setup)}`;
    case "plugin": {
      const base = `plugin:${target.pluginId.length}:${target.pluginId}:${target.panelId.length}:${target.panelId}:${target.context}`;
      const contextPart =
        target.context === "agent" ? `:${target.agentId.length}:${target.agentId}` : "";
      return `${base}${contextPart}|${encodeOptionalString(target.identityKey)}|${encodePluginParams(target.params)}`;
    }
  }
}

/**
 * Mounts one panel with its pane context. A render error stays inside the panel, so every host
 * (explorer, split pane, compact center, sheet) keeps the rest of the app alive.
 */
export function WorkspacePaneContent({
  content,
  isWorkspaceFocused,
  isPaneFocused,
  onFocusPane,
}: WorkspacePaneContentProps) {
  const { Component, key, paneContextValue } = content;
  const openTab = useStableEvent(paneContextValue.openTab);
  const openPreferredTarget = useStableEvent(paneContextValue.openPreferredTarget);
  const openTargetToSide = useStableEvent(paneContextValue.openTargetToSide ?? (() => undefined));
  const closeCurrentTab = useStableEvent(paneContextValue.closeCurrentTab);
  const retargetCurrentTab = useStableEvent(paneContextValue.retargetCurrentTab);
  const setCurrentTabState = useStableEvent(paneContextValue.setCurrentTabState);
  const openFileInWorkspace = useStableEvent(paneContextValue.openFileInWorkspace);
  const openImportSheet = useStableEvent(paneContextValue.openImportSheet);
  const stablePaneContextValue = useMemo(
    () => ({
      workspace: paneContextValue.workspace,
      host: paneContextValue.host,
      tabId: paneContextValue.tabId,
      target: paneContextValue.target,
      state: paneContextValue.state,
      panelRevision: paneContextValue.panelRevision,
      openTab,
      openPreferredTarget,
      openTargetToSide: paneContextValue.openTargetToSide ? openTargetToSide : undefined,
      closeCurrentTab,
      retargetCurrentTab,
      setCurrentTabState,
      openFileInWorkspace,
      openImportSheet,
    }),
    [
      closeCurrentTab,
      openFileInWorkspace,
      openImportSheet,
      openTab,
      openPreferredTarget,
      openTargetToSide,
      paneContextValue.workspace,
      paneContextValue.panelRevision,
      paneContextValue.tabId,
      paneContextValue.target,
      paneContextValue.state,
      paneContextValue.host,
      paneContextValue.openTargetToSide,
      retargetCurrentTab,
      setCurrentTabState,
    ],
  );
  const paneFocusValue = useMemo(
    () =>
      createPaneFocusContextValue({
        isWorkspaceFocused,
        isPaneFocused,
        onFocusPane,
      }),
    [isPaneFocused, isWorkspaceFocused, onFocusPane],
  );
  const targetKey = useMemo(
    () => workspaceTabTargetKey(paneContextValue.target),
    [paneContextValue.target],
  );

  return (
    <RenderProfile
      id={`WorkspacePaneContent:${paneContextValue.target.kind}:${paneContextValue.tabId}`}
    >
      <PaneProvider value={stablePaneContextValue}>
        <PaneFocusProvider value={paneFocusValue}>
          <ComposerEditingScope tabId={paneContextValue.tabId} targetKey={targetKey}>
            <RenderErrorBoundary
              resetKeys={[key, paneContextValue.target, paneContextValue.state]}
              onError={logPanelRenderError}
              renderError={renderPanelError}
            >
              <Component key={key} />
            </RenderErrorBoundary>
          </ComposerEditingScope>
        </PaneFocusProvider>
      </PaneProvider>
    </RenderProfile>
  );
}

const styles = StyleSheet.create((theme) => ({
  renderError: {
    padding: theme.spacing[4],
  },
}));
