import type { StorageValue } from "zustand/middleware";
import { createPersistJsonPartsStorage } from "../../storage/persist-json-parts";
import { createPersistOverflowStorage } from "../../storage/persist-overflow";
import { PanelPathCatalog } from "./path-catalog";
import { createPanelSerializer, PANEL_STATE_VERSION, type WritablePanelState } from "./state";

const PARTS_THRESHOLD = 2_000_000;
const catalogFields = [
  "expandedPathsByWorkspace",
  "diffCollapsedFoldersByWorkspace",
  "collapsedFilePathsByWorkspace",
] as const;

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function catalogFragments(field: string, parts: ReadonlyMap<string, string>) {
  const fragments = new Map<number, string>();
  for (const [key, part] of parts) {
    if (!key.startsWith(field + ":")) continue;
    const group = key.slice(field.length + 1);
    if (/^\d+$/.test(group)) fragments.set(Number(group), part);
  }
  return fragments;
}

function groupIds(field: string, ids: Iterable<string>) {
  const groups = [];
  for (const id of ids) {
    if (!id.startsWith(field + ":")) continue;
    const suffix = id.slice(field.length + 1);
    if (/^\d+$/.test(suffix)) groups.push(Number(suffix));
  }
  return groups;
}

async function decodeParts(
  parts: ReadonlyMap<string, string>,
  remote?: { ids: string[]; read: (id: string) => Promise<string> },
): Promise<unknown> {
  const header = parts.get("header");
  const footer = parts.get("footer");
  if (header === undefined || footer === undefined) return undefined;
  if (footer !== `},"version":${PANEL_STATE_VERSION}}`) {
    return parseJson([...parts.values()].join(""));
  }
  const metadata = parseJson(header + footer) as { state?: Record<string, unknown> } | undefined;
  if (!metadata?.state || typeof metadata.state !== "object" || Array.isArray(metadata.state)) {
    return undefined;
  }
  for (const field of catalogFields) {
    if (!parts.has(field)) continue;
    if (remote) {
      metadata.state[field] = PanelPathCatalog.fromStoredGroups(groupIds(field, remote.ids), (id) =>
        remote.read(`${field}:${id}`),
      );
      continue;
    }
    const fragments = catalogFragments(field, parts);
    const catalog = parts.has(field + ":hashed")
      ? PanelPathCatalog.fromEncodedGroups(fragments)
      : await PanelPathCatalog.fromFragments(fragments.values());
    if (!catalog) return undefined;
    metadata.state[field] = catalog;
  }
  return metadata;
}

export function createBrowserPanelBackingStorage(getLocal: () => Storage, indexed: IDBFactory) {
  const fallback = createPersistOverflowStorage(getLocal, indexed);
  const storage = createPersistJsonPartsStorage(getLocal, indexed, fallback);
  const serialize = createPanelSerializer();
  return {
    ...storage,
    async read(key: string) {
      if (!storage.hasParts(key)) {
        const raw = await fallback.getItem(key);
        return raw === null ? null : parseJson(raw);
      }
      const snapshot = await storage.readSnapshot(key, (ids) => {
        const indexedFields = catalogFields.every(
          (field) => !ids.includes(field) || ids.includes(field + ":hashed"),
        );
        return indexedFields ? ids.filter((id) => !/:\d+$/.test(id)) : ids;
      });
      if (!snapshot) return undefined;
      const { ids, parts } = snapshot;
      if (parts.size === ids.length) return decodeParts(parts);
      if (parts.get("footer") !== `},"version":${PANEL_STATE_VERSION}}`) {
        const full = await storage.readParts(key);
        return full ? decodeParts(full) : undefined;
      }
      return decodeParts(parts, { ids, read: (id) => storage.readPart(key, id) });
    },
    write(key: string, value: StorageValue<WritablePanelState>) {
      const {
        expandedPathsByWorkspace,
        diffCollapsedFoldersByWorkspace,
        collapsedFilePathsByWorkspace,
        ...metadata
      } = value.state;
      const parts = new Map<string, string | undefined>([
        ["header", '{"state":' + JSON.stringify(metadata).slice(0, -1)],
      ]);
      let hasFields = Object.values(metadata).some((field) => field !== undefined);
      let length = 0;
      for (const [field, catalog] of [
        ["expandedPathsByWorkspace", expandedPathsByWorkspace],
        ["diffCollapsedFoldersByWorkspace", diffCollapsedFoldersByWorkspace],
        ["collapsedFilePathsByWorkspace", collapsedFilePathsByWorkspace],
      ] as const) {
        if (catalog === undefined) continue;
        parts.set(field, `${hasFields ? "," : ""}"${field}":{`);
        hasFields = true;
        if (catalog instanceof PanelPathCatalog) parts.set(field + ":hashed", "");
        const fragments =
          catalog instanceof PanelPathCatalog
            ? catalog.fragments()!
            : new Map([[0, JSON.stringify(catalog).slice(1, -1)]]);
        let first = true;
        for (const [id, fragment] of fragments) {
          if (!first) parts.set(`${field}:separator:${id}`, ",");
          parts.set(`${field}:${id}`, fragment);
          first = false;
          length += fragment?.length ?? 0;
        }
        parts.set(field + ":end", "}");
      }
      parts.set("footer", value.version === undefined ? "}}" : `},"version":${value.version}}`);
      return length >= PARTS_THRESHOLD ||
        storage.hasParts(key) ||
        [...parts.values()].includes(undefined)
        ? storage.writeParts(key, parts)
        : fallback.setItem(key, serialize(value));
    },
  };
}
