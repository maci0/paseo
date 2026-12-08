import type { StorageValue } from "zustand/middleware";
import { createPersistJsonPartsStorage } from "../../storage/persist-json-parts";
import { createPersistOverflowStorage } from "../../storage/persist-overflow";
import { PanelPathCatalog } from "./path-catalog";
import { createPanelSerializer, type WritablePanelState } from "./state";

const PARTS_THRESHOLD = 2_000_000;

export function createBrowserPanelBackingStorage(getLocal: () => Storage, indexed: IDBFactory) {
  const fallback = createPersistOverflowStorage(getLocal, indexed);
  const storage = createPersistJsonPartsStorage(getLocal, indexed, fallback);
  const serialize = createPanelSerializer();
  return {
    ...storage,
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
