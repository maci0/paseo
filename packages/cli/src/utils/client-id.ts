import { ensurePrivateDirectory } from "@getpaseo/server/daemon-files";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

function normalizeClientId(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function generateClientId(): string {
  return `cid_${randomUUID().replace(/-/g, "")}`;
}

async function readExistingClientId(clientSessionKeyFile: string): Promise<string | null> {
  try {
    return normalizeClientId(await readFile(clientSessionKeyFile, "utf8"));
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
    return null;
  }
}

export async function getOrCreateCliClientId(home: string): Promise<string> {
  const clientSessionKeyFile = join(home, "cli-client-id");

  const existing = await readExistingClientId(clientSessionKeyFile);
  if (existing) {
    return existing;
  }

  const nextValue = generateClientId();
  ensurePrivateDirectory(home);
  try {
    // Exclusive create: the first CLI process to claim the file fixes the id
    // for every other process. A plain writeFile lets two racing processes
    // each keep the id they generated (and truncate each other's write).
    await writeFile(clientSessionKeyFile, nextValue, { mode: 0o600, flag: "wx" });
    return nextValue;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "EEXIST") {
      throw error;
    }
    const winner = await readExistingClientId(clientSessionKeyFile);
    if (!winner) {
      throw new Error(`CLI client id file exists but is empty: ${clientSessionKeyFile}`, {
        cause: error,
      });
    }
    return winner;
  }
}
