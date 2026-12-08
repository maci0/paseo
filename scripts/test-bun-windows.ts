import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { smokeDirectoryPlugin } from "./test-bun-plugin";

assert.equal(process.platform, "win32");
const dist = path.resolve(import.meta.dir, "../dist");
const info = JSON.parse(readFileSync(path.join(dist, "paseo-bun/build-info.json"), "utf8"));
assert.equal(info.mode, "native-aot");
assert.equal(info.trim, true);
const archive = path.join(dist, info.archive);
assert.equal(
  createHash("sha256").update(readFileSync(archive)).digest("hex"),
  readFileSync(archive + ".sha256", "utf8")
    .trim()
    .split(/\s+/)[0],
);
const temporary = mkdtempSync(path.join(tmpdir(), "paseo-aot-"));
assert.equal(
  spawnSync(path.join(process.env.SystemRoot!, "System32/tar.exe"), [
    "-xzf",
    archive,
    "-C",
    temporary,
  ]).status,
  0,
);
const binary = path.join(temporary, "paseo-bun/paseo-bun.exe");
const home = path.join(temporary, "home");
const { mkdirSync } = await import("node:fs");
mkdirSync(home);
const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
const address = `127.0.0.1:${listener.port}`;
listener.stop(true);
writeFileSync(
  path.join(home, "config.json"),
  JSON.stringify({
    version: 1,
    pluginsEnabled: true,
    daemon: { listen: address, relay: { enabled: false }, mcp: { enabled: false } },
    features: {
      webUi: { enabled: true },
      dictation: { enabled: false },
      voiceMode: { enabled: false },
    },
  }),
);
const env = {
  ...process.env,
  HOME: temporary,
  USERPROFILE: temporary,
  PASEO_HOME: home,
  PATH: path.join(process.env.SystemRoot!, "System32"),
  NODE_ENV: "production",
};
function cli(args: string[], allowFailure = false) {
  const result = spawnSync(binary, args, { env, cwd: temporary, encoding: "utf8", timeout: 45000 });
  if (!allowFailure)
    assert.equal(
      result.status,
      0,
      `${args.join(" ")}: ${result.stderr}\n${result.stdout}\n${result.error ?? ""}`,
    );
  return result.stdout.trim();
}
let uiHost: ReturnType<typeof spawn> | null = null;
try {
  assert.equal(cli(["--version"]), info.upstreamVersion);
  cli(["daemon", "start", "--home", home, "--timeout", "30"]);
  assert.deepEqual(JSON.parse(cli(["--host", address, "ls", "--json"])), []);
  cli(["--host", address, "provider", "ls", "--json"]);
  uiHost = spawn(binary, ["ui-host", "--port", "0", "--daemon-url", `http://${address}`], {
    env,
    cwd: temporary,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = await new Promise<{ url: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("AOT UI host timed out")), 15000);
    let output = "";
    uiHost!.once("error", reject);
    uiHost!.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`AOT UI host exited ${code}`));
    });
    uiHost!.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    uiHost!.stdout!.on("data", (chunk) => {
      output += chunk;
      for (const line of output.split("\n")) {
        try {
          const data = JSON.parse(line);
          if (data.type === "paseo-ui-ready") {
            clearTimeout(timer);
            resolve(data);
          }
        } catch {}
      }
    });
  });
  assert.equal((await (await fetch(ready.url + "/__paseo_ui/health")).json()).framework, "elysia");
  assert.deepEqual(JSON.parse(cli(["--host", new URL(ready.url).host, "ls", "--json"])), []);
  assert.equal((await fetch(`http://${address}/`)).status, 200);
  smokeDirectoryPlugin(cli, temporary, address);
  const terminal = JSON.parse(
    cli(["--host", address, "terminal", "create", "--cwd", temporary, "--json"]),
  );
  cli([
    "--host",
    address,
    "terminal",
    "send-keys",
    terminal.id,
    "echo paseo-aot-terminal-^ok",
    "Enter",
  ]);
  let output = "";
  for (let i = 0; i < 30; i++) {
    output = cli(["--host", address, "terminal", "capture", terminal.id]);
    if (output.includes("paseo-aot-terminal-ok")) break;
    await Bun.sleep(100);
  }
  assert.match(output, /paseo-aot-terminal-ok/);
  cli(["--host", address, "terminal", "kill", terminal.id]);
  console.log(
    "PASS Windows relocated native AOT CLI, daemon, providers, directory plugin installation, web assets and ConPTY",
  );
} catch (error) {
  console.error("Windows native smoke failure:", error);
  for (const name of ["daemon.log", "terminal-worker.log"]) {
    try {
      console.error(name, readFileSync(path.join(home, name), "utf8").slice(-16000));
    } catch {}
  }
  throw error;
} finally {
  if (uiHost && uiHost.exitCode === null) {
    uiHost.kill();
    await new Promise<void>((resolve) => uiHost!.once("exit", () => resolve()));
  }
  cli(["daemon", "stop", "--home", home, "--force", "--timeout", "10"], true);
  rmSync(temporary, { recursive: true, force: true });
}
