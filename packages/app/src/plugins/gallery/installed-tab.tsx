import { useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
import { formatPluginInstallation } from "@getpaseo/protocol/plugin-source-reference";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/contexts/toast-api-context";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { usePluginEvaluationError } from "@/plugins/registry";
import { usePluginExecutionDecision } from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { usePluginActions } from "./actions";
import {
  installedListingId,
  installedPluginIcon,
  installedPluginsById,
  listingAuthor,
  listingAuthorAvatar,
  listingText,
} from "./listing";
import { updatePlugins, usePluginOperation } from "./operations";
import { PluginRow } from "./plugin-row";
import { usePluginUpdates, usePrefetchPluginListing } from "./queries";
import { buildPluginPageRoute } from "./routes";

export const INSTALLED_PAGE = 50;

function shortRevision(revision: string | undefined): string | undefined {
  return revision && /^[0-9a-f]{40,64}$/.test(revision) ? revision.slice(0, 7) : revision;
}

export function installedPluginDescription(
  plugin: PluginListItem,
  listing: PluginListing | undefined,
  language: string,
): string | undefined {
  const listingDescription = listing ? listingText(listing, language).description : undefined;
  return listingDescription && listingDescription.trim().length > 0
    ? listingDescription
    : plugin.description;
}

export function matchesInstalledQuery(
  plugin: PluginListItem,
  listing: PluginListing | undefined,
  language: string,
  query: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const localized = listing ? listingText(listing, language) : undefined;
  return [
    plugin.id,
    plugin.name ?? "",
    plugin.description ?? "",
    ...(localized ? [localized.name, localized.description] : []),
  ]
    .join("\n")
    .toLowerCase()
    .includes(normalized);
}

/** "author · version" for a listed plugin; where it was installed from otherwise. */
function installedMeta(plugin: PluginListItem, listing: PluginListing | undefined) {
  if (!plugin.installation) return plugin.path;
  if (!listing) return formatPluginInstallation(plugin.installation);
  const version = shortRevision(plugin.installation.currentRevision);
  return version ? `${listingAuthor(listing)} · ${version}` : listingAuthor(listing);
}

function useUpdate(serverId: string) {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  return useCallback(
    (previews: PluginUpdatePreview[]) => {
      if (!client) return;
      void updatePlugins({
        client,
        queryClient,
        serverId,
        proposals: previews.flatMap((preview) => preview.proposal ?? []),
        onUpdated: (plugins) =>
          toast.show(
            plugins.length === 1
              ? t("settings.plugins.gallery.update.updated", {
                  name: pluginDisplayName(plugins[0]!),
                })
              : t("settings.plugins.gallery.update.updatedMany", {
                  count: plugins.length,
                }),
            { variant: "success" },
          ),
      });
    },
    [client, queryClient, serverId, t, toast],
  );
}

function UpdateRow({
  serverId,
  plugin,
  preview,
  listing,
  onUpdate,
  onPrepareOpen,
}: {
  serverId: string;
  plugin: PluginListItem;
  preview: PluginUpdatePreview;
  listing?: PluginListing;
  onUpdate(previews: PluginUpdatePreview[]): void;
  onPrepareOpen(listingId: string | undefined): void;
}) {
  const { t, i18n } = useTranslation();
  const operation = usePluginOperation(serverId, plugin.id);
  const running = operation?.status === "running";
  const name = pluginDisplayName(plugin);
  const target =
    preview.target?.kind === "npm" ? preview.target.version : preview.target?.commit.slice(0, 7);
  const current = shortRevision(preview.current?.currentRevision);
  const open = useCallback(
    () => router.push(buildPluginPageRoute(serverId, plugin.id)),
    [plugin.id, serverId],
  );
  const prepare = useCallback(
    () => onPrepareOpen(installedListingId(plugin)),
    [onPrepareOpen, plugin],
  );
  const update = useCallback(() => onUpdate([preview]), [onUpdate, preview]);
  let label = t("settings.plugins.gallery.actions.update");
  if (running) label = t("settings.plugins.gallery.actions.updating");
  else if (operation?.status === "failed") label = t("settings.plugins.gallery.actions.retry");
  return (
    <PluginRow
      name={name}
      icon={installedPluginIcon(plugin) ?? listing?.icon}
      description={installedPluginDescription(plugin, listing, i18n.language)}
      meta={current && target ? `${current} → ${target}` : target}
      error={operation?.status === "failed" ? operation.error : undefined}
      onPress={open}
      onPrepareOpen={prepare}
      accessibilityLabel={name}
      testID={`plugin-update-${plugin.id}`}
    >
      <Button variant="outline" onPress={update} loading={running}>
        {label}
      </Button>
    </PluginRow>
  );
}

function InstalledRow({
  serverId,
  plugin,
  listing,
  pending,
  onToggle,
  onPrepareOpen,
}: {
  serverId: string;
  plugin: PluginListItem;
  listing?: PluginListing;
  pending: boolean;
  onToggle(plugin: PluginListItem, enabled: boolean): void;
  onPrepareOpen(listingId: string | undefined): void;
}) {
  const { t, i18n } = useTranslation();
  const name = pluginDisplayName(plugin);
  const error = usePluginEvaluationError(serverId, plugin.id) ?? plugin.error;
  const failed = error !== undefined || plugin.status === "failed";
  const clientDecision = usePluginExecutionDecision(serverId, plugin.id);
  const clientBlocked = !failed && plugin.enabled && clientDecision === "declined";
  const open = useCallback(
    () => router.push(buildPluginPageRoute(serverId, plugin.id)),
    [plugin.id, serverId],
  );
  const prepare = useCallback(
    () => onPrepareOpen(installedListingId(plugin)),
    [onPrepareOpen, plugin],
  );
  const toggle = useCallback((enabled: boolean) => onToggle(plugin, enabled), [onToggle, plugin]);
  const badge = useMemo(() => {
    const badges: ReactNode[] = [];
    if (plugin.required) {
      badges.push(
        <StatusBadge
          key="required"
          label={t("settings.plugins.status.required")}
          variant="muted"
          size="xs"
        />,
      );
    }
    if (failed) {
      badges.push(
        <StatusBadge
          key="failed"
          label={t("settings.plugins.status.failed")}
          variant="error"
          size="xs"
        />,
      );
    } else if (clientBlocked) {
      badges.push(
        <StatusBadge
          key="blocked"
          label={t("settings.plugins.clientExecution.blockedBadge")}
          variant="warning"
          size="xs"
        />,
      );
    }
    return badges.length > 0 ? badges : null;
  }, [clientBlocked, failed, plugin.required, t]);
  return (
    <PluginRow
      name={name}
      icon={installedPluginIcon(plugin) ?? listing?.icon}
      badge={badge}
      description={installedPluginDescription(plugin, listing, i18n.language)}
      meta={installedMeta(plugin, listing)}
      authorAvatar={listing && listingAuthorAvatar(listing)}
      error={error}
      onPress={open}
      onPrepareOpen={prepare}
      accessibilityLabel={name}
      testID={`plugin-row-${plugin.id}`}
    >
      <Switch
        value={plugin.enabled}
        onValueChange={toggle}
        disabled={pending}
        accessibilityLabel={`${name}: ${t(
          plugin.enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable",
        )}`}
      />
    </PluginRow>
  );
}

/**
 * Installed plugins in pages: mounting hundreds of rows at once makes switching to Installed
 * and typing in search lag. A new query starts again at the first page.
 */
function InstalledList({
  serverId,
  plugins,
  listings,
  pendingPluginId,
  hasQuery,
  onToggle,
  onPrepareOpen,
  onBrowse,
}: {
  serverId: string;
  plugins: readonly PluginListItem[];
  listings: ReadonlyMap<string, PluginListing>;
  pendingPluginId: string | undefined;
  hasQuery: boolean;
  onToggle(plugin: PluginListItem, enabled: boolean): void;
  onPrepareOpen(listingId: string | undefined): void;
  onBrowse(): void;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(INSTALLED_PAGE);
  const showMore = useCallback(() => setLimit((value) => value + INSTALLED_PAGE), []);
  if (!plugins.length) {
    return (
      <SettingsCard testID="plugin-installed-list">
        <View style={styles.empty}>
          <Text style={styles.emptyText}>
            {hasQuery
              ? t("settings.plugins.gallery.empty.noMatches")
              : t("settings.plugins.states.empty")}
          </Text>
          {hasQuery ? null : (
            <Button variant="outline" onPress={onBrowse}>
              {t("settings.plugins.gallery.actions.browse")}
            </Button>
          )}
        </View>
      </SettingsCard>
    );
  }
  return (
    <>
      <SettingsCard testID="plugin-installed-list">
        {plugins.slice(0, limit).map((plugin) => {
          const listingId = installedListingId(plugin);
          return (
            <InstalledRow
              key={plugin.id}
              serverId={serverId}
              plugin={plugin}
              listing={listingId ? listings.get(listingId) : undefined}
              pending={pendingPluginId === plugin.id}
              onToggle={onToggle}
              onPrepareOpen={onPrepareOpen}
            />
          );
        })}
      </SettingsCard>
      {plugins.length > limit ? (
        <View style={styles.more}>
          <Button variant="outline" onPress={showMore} testID="plugin-installed-more">
            {t("settings.plugins.gallery.actions.showMore")}
          </Button>
        </View>
      ) : null}
    </>
  );
}

export function InstalledTab({
  serverId,
  plugins,
  listings,
  query,
  onBrowse,
}: {
  serverId: string;
  plugins: readonly PluginListItem[];
  /** Directory listings by ID, for icons and authors. Empty until the directory loads. */
  listings: ReadonlyMap<string, PluginListing>;
  query: string;
  onBrowse(): void;
}) {
  const { t, i18n } = useTranslation();
  const actions = usePluginActions(serverId);
  const updates = usePluginUpdates(serverId);
  const update = useUpdate(serverId);
  const prefetchListing = usePrefetchPluginListing(serverId);
  const normalizedQuery = query.trim().toLowerCase();
  const listingOf = (plugin: PluginListItem) => {
    const id = installedListingId(plugin);
    return id ? listings.get(id) : undefined;
  };
  const shown = plugins.filter((plugin) =>
    matchesInstalledQuery(plugin, listingOf(plugin), i18n.language, normalizedQuery),
  );
  const showUpdates = !normalizedQuery && Boolean(updates.data?.length);
  const byId = useMemo(
    () => (showUpdates ? installedPluginsById(plugins) : undefined),
    [plugins, showUpdates],
  );
  const pendingUpdates = useMemo(
    () => (byId && updates.data ? updates.data.filter((preview) => byId.has(preview.id)) : []),
    [byId, updates.data],
  );
  const toggle = useCallback(
    (plugin: PluginListItem, enabled: boolean) =>
      void actions.run(enabled ? "enable" : "disable", plugin),
    [actions],
  );
  const updateAll = useCallback(() => update(pendingUpdates), [pendingUpdates, update]);
  const updatesTrailing = useMemo(
    () =>
      pendingUpdates.length > 1 ? (
        <Button variant="ghost" onPress={updateAll}>
          {t("settings.plugins.gallery.actions.updateAll")}
        </Button>
      ) : undefined,
    [pendingUpdates.length, t, updateAll],
  );

  return (
    <>
      {byId && pendingUpdates.length > 0 ? (
        <SettingsSection
          title={t("settings.plugins.gallery.sections.updates")}
          trailing={updatesTrailing}
          testID="plugin-updates"
        >
          <SettingsCard>
            {pendingUpdates.map((preview) => {
              const plugin = byId.get(preview.id)!;
              return (
                <UpdateRow
                  key={preview.id}
                  serverId={serverId}
                  plugin={plugin}
                  preview={preview}
                  listing={listingOf(plugin)}
                  onUpdate={update}
                  onPrepareOpen={prefetchListing}
                />
              );
            })}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("settings.plugins.gallery.sections.installed")}>
        <InstalledList
          key={normalizedQuery}
          serverId={serverId}
          plugins={shown}
          listings={listings}
          pendingPluginId={actions.pending?.pluginId}
          hasQuery={Boolean(normalizedQuery)}
          onToggle={toggle}
          onPrepareOpen={prefetchListing}
          onBrowse={onBrowse}
        />
      </SettingsSection>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  empty: { padding: theme.spacing[6], alignItems: "center", gap: theme.spacing[3] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  more: {
    alignItems: "center",
    marginTop: theme.spacing[3],
  },
}));
