import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import { buildRelayWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";
import { buildDaemonWebSocketUrl } from "@getpaseo/protocol/daemon-endpoints";

const OFFER = {
  serverId: "srv_ETXtcjYRGrCI",
  daemonPublicKeyB64: "12yCG8sqNumkwHMOQyRM/vMXfPc6nb430pj27sfARBc=",
  relay: { endpoint: "relay.paseo.sh:443" },
};

const DIRECT_ENDPOINT = "localhost:6767";
const daemonUrl = process.env.DAEMON_URL ?? "ws://localhost:6767/ws";
const PING_COUNT = 20;
const WARMUP_COUNT = 3;

async function connectClient(
  label: string,
  config: Omit<DaemonClientConfig, "clientId"> & { clientId?: string },
): Promise<DaemonClient> {
  const client = new DaemonClient({
    ...config,
    clientId: config.clientId ?? `relay-bench-${label.toLowerCase()}-${Date.now()}`,
  });

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`${label}: connect timeout`)), 15_000);
    const unsub = client.on("status", (msg) => {
      if (msg.type === "status") {
        clearTimeout(timeout);
        unsub();
        resolve();
      }
    });
    client.connect().catch(reject);
  });

  return client;
}

interface PingSamples {
  results: number[];
  serverProcessing: number[];
}

async function collectPings(client: DaemonClient, count: number): Promise<PingSamples> {
  const results: number[] = [];
  const serverProcessing: number[] = [];
  for (let i = 0; i < count; i++) {
    const result = await client.ping({ timeoutMs: 10_000 });
    results.push(result.rttMs);
    serverProcessing.push(result.serverSentAt - result.serverReceivedAt);
    // Small delay between pings to avoid batching effects
    await new Promise((r) => setTimeout(r, 100));
  }
  return { results, serverProcessing };
}

function printPings(label: string, samples: PingSamples, warmup: number): void {
  const { results, serverProcessing } = samples;
  if (results.length === 0) {
    throw new Error(
      `${label}: zero ping samples — refusing to report latency for work that never ran`,
    );
  }
  const sorted = [...results].sort((a, b) => a - b);
  const avg = results.reduce((a, b) => a + b, 0) / results.length;
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];

  console.log(`\n${label}:`);
  console.log(`  samples: ${results.length} (after ${warmup} warmup)`);
  console.log(`  min: ${min}ms`);
  console.log(`  max: ${max}ms`);
  console.log(`  avg: ${avg.toFixed(1)}ms`);
  console.log(`  p50: ${p50}ms`);
  console.log(`  p95: ${p95}ms`);
  console.log(`  all: [${results.join(", ")}]`);

  // Server-side processing time (serverSentAt - serverReceivedAt)
  const avgServerProcessing = serverProcessing.reduce((a, b) => a + b, 0) / serverProcessing.length;
  console.log(`  server processing avg: ${avgServerProcessing.toFixed(1)}ms`);
  console.log(`  server processing: [${serverProcessing.join(", ")}]`);
}

async function main() {
  console.log("=== Relay Latency Measurement ===\n");
  console.log(`Daemon: ${daemonUrl}`);
  console.log(
    "Relay endpoint: relay.paseo.sh:443 (production exit; set RELAY_ENDPOINT is not wired - see OFFER)",
  );

  // Refuse before measuring: an unreachable daemon used to leave every ping
  // loop empty and still print "Median: NaN" as if it were a latency.
  const probe = new DaemonClient({ url: daemonUrl, clientId: `relay-bench-probe-${Date.now()}` });
  try {
    await probe.connect();
    await probe.ping({ timeoutMs: 5000 });
  } catch (err) {
    throw new Error(
      `Daemon at ${daemonUrl} is not reachable (${err instanceof Error ? err.message : String(err)}); refusing to report relay latency`,
      { cause: err },
    );
  } finally {
    probe.close().catch(() => undefined);
  }

  // Measure direct connection
  console.log("Connecting direct...");
  const directClient = await connectClient("Direct", {
    url: buildDaemonWebSocketUrl(DIRECT_ENDPOINT, { useTls: false }),
  });

  // Measure relay connection
  console.log("\nConnecting via relay...");
  const relayUrl = buildRelayWebSocketUrl({
    endpoint: OFFER.relay.endpoint,
    useTls: true,
    serverId: OFFER.serverId,
    role: "client",
  });

  const relayClient = await connectClient("Relay", {
    url: relayUrl,
    e2ee: {
      enabled: true,
      daemonPublicKeyB64: OFFER.daemonPublicKeyB64,
    },
  });

  // Warm up both sides, then interleave rounds: measuring all direct pings,
  // then all relay pings, attributes drift in relay/network/daemon load
  // between the blocks to the transport instead of the machine.
  for (let i = 0; i < WARMUP_COUNT; i++) {
    await directClient.ping({ timeoutMs: 10_000 });
    await relayClient.ping({ timeoutMs: 10_000 });
  }
  const directSamples: PingSamples = { results: [], serverProcessing: [] };
  const relaySamples: PingSamples = { results: [], serverProcessing: [] };
  for (let round = 0; round < PING_COUNT; round++) {
    const directRound = await collectPings(directClient, 1);
    directSamples.results.push(...directRound.results);
    directSamples.serverProcessing.push(...directRound.serverProcessing);
    const relayRound = await collectPings(relayClient, 1);
    relaySamples.results.push(...relayRound.results);
    relaySamples.serverProcessing.push(...relayRound.serverProcessing);
  }

  printPings("Direct (localhost:6767)", directSamples, WARMUP_COUNT);
  printPings("Relay (relay.paseo.sh:443)", relaySamples, WARMUP_COUNT);

  // Measure raw WebSocket to relay (no E2EE, no daemon, just WS open+close timing)
  console.log("\nMeasuring raw WebSocket connect time to relay...");
  const wsConnectTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = Date.now();
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(
      `wss://relay.paseo.sh/ws?serverId=latency_probe_${Date.now()}&role=client&clientId=probe_${i}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => {
        wsConnectTimes.push(Date.now() - start);
        ws.close();
        resolve();
      });
      ws.on("error", reject);
      setTimeout(() => reject(new Error("ws connect timeout")), 5000);
    });
  }
  console.log(`  Raw WS connect times: [${wsConnectTimes.join(", ")}]ms`);

  await directClient.close();
  await relayClient.close();

  console.log("\nDone.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
