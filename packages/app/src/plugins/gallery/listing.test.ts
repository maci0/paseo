import { describe, expect, it } from "vitest";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import type {
  PluginListingDetail,
  PluginListingIndex,
  PluginListing,
} from "@getpaseo/protocol/plugin-registry";
import {
  ALL_CATEGORIES,
  categoryLabel,
  createDirectorySearchPreparation,
  createInstalledSearchPreparation,
  directoryListingsById,
  featuredListings,
  filterDirectory,
  filterInstalledPlugins,
  formatInstallCount,
  installedPluginIcon,
  installedPluginsById,
  listingFirstImage,
  listingImages,
  listingOverview,
  listingText,
} from "./listing";

function listing(id: string, overrides: Partial<PluginListing> = {}): PluginListing {
  return {
    id,
    name: id.split("/")[1] ?? id,
    description: `${id} description`,
    categories: [],
    author: { github: id.split("/")[0] ?? id },
    repository: { url: `https://github.com/${id}` },
    artifact: { kind: "git", remote: `https://github.com/${id}.git`, commit: "a".repeat(40) },
    media: [],
    submittedAt: "2026-01-01T00:00:00Z",
    reviewedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    publishedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as PluginListing;
}

function directory(plugins: PluginListing[], featured: string[] = []): PluginListingIndex {
  return {
    schemaVersion: 1,
    registry: { name: "Paseo", url: "https://plugins.paseo.sh" },
    categories: [{ slug: "git", label: "Git" }],
    plugins,
    featured,
    generatedAt: "2026-01-01T00:00:00Z",
  };
}

const ids = (listings: readonly PluginListing[]) => listings.map((entry) => entry.id);

it("reuses the directory index until the catalog is replaced", () => {
  const original = [listing("acme/alpha")];
  const replacement = [listing("acme/alpha", { name: "Updated" })];
  const first = directoryListingsById(original);
  expect(directoryListingsById(original)).toBe(first);
  expect(directoryListingsById(replacement).get("acme/alpha")).toBe(replacement[0]);
  expect(featuredListings(directory(replacement, ["acme/alpha"]))).toEqual(replacement);
});

describe("filterDirectory", () => {
  const index = directory([
    listing("acme/zeta", { installs: 5, updatedAt: "2026-03-01T00:00:00Z", categories: ["git"] }),
    listing("acme/alpha", { installs: 50, updatedAt: "2026-01-01T00:00:00Z" }),
    listing("other/beta", {
      updatedAt: "2026-02-01T00:00:00Z",
      translations: { fr: { name: "Bêta", description: "Revue de code" } },
    }),
  ]);

  it("orders by installs, recency or name", () => {
    const all = { query: "", category: ALL_CATEGORIES };
    expect(ids(filterDirectory(index, { ...all, sort: "popular" }, "en"))).toEqual([
      "acme/alpha",
      "acme/zeta",
      "other/beta",
    ]);
    expect(ids(filterDirectory(index, { ...all, sort: "recent" }, "en"))).toEqual([
      "acme/zeta",
      "other/beta",
      "acme/alpha",
    ]);
    expect(ids(filterDirectory(index, { ...all, sort: "name" }, "en"))).toEqual([
      "acme/alpha",
      "other/beta",
      "acme/zeta",
    ]);
  });

  it("keeps only the chosen category", () => {
    expect(
      ids(filterDirectory(index, { query: "", category: "git", sort: "popular" }, "en")),
    ).toEqual(["acme/zeta"]);
  });

  it("reuses the browse order and preserves ties when searching", () => {
    const tied = directory([
      listing("acme/zeta", { installs: 1 }),
      listing("acme/alpha", { installs: 1 }),
    ]);
    const browse = { query: "", category: ALL_CATEGORIES, sort: "popular" } as const;
    const ordered = filterDirectory(tied, browse, "en");
    expect(filterDirectory(tied, browse, "en")).toBe(ordered);
    expect(ids(filterDirectory(tied, { ...browse, query: "acme" }, "en"))).toEqual([
      "acme/zeta",
      "acme/alpha",
    ]);
  });

  it("matches the query against the author and the reader's translation", () => {
    const search = (query: string, language: string) =>
      ids(filterDirectory(index, { query, category: ALL_CATEGORIES, sort: "name" }, language));
    expect(search("  ACME ", "en")).toEqual(["acme/alpha", "acme/zeta"]);
    expect(search("revue", "fr-CA")).toEqual(["other/beta"]);
    filterDirectory(index, { query: "", category: ALL_CATEGORIES, sort: "name" }, "fr-CA");
    const prepare = createDirectorySearchPreparation(index, "name", "fr-CA");
    expect(prepare?.()).toBe(true);
    expect(createDirectorySearchPreparation(index, "name", "fr-CA")).toBeUndefined();
    expect(search("revue", "en")).toEqual([]);
    expect(search("revue", "fr-CA")).toEqual(["other/beta"]);
  });
});

describe("listing presentation", () => {
  it("falls back from a regional language to its base translation, then English", () => {
    const entry = listing("other/beta", { translations: { fr: { name: "Bêta" } } });
    expect(listingText(entry, "fr-CA")).toEqual({
      name: "Bêta",
      description: "other/beta description",
    });
    expect(listingText(entry, "ja").name).toBe("beta");
  });

  it("resolves overview translations from regional locale to base language, then trimmed English readme", () => {
    const detail = {
      ...listing("other/beta"),
      readme: "  # Beta\n\nEnglish body\n  ",
      overviewTranslations: {
        fr: "  # Bêta\n\nTexte français\n  ",
        "en-US": "# Stray override",
      },
    } as PluginListingDetail;
    expect(listingOverview(detail, "fr-CA")).toBe("# Bêta\n\nTexte français");
    expect(listingOverview(detail, "en-US")).toBe("# Beta\n\nEnglish body");
    expect(listingOverview(detail, "ja-JP")).toBe("# Beta\n\nEnglish body");
    expect(
      listingOverview(
        { ...detail, overviewTranslations: { fr: "# Bêta", "fr-CA": "  " } },
        "fr-CA",
      ),
    ).toBe("# Bêta");
    expect(listingOverview(detail, "toString")).toBe("# Beta\n\nEnglish body");
  });

  it("formats install counts compactly", () => {
    expect([999, 1000, 1149, 9950, 9999, 12_400].map(formatInstallCount)).toEqual([
      "999",
      "1k",
      "1.1k",
      "9.9k",
      "10k",
      "12k",
    ]);
    expect(formatInstallCount(Number.NaN)).toBe("0");
    expect(formatInstallCount(-1)).toBe("0");
  });

  it("shows images and leaves videos out", () => {
    const entry = listing("acme/alpha", {
      media: ["https://cdn.test/a.png", "https://cdn.test/demo.mp4", "https://cdn.test/b.webp"],
    });
    expect(listingImages(entry, "en")).toEqual([
      "https://cdn.test/a.png",
      "https://cdn.test/b.webp",
    ]);
  });

  it("resolves localized images and card thumbnails for the active app locale", () => {
    const entry = listing("acme/alpha", {
      media: ["https://cdn.test/en.png", "https://cdn.test/en-demo.mp4"],
      translations: {
        en: { name: "Ignored", media: ["https://cdn.test/wrong-en.png"] },
        "zh-CN": { media: ["https://cdn.test/zh-demo.mp4", "https://cdn.test/zh.png"] },
        fr: { media: ["https://cdn.test/fr.png"] },
        ja: { media: ["https://cdn.test/ja-demo.mp4"] },
        ko: { media: [] },
      },
    });

    expect(listingText(entry, "en").name).toBe("alpha");
    expect(listingImages(entry, "en")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "en-US")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "zh-CN")).toEqual(["https://cdn.test/zh.png"]);
    expect(listingImages(entry, "fr-CA")).toEqual(["https://cdn.test/fr.png"]);
    expect(listingImages(entry, "ja")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "ko")).toEqual(["https://cdn.test/en.png"]);

    expect(listingFirstImage(entry, "en")).toBe("https://cdn.test/en.png");
    expect(listingFirstImage(entry, "zh-CN")).toBe("https://cdn.test/zh.png");
    expect(listingFirstImage(entry, "ja")).toBe("https://cdn.test/en.png");
    expect(listingFirstImage(entry, "fr-CA")).toBe("https://cdn.test/fr.png");
  });

  it("features listed plugins in the maintainer's order and skips unlisted ones", () => {
    const index = directory(
      [listing("acme/alpha"), listing("acme/zeta")],
      ["acme/zeta", "gone/plugin", "acme/alpha"],
    );
    expect(ids(featuredListings(index))).toEqual(["acme/zeta", "acme/alpha"]);
  });
});

it("resolves a packaged icon at the installed GitHub revision only", () => {
  const revision = "a".repeat(40);
  const plugin = {
    id: "example",
    path: "/plugins/example",
    enabled: true,
    status: "running" as const,
    icon: "assets/my icon.png",
    installation: {
      identity: {
        kind: "git" as const,
        remote: "https://github.com/owner/repo.git",
        pluginPath: "plugins/example",
      },
      currentRevision: revision,
    },
  };
  expect(installedPluginIcon(plugin)).toBe(
    `https://raw.githubusercontent.com/owner/repo/${revision}/plugins/example/assets/my%20icon.png`,
  );
  expect(installedPluginIcon({ ...plugin, icon: "../asset.png" })).toBeUndefined();
  expect(installedPluginIcon({ ...plugin, icon: "asset.svg" })).toBeUndefined();
});

describe("category filtering and labels", () => {
  it("caches category buckets in warm and cold sort orders and deduplicates repeated slugs", () => {
    const plugins = [
      listing("acme/git-low", {
        installs: 10,
        updatedAt: "2026-02-01T00:00:00Z",
        categories: ["git", "ai", "git"],
      }),
      listing("acme/git-high", {
        installs: 90,
        updatedAt: "2026-01-01T00:00:00Z",
        categories: ["git"],
      }),
      listing("acme/ai-only", {
        installs: 50,
        updatedAt: "2026-03-01T00:00:00Z",
        categories: ["ai"],
      }),
      listing("acme/git-tie", {
        installs: 10,
        updatedAt: "2026-02-01T00:00:00Z",
        categories: ["git"],
      }),
    ];
    const index = directory(plugins);

    // Cold category lookup (before ALL_CATEGORIES browse for "popular")
    const coldGit = filterDirectory(index, { query: "", category: "git", sort: "popular" }, "en");
    expect(ids(coldGit)).toEqual(["acme/git-high", "acme/git-low", "acme/git-tie"]);
    expect(filterDirectory(index, { query: "", category: "git", sort: "popular" }, "en")).toBe(
      coldGit,
    );
    expect(
      filterDirectory(index, { query: "", category: "missing", sort: "popular" }, "en"),
    ).toEqual([]);

    // Warm category lookup (after ALL_CATEGORIES browse for "recent")
    filterDirectory(index, { query: "", category: ALL_CATEGORIES, sort: "recent" }, "en");
    const warmGit = filterDirectory(index, { query: "", category: "git", sort: "recent" }, "en");
    expect(ids(warmGit)).toEqual(["acme/git-low", "acme/git-tie", "acme/git-high"]);
    expect(filterDirectory(index, { query: "", category: "git", sort: "recent" }, "en")).toBe(
      warmGit,
    );
    const warmAi = filterDirectory(index, { query: "", category: "ai", sort: "recent" }, "en");
    expect(ids(warmAi)).toEqual(["acme/ai-only", "acme/git-low"]);
    expect(
      filterDirectory(index, { query: "", category: "missing", sort: "recent" }, "en"),
    ).toEqual([]);
  });

  it("searches within a category using prepared localized search text when available", () => {
    const index = directory([
      listing("acme/one", {
        installs: 5,
        categories: ["git"],
        translations: { fr: { name: "Outil Git", description: "Revue rapide" } },
      }),
      listing("acme/two", {
        installs: 50,
        categories: ["git"],
        translations: { fr: { name: "Deux", description: "Autre" } },
      }),
      listing("acme/three", {
        installs: 100,
        categories: ["ai"],
        translations: { fr: { name: "IA", description: "Revue IA" } },
      }),
    ]);

    // Cold category + query (before ALL_CATEGORIES browse)
    expect(
      ids(filterDirectory(index, { query: "revue", category: "git", sort: "popular" }, "fr")),
    ).toEqual(["acme/one"]);
    expect(
      ids(filterDirectory(index, { query: "revue", category: "missing", sort: "popular" }, "fr")),
    ).toEqual([]);

    // Warm ordered + prepared search text
    filterDirectory(index, { query: "", category: ALL_CATEGORIES, sort: "popular" }, "fr");
    const prepare = createDirectorySearchPreparation(index, "popular", "fr");
    expect(prepare?.()).toBe(true);
    expect(
      ids(filterDirectory(index, { query: "revue", category: "git", sort: "popular" }, "fr")),
    ).toEqual(["acme/one"]);
    expect(
      ids(filterDirectory(index, { query: "acme", category: "git", sort: "popular" }, "fr")),
    ).toEqual(["acme/two", "acme/one"]);
    expect(
      ids(filterDirectory(index, { query: "revue", category: "git", sort: "popular" }, "en")),
    ).toEqual([]);
  });

  it("resolves category labels via cached map and falls back to the slug", () => {
    const index = directory([]);
    index.categories = [
      { slug: "git", label: "Git Tools" },
      { slug: "ai", label: "AI Assistants" },
      { slug: "git", label: "Duplicate Ignored" },
    ];
    expect(categoryLabel(index, "git")).toBe("Git Tools");
    expect(categoryLabel(index, "ai")).toBe("AI Assistants");
    expect(categoryLabel(index, "unknown")).toBe("unknown");

    // Replacing the categories array invalidates the cached map
    const updated = { ...index, categories: [{ slug: "git", label: "Version Control" }] };
    expect(categoryLabel(updated, "git")).toBe("Version Control");
    expect(categoryLabel(updated, "ai")).toBe("ai");
  });
});

describe("installed plugin helpers", () => {
  function installed(id: string, overrides: Partial<PluginListItem> = {}): PluginListItem {
    return {
      id,
      path: `/plugins/${id}`,
      enabled: true,
      status: "running",
      ...overrides,
    };
  }

  it("reuses installedPluginsById map until the plugins array is replaced", () => {
    const original = [installed("alpha"), installed("beta")];
    const replacement = [installed("alpha"), installed("gamma")];
    const first = installedPluginsById(original);
    expect(installedPluginsById(original)).toBe(first);
    expect(first.get("beta")).toBe(original[1]);
    expect(first.has("gamma")).toBe(false);

    const second = installedPluginsById(replacement);
    expect(second).not.toBe(first);
    expect(second.get("gamma")).toBe(replacement[1]);
  });

  it("filters installed plugins across id, name, and description with cached preparation", () => {
    const plugins = [
      installed("acme/git", { name: "Git Helper", description: "Diff and commit tools" }),
      installed("acme/notes", { name: "Quick Notes" }),
      installed("bare-id"),
    ];

    expect(filterInstalledPlugins(plugins, "")).toBe(plugins);
    expect(filterInstalledPlugins(plugins, "   ")).toBe(plugins);

    const empty: PluginListItem[] = [];
    expect(filterInstalledPlugins(empty, "git")).toBe(empty);
    expect(createInstalledSearchPreparation(empty)).toBeUndefined();

    // Incremental preparation before first query
    const prepare = createInstalledSearchPreparation(plugins);
    expect(prepare).toBeDefined();
    while (!prepare!()) {
      // finish chunks
    }
    expect(createInstalledSearchPreparation(plugins)).toBeUndefined();

    expect(filterInstalledPlugins(plugins, "  COMMIT ").map((p) => p.id)).toEqual(["acme/git"]);
    expect(filterInstalledPlugins(plugins, "quick").map((p) => p.id)).toEqual(["acme/notes"]);
    expect(filterInstalledPlugins(plugins, "BARE-ID").map((p) => p.id)).toEqual(["bare-id"]);
    expect(filterInstalledPlugins(plugins, "missing")).toEqual([]);

    // Works without prior preparation and invalidates when array reference changes
    const fresh = [installed("delta", { name: "Delta Tool" })];
    expect(filterInstalledPlugins(fresh, "delta").map((p) => p.id)).toEqual(["delta"]);
    expect(createInstalledSearchPreparation(fresh)).toBeUndefined();
  });
});
