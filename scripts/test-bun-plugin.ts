import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export function smokeDirectoryPlugin(
  cli: (args: string[]) => string,
  temporary: string,
  address: string,
): void {
  const id = "bun-aot-smoke";
  const directory = path.join(temporary, id);
  mkdirSync(directory);
  writeFileSync(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: ">=0.8.0" } }),
  );
  writeFileSync(
    path.join(directory, "index.server.ts"),
    "export default function activate() { return () => {} }\n",
  );

  const installed = JSON.parse(cli(["--host", address, "plugin", "install", directory, "--json"]));
  assert.equal(installed.id, id);
  cli(["--host", address, "plugin", "remove", id, "--json"]);
}
