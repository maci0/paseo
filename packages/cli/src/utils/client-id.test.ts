import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { getOrCreateCliClientId } from "./client-id.js";

const homes: string[] = [];

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "paseo-cli-client-id-"));
  homes.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

describe("getOrCreateCliClientId", () => {
  test("creates the id once and returns it afterwards", async () => {
    const home = await makeHome();
    const first = await getOrCreateCliClientId(home);
    expect(first).toMatch(/^cid_[0-9a-f]{32}$/);
    await expect(getOrCreateCliClientId(home)).resolves.toBe(first);
    await expect(readFile(join(home, "cli-client-id"), "utf8")).resolves.toBe(first);
  });

  test("concurrent callers all receive the same id", async () => {
    const home = await makeHome();
    const ids = await Promise.all(Array.from({ length: 16 }, () => getOrCreateCliClientId(home)));
    expect(new Set(ids).size).toBe(1);
    await expect(readFile(join(home, "cli-client-id"), "utf8")).resolves.toBe(ids[0]);
  });
});
