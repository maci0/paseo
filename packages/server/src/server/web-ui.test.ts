import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import pino from "pino";

import { createWebUiMiddleware } from "./web-ui.js";

const logger = pino({ level: "silent" });

interface ResponseSnapshot {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function readResponseBody(res: http.IncomingMessage): Promise<string> {
  let body = "";
  res.on("data", (chunk: Buffer) => {
    // Byte-preserving decode so compressed bodies survive the round trip;
    // ASCII fixtures are unaffected.
    body += chunk.toString("binary");
  });
  await once(res, "end");
  return body;
}

async function request(
  app: express.Application,
  method: string,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<ResponseSnapshot> {
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Server did not bind to a TCP port");
  }

  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: requestPath,
          method,
          headers: { host: `localhost:${address.port}`, ...headers },
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    });

    const body = await readResponseBody(res);
    return {
      status: res.statusCode ?? 0,
      headers: res.headers,
      body,
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createApp(options: { enabled: boolean; distDir: string | null }): express.Application {
  const app = express();
  app.use(
    createWebUiMiddleware({
      enabled: options.enabled,
      distDir: options.distDir,
      label: "test-label",
      logger,
    }),
  );
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/mcp", (_req, res) => res.json({ mcp: true }));
  app.get("/mcp/test", (_req, res) => res.json({ mcp: true }));
  app.get("/_internal/mcp/agents", (_req, res) => res.json({ mcp: true }));
  return app;
}

describe("daemon web UI route module", () => {
  let tempRoot: string;
  let distDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-web-ui-"));
    distDir = path.join(tempRoot, "dist");
    await mkdir(path.join(distDir, "_expo", "static", "js", "web"), { recursive: true });

    await writeFile(
      path.join(distDir, "index.html"),
      "<!DOCTYPE html><html><head></head><body>app</body></html>",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js"),
      "console.log('uncompressed');",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.br"),
      "console.log('brotli');",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.gz"),
      "console.log('gzip');",
    );
    await writeFile(path.join(distDir, "styles.css"), "body { color: red; }");
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  test("returns 404 when web UI is disabled", async () => {
    const app = createApp({ enabled: false, distDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
    expect(res.body).toBe("");
  });

  test("returns 404 when dist directory is missing", async () => {
    const app = createApp({ enabled: true, distDir: path.join(tempRoot, "missing") });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
  });

  test("serves index.html with injected initial connection hint", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain('"listen":"localhost:');
    expect(res.body).toContain('"useTls":false');
    expect(res.body).toContain('"label":"test-label"');
  });

  test("injects hint before closing head tag", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/index.html");

    expect(res.body).toMatch(/window\.__PASEO_INITIAL_DAEMON_CONNECTION__.*<\/head>/);
  });

  test("escapes the injected host hint for inline script safety", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/", {
      host: "evil.test</script><script>alert(1)</script>",
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("evil.test\\u003C/script\\u003E");
    expect(res.body).not.toContain("evil.test</script>");
  });

  test.each(["/_expo/static/js/web/index-stale0000000000.js", "/missing-icon.png"])(
    "returns 404 instead of index.html for missing file %s",
    async (requestPath) => {
      const app = createApp({ enabled: true, distDir });
      const res = await request(app, "GET", requestPath);
      expect(res.status).toBe(404);
      expect(res.body).toBe("");
    },
  );

  test("falls back to index.html for SPA deep links", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/h/some-server-id/agent/123");

    expect(res.status).toBe(200);
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain("app");
  });

  test.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/_internal/mcp/agents",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ])("returns a JSON 404 instead of the SPA for missing %s", async (requestPath) => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", requestPath);

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
  });

  test("serves well-known files that exist in the dist directory", async () => {
    await mkdir(path.join(distDir, ".well-known"), { recursive: true });
    await writeFile(path.join(distDir, ".well-known", "security.json"), '{"ok":true}');
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/.well-known/security.json");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.body).toBe('{"ok":true}');
  });

  test("serves static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(res.body).toBe("body { color: red; }");
  });

  test("selects brotli precompressed asset when accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "br, gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.body).toBe("console.log('brotli');");
  });

  test("selects gzip precompressed asset when brotli is not accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body).toBe("console.log('gzip');");
  });

  test.each([
    ["br;q=0, gzip", "gzip"],
    ["br;Q=0, gzip", "gzip"],
    ["br;q=0.2, gzip;q=0.8", "gzip"],
    ["gzip, deflate, br", "br"],
    ["br;q=0, *;q=0.5", "gzip"],
    ["gzip;q=0", undefined],
    ["identity, br;q=0.5", undefined],
    ["x-brotli", undefined],
  ])("negotiates a static asset for Accept-Encoding: %s", async (header, expected) => {
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": header,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe(expected);
    expect(res.headers.vary).toBe("Accept-Encoding");
  });

  test("serves an available gzip asset when the preferred Brotli file is missing", async () => {
    await writeFile(path.join(distDir, "styles.css.gz"), "compressed css");
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/styles.css", {
      "accept-encoding": "br, gzip;q=0.8, identity;q=0",
    });

    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body).toBe("compressed css");
  });

  test("rejects a static asset request when every available encoding is excluded", async () => {
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "HEAD", "/styles.css", {
      "accept-encoding": "gzip, identity;q=0",
    });

    expect(res.status).toBe(406);
    expect(res.headers.vary).toBe("Accept-Encoding");
  });

  test("falls back to uncompressed asset when no encoding is accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.body).toBe("console.log('uncompressed');");
  });

  test("serves index.html compressed when brotli is accepted", async () => {
    const { brotliDecompressSync } = await import("node:zlib");
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/", { "accept-encoding": "br, gzip" });
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(brotliDecompressSync(Buffer.from(res.body, "binary")).toString("utf-8")).toContain(
      "window.__PASEO_INITIAL_DAEMON_CONNECTION__",
    );
  });

  test("serves index.html uncompressed when no encoding accepted", async () => {
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
  });

  test("does not catch /api/* paths", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"ok":true}');
  });

  test.each(["/mcp", "/mcp/test", "/_internal/mcp/agents"])("does not catch %s", async (route) => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", route);

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"mcp":true}');
  });

  test("returns 404 for /public/* paths", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/public/asset.txt");

    expect(res.status).toBe(404);
  });

  test("sets no-cache headers for index.html", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/");

    expect(res.headers["cache-control"]).toBe(
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
  });

  test("sets immutable caching for hashed assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  test("sets immutable caching for dot-hash assets at end of stem", async () => {
    await writeFile(path.join(distDir, "main.abc123def456.css"), "body{}");
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/main.abc123def456.css");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  test("sets no-cache for unhashed static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  test("sets immutable caching for the hashed mermaid runtime", async () => {
    await writeFile(
      path.join(distDir, "mermaid-runtime-df62ba4d40af467a.html"),
      "<html>runtime</html>",
    );
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/mermaid-runtime-df62ba4d40af467a.html");

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers["vary"]).toContain("Accept-Encoding");
  });

  test("answers 304 for If-None-Match on static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const first = await request(app, "GET", "/styles.css");
    expect(first.status).toBe(200);
    expect(first.headers["content-length"]).toBe(String(first.body.length));
    expect(first.headers["etag"]).toBeTruthy();
    expect(first.headers["last-modified"]).toBeTruthy();

    const res = await request(app, "GET", "/styles.css", {
      "if-none-match": first.headers["etag"] as string,
    });
    expect(res.status).toBe(304);
    expect(res.body).toBe("");
  });

  test("answers 304 for If-Modified-Since on static assets", async () => {
    const app = createApp({ enabled: true, distDir });
    const first = await request(app, "GET", "/styles.css");

    const res = await request(app, "GET", "/styles.css", {
      "if-modified-since": first.headers["last-modified"] as string,
    });
    expect(res.status).toBe(304);
    expect(res.body).toBe("");
  });

  test("re-sends the body for a stale ETag on static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/styles.css", {
      "if-none-match": '"stale"',
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("body { color: red; }");
  });

  test("sets Content-Length on HEAD for static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "HEAD", "/styles.css");

    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String("body { color: red; }".length));
    expect(res.headers["etag"]).toBeTruthy();
  });

  test("only handles GET and HEAD requests", async () => {
    const app = createApp({ enabled: true, distDir });
    app.post("/", (_req, res) => res.json({ posted: true }));

    const res = await request(app, "POST", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"posted":true}');
  });

  test("responds to HEAD without a body", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "HEAD", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });

  test("sets Content-Length on index.html and invalidates cache when index.html changes", async () => {
    const { brotliDecompressSync } = await import("node:zlib");
    const app = createApp({ enabled: true, distDir });

    const first = await request(app, "GET", "/", { host: "a.example.test:8080" });
    expect(first.status).toBe(200);
    expect(first.headers["content-length"]).toBe(String(Buffer.byteLength(first.body, "utf-8")));
    expect(first.headers["transfer-encoding"]).toBeUndefined();
    expect(first.body).toContain('"listen":"a.example.test:8080"');

    const secondHost = await request(app, "GET", "/", { host: "b.example.test:9090" });
    expect(secondHost.status).toBe(200);
    expect(secondHost.body).toContain('"listen":"b.example.test:9090"');
    expect(secondHost.body).not.toContain("a.example.test");

    const brFirst = await request(app, "GET", "/", {
      host: "a.example.test:8080",
      "accept-encoding": "br",
    });
    expect(brFirst.status).toBe(200);
    expect(brFirst.headers["content-encoding"]).toBe("br");
    expect(brFirst.headers["content-length"]).toBe(String(brFirst.body.length));

    await writeFile(
      path.join(distDir, "index.html"),
      "<!DOCTYPE html><html><HEAD></HEAD><body>updated-app-v2</body></html>",
    );

    const updated = await request(app, "GET", "/", { host: "a.example.test:8080" });
    expect(updated.status).toBe(200);
    expect(updated.body).toContain("updated-app-v2");
    expect(updated.body).toMatch(/window\.__PASEO_INITIAL_DAEMON_CONNECTION__.*<\/head>/);

    const brUpdated = await request(app, "GET", "/", {
      host: "a.example.test:8080",
      "accept-encoding": "br",
    });
    expect(brUpdated.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(Buffer.from(brUpdated.body, "binary")).toString("utf-8")).toContain(
      "updated-app-v2",
    );
  });

  test("prepends connection hint when index.html has no closing head tag", async () => {
    await writeFile(path.join(distDir, "index.html"), "<html><body>no-head</body></html>");
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(200);
    expect(res.body.startsWith("<script>window.__PASEO_INITIAL_DAEMON_CONNECTION__=")).toBe(true);
    expect(res.body).toContain("no-head");
  });

  test("caches hashed static assets with Content-Length and invalidates on file change", async () => {
    const assetPath = path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js");
    const app = createApp({ enabled: true, distDir });

    const first = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");
    expect(first.status).toBe(200);
    expect(first.headers["content-length"]).toBe(String("console.log('uncompressed');".length));
    expect(first.headers["transfer-encoding"]).toBeUndefined();
    expect(first.body).toBe("console.log('uncompressed');");

    const hit = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");
    expect(hit.status).toBe(200);
    expect(hit.body).toBe("console.log('uncompressed');");

    await writeFile(assetPath, "console.log('updated-uncompressed-payload');");
    const refreshed = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toBe("console.log('updated-uncompressed-payload');");
  });

  test("streams hashed static assets larger than the in-memory entry cap with Content-Length", async () => {
    const largePayload = Buffer.alloc(4 * 1024 * 1024 + 128, 0x61);
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "chunk-fedcba9876543210.js"),
      largePayload,
    );
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/chunk-fedcba9876543210.js");

    expect(res.status).toBe(200);
    expect(res.headers["content-length"]).toBe(String(largePayload.byteLength));
    expect(res.headers["transfer-encoding"]).toBeUndefined();
    expect(res.body.length).toBe(largePayload.byteLength);
  });
});
