import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { createPersistJsonPartsStorage } from "./persist-json-parts";

it("keeps unchanged parts and handles a stale tab publishing a new snapshot", async () => {
  const indexed = new IDBFactory();
  const data = new Map<string, string>();
  const local = {
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, value: string) => {
      data.set(name, value);
    },
    removeItem: (name: string) => {
      data.delete(name);
    },
  };
  const first = createPersistJsonPartsStorage(() => local, indexed, local);
  const second = createPersistJsonPartsStorage(() => local, indexed, local);
  await first.setItem("panel", "legacy");
  expect(await second.getItem("panel")).toBe("legacy");
  await first.writeParts(
    "panel",
    new Map([
      ["left", "A"],
      ["right", "B"],
    ]),
  );
  expect(await second.getItem("panel")).toBe("AB");
  await first.writeParts("panel", new Map([["right", "C"]]));
  expect(await first.getItem("panel")).toBe("C");
  await second.writeParts(
    "panel",
    new Map([
      ["left", "A"],
      ["right", "D"],
    ]),
  );
  expect(await first.getItem("panel")).toBe("AD");
  const indexedOnly = await second.readSnapshot("panel", (ids) =>
    ids.filter((id) => id === "right"),
  );
  expect(indexedOnly?.parts.get("left")).toBeUndefined();
  expect(await second.readPart("panel", "left")).toBe("A");
  await second.writeParts(
    "panel",
    new Map<string, string | undefined>([
      ["left", undefined],
      ["right", "E"],
    ]),
  );
  expect(await first.getItem("panel")).toBe("AE");
  await expect(second.writeParts("panel", new Map([["missing", undefined]]))).rejects.toThrow();
  expect(await first.getItem("panel")).toBe("AE");
  await second.removeItem("panel");
  expect(await first.getItem("panel")).toBeNull();
});
