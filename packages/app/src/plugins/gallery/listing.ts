import type { PluginListItem } from "@getpaseo/protocol/messages";
import {
  pluginFirstMediaImage,
  pluginLocalizedMedia,
  pluginLocalizedOverview,
  pluginLocalizedText,
  pluginMediaKind,
  type PluginListingDetail,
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

/** The listing's overview in the reader's language, falling back to English `readme`. */
export function listingOverview(listing: PluginListingDetail, language: string): string {
  return pluginLocalizedOverview(listing, language).overview.trim();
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

const installedByCatalog = new WeakMap<
  readonly PluginListItem[],
  ReadonlyMap<string, PluginListItem>
>();

/** Installed plugins indexed by plugin ID, reused until the list is replaced. */
export function installedPluginsById(
  plugins: readonly PluginListItem[],
): ReadonlyMap<string, PluginListItem> {
  let byId = installedByCatalog.get(plugins);
  if (!byId) {
    const entries = new Map<string, PluginListItem>();
    for (const plugin of plugins) entries.set(plugin.id, plugin);
    installedByCatalog.set(plugins, entries);
    byId = entries;
  }
  return byId;
}

function installedSearchText(plugin: PluginListItem): string {
  return [plugin.id, plugin.name ?? "", plugin.description ?? ""].join("\n").toLowerCase();
}

const installedSearchCache = new WeakMap<readonly PluginListItem[], string[]>();

/** Prepare normalized search text incrementally after Installed renders. */
export function createInstalledSearchPreparation(
  plugins: readonly PluginListItem[],
): (() => boolean) | undefined {
  if (!plugins.length || installedSearchCache.has(plugins)) return undefined;
  const text: string[] = [];
  return () => {
    const deadline = performance.now() + 2;
    while (text.length < plugins.length) {
      const end = Math.min(text.length + 64, plugins.length);
      while (text.length < end) text.push(installedSearchText(plugins[text.length]!));
      if (text.length < plugins.length && performance.now() >= deadline) return false;
    }
    installedSearchCache.set(plugins, text);
    return true;
  };
}

/** Installed plugins matching `query` across id, name, and description. */
export function filterInstalledPlugins(
  plugins: readonly PluginListItem[],
  query: string,
): readonly PluginListItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized || !plugins.length) return plugins;
  let prepared = installedSearchCache.get(plugins);
  if (!prepared) {
    prepared = plugins.map(installedSearchText);
    installedSearchCache.set(plugins, prepared);
  }
  const result: PluginListItem[] = [];
  for (let i = 0; i < plugins.length; i++) {
    if (prepared[i]!.includes(normalized)) result.push(plugins[i]!);
  }
  return result;
}

function searchText(listing: PluginListing, language: string): string {
  const { name, description } = listingText(listing, language);
  return [name, description, listing.id, listingAuthor(listing)].join("\n").toLowerCase();
}

const SORTS: Record<DirectorySort, (left: PluginListing, right: PluginListing) => number> = {
  popular: (left, right) => (right.installs ?? 0) - (left.installs ?? 0),
  recent: (left, right) => {
    if (left.updatedAt === right.updatedAt) return 0;
    return left.updatedAt < right.updatedAt ? 1 : -1;
  },
  name: (left, right) => left.name.localeCompare(right.name),
};

const EMPTY_LISTINGS: readonly PluginListing[] = [];

interface OrderedCategoryBucket {
  listings: PluginListing[];
  positions: number[];
}

interface DirectoryCache {
  sorted: Map<DirectorySort, readonly PluginListing[]>;
  rawByCategory?: Map<string, PluginListing[]>;
  lazySortedByCategory: Map<DirectorySort, Map<string, readonly PluginListing[]>>;
}

const directoryCaches = new WeakMap<PluginListing[], DirectoryCache>();
const orderedCategoryBuckets = new WeakMap<
  readonly PluginListing[],
  Map<string, OrderedCategoryBucket>
>();
const sortedSearchText = new WeakMap<
  readonly PluginListing[],
  { language: string; text: string[] }
>();

function getDirectoryCache(plugins: PluginListing[]): DirectoryCache {
  let cache = directoryCaches.get(plugins);
  if (!cache) {
    cache = { sorted: new Map(), lazySortedByCategory: new Map() };
    directoryCaches.set(plugins, cache);
  }
  return cache;
}

function getOrderedCategoryBuckets(
  ordered: readonly PluginListing[],
): Map<string, OrderedCategoryBucket> {
  let buckets = orderedCategoryBuckets.get(ordered);
  if (!buckets) {
    buckets = new Map();
    for (let i = 0; i < ordered.length; i++) {
      const listing = ordered[i]!;
      const categories = listing.categories;
      if (!categories?.length) continue;
      for (let j = 0; j < categories.length; j++) {
        const slug = categories[j]!;
        if (j > 0 && categories.indexOf(slug) !== j) continue;
        let bucket = buckets.get(slug);
        if (!bucket) {
          bucket = { listings: [], positions: [] };
          buckets.set(slug, bucket);
        }
        bucket.listings.push(listing);
        bucket.positions.push(i);
      }
    }
    orderedCategoryBuckets.set(ordered, buckets);
  }
  return buckets;
}

function getRawByCategory(
  cache: DirectoryCache,
  plugins: PluginListing[],
): Map<string, PluginListing[]> {
  if (!cache.rawByCategory) {
    const map = new Map<string, PluginListing[]>();
    for (let i = 0; i < plugins.length; i++) {
      const listing = plugins[i]!;
      const categories = listing.categories;
      if (!categories?.length) continue;
      for (let j = 0; j < categories.length; j++) {
        const slug = categories[j]!;
        if (j > 0 && categories.indexOf(slug) !== j) continue;
        let bucket = map.get(slug);
        if (!bucket) {
          bucket = [];
          map.set(slug, bucket);
        }
        bucket.push(listing);
      }
    }
    cache.rawByCategory = map;
  }
  return cache.rawByCategory;
}

function getLazySortedCategory(
  cache: DirectoryCache,
  plugins: PluginListing[],
  sort: DirectorySort,
  category: string,
): readonly PluginListing[] {
  let byCategory = cache.lazySortedByCategory.get(sort);
  if (!byCategory) {
    byCategory = new Map();
    cache.lazySortedByCategory.set(sort, byCategory);
  }
  let sorted = byCategory.get(category);
  if (!sorted) {
    const raw = getRawByCategory(cache, plugins).get(category);
    sorted = raw ? raw.slice().sort(SORTS[sort]) : EMPTY_LISTINGS;
    byCategory.set(category, sorted);
  }
  return sorted;
}

/** Prepare ranked search text incrementally after Browse renders. */
export function createDirectorySearchPreparation(
  index: PluginListingIndex,
  sort: DirectorySort,
  language: string,
): (() => boolean) | undefined {
  const ordered = directoryCaches.get(index.plugins)?.sorted.get(sort);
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

function filterCategoryWithQuery(
  cache: DirectoryCache,
  plugins: PluginListing[],
  ordered: readonly PluginListing[] | undefined,
  filter: DirectoryFilter,
  query: string,
  language: string,
): readonly PluginListing[] {
  if (ordered) {
    const bucket = getOrderedCategoryBuckets(ordered).get(filter.category);
    if (!bucket) return EMPTY_LISTINGS;
    const search = sortedSearchText.get(ordered);
    const preparedText = search?.language === language ? search.text : undefined;
    const result: PluginListing[] = [];
    const { listings, positions } = bucket;
    for (let i = 0; i < listings.length; i++) {
      const listing = listings[i]!;
      const text = preparedText ? preparedText[positions[i]!]! : searchText(listing, language);
      if (text.includes(query)) result.push(listing);
    }
    return result;
  }
  const categoryListings = getLazySortedCategory(cache, plugins, filter.sort, filter.category);
  if (!categoryListings.length) return EMPTY_LISTINGS;
  const result: PluginListing[] = [];
  for (let i = 0; i < categoryListings.length; i++) {
    const listing = categoryListings[i]!;
    if (searchText(listing, language).includes(query)) result.push(listing);
  }
  return result;
}

/** The directory's listings that pass the filter, in the chosen order. */
export function filterDirectory(
  index: PluginListingIndex,
  filter: DirectoryFilter,
  language: string,
): readonly PluginListing[] {
  const query = filter.query.trim().toLowerCase();
  const cache = getDirectoryCache(index.plugins);
  let ordered = cache.sorted.get(filter.sort);

  if (!query && filter.category === ALL_CATEGORIES) {
    if (!ordered) {
      ordered = index.plugins.slice().sort(SORTS[filter.sort]);
      cache.sorted.set(filter.sort, ordered);
    }
    return ordered;
  }

  if (!query) {
    return ordered
      ? (getOrderedCategoryBuckets(ordered).get(filter.category)?.listings ?? EMPTY_LISTINGS)
      : getLazySortedCategory(cache, index.plugins, filter.sort, filter.category);
  }

  if (filter.category !== ALL_CATEGORIES) {
    return filterCategoryWithQuery(cache, index.plugins, ordered, filter, query, language);
  }

  const search = ordered ? sortedSearchText.get(ordered) : undefined;
  const preparedText = search?.language === language ? search.text : undefined;
  const ranked = preparedText ? ordered : undefined;
  const source = ranked ?? index.plugins;
  const filtered = source.filter((listing, position) =>
    (preparedText?.[position] ?? searchText(listing, language)).includes(query),
  );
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

const categoryLabelsByList = new WeakMap<
  PluginListingIndex["categories"],
  ReadonlyMap<string, string>
>();

export function categoryLabel(index: PluginListingIndex, slug: string): string {
  let bySlug = categoryLabelsByList.get(index.categories);
  if (!bySlug) {
    const entries = new Map<string, string>();
    for (const category of index.categories) {
      if (!entries.has(category.slug)) entries.set(category.slug, category.label);
    }
    categoryLabelsByList.set(index.categories, entries);
    bySlug = entries;
  }
  return bySlug.get(slug) ?? slug;
}
