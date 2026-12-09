import type { PluginListItem } from "@getpaseo/protocol/messages";
import {
  pluginFirstMediaImage,
  pluginLocalizedMedia,
  pluginLocalizedText,
  pluginMediaKind,
  type PluginListingIndex,
  type PluginListing,
} from "@getpaseo/protocol/plugin-registry";

export type DirectorySort = "popular" | "recent" | "name";
export const ALL_CATEGORIES = "all";

export interface DirectoryFilter {
  query: string;
  category: string;
  sort: DirectorySort;
}

/** The listing's name and description in the reader's language, falling back to English. */
export function listingText(listing: PluginListing, language: string) {
  return pluginLocalizedText(listing, language);
}

export function listingAuthor(listing: PluginListing): string {
  return listing.author.name ?? listing.author.github;
}

/** The author's GitHub avatar, the same picture the website shows. */
export function listingAuthorAvatar(listing: PluginListing): string {
  return `https://github.com/${encodeURIComponent(listing.author.github)}.png?size=40`;
}

/** The version a listing pins: the npm version, or the short Git commit. */
export function listingVersion(listing: PluginListing): string | undefined {
  return listing.artifact.version ?? listing.artifact.commit?.slice(0, 7);
}

/** Where a listing's code comes from: the npm package, or the repository. */
export function listingSource(listing: PluginListing): string {
  return listing.artifact.package ?? listing.repository.url;
}

/** Image media in display order for `language`, falling back to default images when localized media is video-only. */
export function listingImages(listing: PluginListing, language: string): string[] {
  const media = pluginLocalizedMedia(listing, language);
  const images = media.filter((url) => pluginMediaKind(url) === "image");
  if (images.length > 0 || media === listing.media) return images;
  return listing.media.filter((url) => pluginMediaKind(url) === "image");
}

/** First image URL for a card thumbnail in `language`, falling back to default media if localized media is video-only. */
export function listingFirstImage(listing: PluginListing, language: string): string | undefined {
  return pluginFirstMediaImage({ plugin: listing, locale: language });
}

/** "1.1k" style counts: one decimal below ten thousand, whole thousands above. */
export function formatInstallCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  const rounded = Math.round(count);
  if (rounded < 1000) return String(rounded);
  if (rounded < 10_000) {
    const oneDecimal = (rounded / 1000).toFixed(1);
    // 9999 rounds up to 10.0k at one decimal; show whole thousands instead.
    if (oneDecimal === "10.0") return "10k";
    return `${oneDecimal.replace(/\.0$/, "")}k`;
  }
  return `${Math.round(rounded / 1000)}k`;
}

/** Formats an ISO timestamp like "Sep 26, 2026" in UTC, falling back to YYYY-MM-DD. */
export function formatPluginDate(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return iso.slice(0, 10);
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** The registry listing an installed plugin came from, if it came from one. */
export function installedListingId(plugin: PluginListItem): string | undefined {
  const identity = plugin.installation?.identity;
  if (!identity || identity.kind === "directory") return undefined;
  return identity.registry?.id;
}

/** Public GitHub installs can resolve the packaged PNG at their installed commit. */
export function installedPluginIcon(plugin: PluginListItem | undefined): string | undefined {
  const identity = plugin?.installation?.identity;
  if (identity?.kind !== "git" || !plugin?.icon) return undefined;
  const repository = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
    identity.remote,
  );
  const revision = plugin.installation?.currentRevision;
  if (!repository || !revision || !/^[0-9a-f]{40,64}$/.test(revision)) return undefined;
  const path = [identity.pluginPath, plugin.icon].filter((part) => part && part !== ".").join("/");
  const parts = path.split("/");
  if (
    !/\.png$/i.test(path) ||
    parts.some((part) => !part || part === "." || part === ".." || /[\\:?#%]/.test(part))
  ) {
    return undefined;
  }
  return `https://raw.githubusercontent.com/${repository[1]}/${repository[2]}/${revision}/${parts.map(encodeURIComponent).join("/")}`;
}

/** Installed plugins by the listing they came from. */
export function installedByListing(plugins: readonly PluginListItem[]) {
  const byListing = new Map<string, PluginListItem>();
  for (const plugin of plugins) {
    const listingId = installedListingId(plugin);
    if (listingId) byListing.set(listingId, plugin);
  }
  return byListing;
}

function searchText(listing: PluginListing, language: string): string {
  const { name, description } = listingText(listing, language);
  return [name, description, listing.id, listingAuthor(listing)].join("\n").toLowerCase();
}

const SORTS: Record<DirectorySort, (left: PluginListing, right: PluginListing) => number> = {
  popular: (left, right) => (right.installs ?? 0) - (left.installs ?? 0),
  recent: (left, right) => right.updatedAt.localeCompare(left.updatedAt),
  name: (left, right) => left.name.localeCompare(right.name),
};

const sortedDirectories = new WeakMap<
  PluginListing[],
  Map<DirectorySort, readonly PluginListing[]>
>();
const sortedSearchText = new WeakMap<
  readonly PluginListing[],
  { language: string; text: string[] }
>();

/** Prepare ranked search text incrementally after Browse renders. */
export function createDirectorySearchPreparation(
  index: PluginListingIndex,
  sort: DirectorySort,
  language: string,
): (() => boolean) | undefined {
  const ordered = sortedDirectories.get(index.plugins)?.get(sort);
  if (!ordered || sortedSearchText.get(ordered)?.language === language) return undefined;
  const text: string[] = [];
  return () => {
    const deadline = performance.now() + 2;
    while (text.length < ordered.length) {
      const end = Math.min(text.length + 64, ordered.length);
      while (text.length < end) text.push(searchText(ordered[text.length]!, language));
      if (text.length < ordered.length && performance.now() >= deadline) return false;
    }
    sortedSearchText.set(ordered, { language, text });
    return true;
  };
}

/** The directory's listings that pass the filter, in the chosen order. */
export function filterDirectory(
  index: PluginListingIndex,
  filter: DirectoryFilter,
  language: string,
): readonly PluginListing[] {
  const query = filter.query.trim().toLowerCase();
  let sorted = sortedDirectories.get(index.plugins);
  if (!sorted) {
    sorted = new Map();
    sortedDirectories.set(index.plugins, sorted);
  }
  const browsing = !query && filter.category === ALL_CATEGORIES;
  let ordered = sorted.get(filter.sort);
  if (browsing && !ordered) {
    ordered = index.plugins.slice().sort(SORTS[filter.sort]);
    sorted.set(filter.sort, ordered);
  }
  if (browsing && ordered) return ordered;
  const search = query && ordered ? sortedSearchText.get(ordered) : undefined;
  const preparedText = search?.language === language ? search?.text : undefined;
  const ranked = !query || preparedText ? ordered : undefined;
  const source = ranked ?? index.plugins;
  const filtered = source.filter((listing, position) => {
    if (filter.category !== ALL_CATEGORIES && !listing.categories.includes(filter.category)) {
      return false;
    }
    return !query || (preparedText?.[position] ?? searchText(listing, language)).includes(query);
  });
  return ranked ? filtered : filtered.sort(SORTS[filter.sort]);
}

const listingsByCatalog = new WeakMap<PluginListing[], ReadonlyMap<string, PluginListing>>();

export function directoryListingsById(
  plugins: PluginListing[],
): ReadonlyMap<string, PluginListing> {
  let byId = listingsByCatalog.get(plugins);
  if (!byId) {
    const entries = new Map<string, PluginListing>();
    for (const listing of plugins) entries.set(listing.id, listing);
    listingsByCatalog.set(plugins, entries);
    byId = entries;
  }
  return byId;
}

/** Featured listings that exist, in the maintainer's order. */
export function featuredListings(index: PluginListingIndex): PluginListing[] {
  if (!index.featured.length) return [];
  const byId = directoryListingsById(index.plugins);
  return index.featured.flatMap((id) => byId.get(id) ?? []);
}

export function categoryLabel(index: PluginListingIndex, slug: string): string {
  return index.categories.find((category) => category.slug === slug)?.label ?? slug;
}
