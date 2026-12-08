import { expect, test } from "vitest";
import { DirectoryPage } from "./directory-page.js";

test("an exact-name cursor advances through names that collate equally", () => {
  const compare = () => 0;
  const entry = (name: string) => ({
    name,
    path: name,
    kind: "file" as const,
    size: 0,
    modifiedAt: "2026-01-01T00:00:00.000Z",
  });
  const entries = ["é", "f", "e\u0301"].map(entry);
  const first = new DirectoryPage({ limit: 1 }, compare);
  for (const value of entries) first.add(value);
  const page = first.finish();
  expect(page.entries.map((value) => value.name)).toEqual(["e\u0301"]);
  expect(page.next?.name).toBe("e\u0301");

  const second = new DirectoryPage({ limit: 2, after: page.next ?? undefined }, compare);
  for (const value of entries) second.add(value);
  expect(second.finish()).toEqual({ entries: [entry("f"), entry("é")], next: null });
});
