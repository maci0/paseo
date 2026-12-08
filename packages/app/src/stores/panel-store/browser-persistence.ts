import { z } from "zod";
import type { StorageValue } from "zustand/middleware";
import { createPersistJsonPartsStorage } from "../../storage/persist-json-parts";
import { createPersistOverflowStorage } from "../../storage/persist-overflow";
import { PanelPathCatalog } from "./path-catalog";
import { createPanelSerializer, PANEL_STATE_VERSION, type WritablePanelState } from "./state";

const PARTS_THRESHOLD = 2_000_000;
const pathRecord = z.record(z.string(), z.array(z.string()));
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

function* decodeCatalog(field: string, parts: ReadonlyMap<string, string>) {
  for (const [key, part] of parts) {
    if (!key.startsWith(field + ":")) continue;
    const group = key.slice(field.length + 1);
    if (!/^\d+$/.test(group)) continue;
    yield pathRecord.parse(parseJson(`{${part}}`));
  }
}

function decodeParts(parts: ReadonlyMap<string, string>): unknown {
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
  try {
    for (const field of catalogFields) {
      if (parts.has(field))
        metadata.state[field] = PanelPathCatalog.fromRecords(decodeCatalog(field, parts));
    }
  } catch (error) {
    if (error instanceof z.ZodError) return undefined;
    throw error;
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
      const parts = await storage.readParts(key);
      return parts ? decodeParts(parts) : undefined;
    },
    write(key: string, value: StorageValue<WritablePanelState>) {
      const {
        expandedPathsByWorkspace,
        diffCollapsedFoldersByWorkspace,
        collapsedFilePathsByWorkspace,
        ...metadata
      } = value.state;
      const parts = new Map([["header", '{"state":' + JSON.stringify(metadata).slice(0, -1)]]);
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
        const fragments =
          catalog instanceof PanelPathCatalog
            ? catalog.fragments()!
            : new Map([[0, JSON.stringify(catalog).slice(1, -1)]]);
        let first = true;
        for (const [id, fragment] of fragments) {
          if (!first) parts.set(`${field}:separator:${id}`, ",");
          parts.set(`${field}:${id}`, fragment);
          first = false;
          length += fragment.length;
        }
        parts.set(field + ":end", "}");
      }
      parts.set("footer", value.version === undefined ? "}}" : `},"version":${value.version}}`);
      return length >= PARTS_THRESHOLD || storage.hasParts(key)
        ? storage.writeParts(key, parts)
        : fallback.setItem(key, serialize(value));
    },
  };
}
