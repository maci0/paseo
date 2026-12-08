import type { StateStorage } from "zustand/middleware";

const PARTS_MARKER = "@paseo:json-parts:indexeddb";
const PARTS_STORE = "parts";
type LocalStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
interface Manifest {
  revision: string;
  ids: string[];
}

function resultOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  const completion = new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
  });
  // A failed request can exit before the caller awaits the transaction itself.
  void completion.catch(() => undefined);
  return completion;
}

export function createPersistJsonPartsStorage(
  getLocal: () => LocalStorage,
  indexed: IDBFactory,
  fallback: StateStorage,
) {
  let opening: Promise<IDBDatabase> | undefined;
  const saved = new Map<string, { revision: string; parts: ReadonlyMap<string, string> }>();

  function open() {
    if (!opening) {
      const request = indexed.open("paseo-json-parts", 1);
      request.addEventListener("upgradeneeded", () =>
        request.result.createObjectStore(PARTS_STORE),
      );
      opening = resultOf(request).catch((error: unknown) => {
        opening = undefined;
        throw error;
      });
    }
    return opening;
  }

  async function readParts(key: string): Promise<ReadonlyMap<string, string> | null> {
    const db = await open();
    const store = db.transaction(PARTS_STORE).objectStore(PARTS_STORE);
    const manifest: Manifest | undefined = await resultOf(store.get(key));
    if (!manifest) return null;
    const values = await Promise.all(manifest.ids.map((id) => resultOf(store.get([key, id]))));
    if (!values.every((value) => typeof value === "string")) return null;
    const parts = new Map<string, string>(manifest.ids.map((id, index) => [id, values[index]]));
    saved.set(key, { revision: manifest.revision, parts });
    return parts;
  }

  function hasParts(key: string) {
    return getLocal().getItem(key) === PARTS_MARKER;
  }

  return {
    hasParts,
    readParts,
    async getItem(key: string) {
      if (!hasParts(key)) return fallback.getItem(key);
      const parts = await readParts(key);
      return parts ? [...parts.values()].join("") : null;
    },
    setItem: (key: string, value: string) => fallback.setItem(key, value),
    async writeParts(key: string, parts: ReadonlyMap<string, string>) {
      const local = getLocal();
      const before = local.getItem(key);
      const db = await open();
      const transaction = db.transaction(PARTS_STORE, "readwrite");
      const done = committed(transaction);
      const store = transaction.objectStore(PARTS_STORE);
      const manifest: Manifest | undefined = await resultOf(store.get(key));
      const last = saved.get(key);
      const previous = last?.revision === manifest?.revision ? last?.parts : undefined;
      const revision = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
      for (const [id, part] of parts) {
        if (previous?.get(id) !== part) store.put(part, [key, id]);
      }
      for (const id of manifest?.ids ?? []) {
        if (!parts.has(id)) store.delete([key, id]);
      }
      store.put({ revision, ids: [...parts.keys()] }, key);
      await done;
      if (local.getItem(key) === before) local.setItem(key, PARTS_MARKER);
      saved.set(key, { revision, parts });
    },
    async removeItem(key: string) {
      const hadParts = getLocal().getItem(key) === PARTS_MARKER;
      await fallback.removeItem(key);
      saved.delete(key);
      if (!hadParts && !opening) return;
      const db = await open();
      const transaction = db.transaction(PARTS_STORE, "readwrite");
      const done = committed(transaction);
      const store = transaction.objectStore(PARTS_STORE);
      const manifest: Manifest | undefined = await resultOf(store.get(key));
      for (const id of manifest?.ids ?? []) store.delete([key, id]);
      store.delete(key);
      await done;
    },
  };
}
