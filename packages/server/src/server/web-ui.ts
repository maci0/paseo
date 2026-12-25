import { createReadStream, readFileSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { brotliCompress, gzip } from "node:zlib";
import type { Request, RequestHandler, Response } from "express";
import type { Logger } from "pino";

const EXCLUDED_PATH_PREFIXES = ["/api/", "/mcp/", "/_internal/", "/public/"];
const EXCLUDED_PATHS = new Set(["/api", "/mcp", "/_internal", "/public"]);

const INDEX_TEMPLATE_CACHE_MAX_ENTRIES = 16;
const RENDERED_INDEX_CACHE_MAX_ENTRIES = 32;
const STATIC_ASSET_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const STATIC_ASSET_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const STATIC_STREAM_HIGH_WATER_MARK = 256 * 1024;

function isExcludedPath(requestPath: string): boolean {
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (requestPath.startsWith(prefix)) {
      return true;
    }
  }
  return EXCLUDED_PATHS.has(requestPath);
}

// RFC 8615 well-known URIs are machine-read metadata. Clients such as MCP OAuth
// discovery (RFC 9728, RFC 8414) need a 404 for documents the daemon does not
// serve; the SPA's index.html with a 200 reads as malformed metadata.
function isWellKnownPath(requestPath: string): boolean {
  return requestPath === "/.well-known" || requestPath.startsWith("/.well-known/");
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".map": "application/json",
};

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function isHashedAsset(filePath: string): boolean {
  const base = path.basename(filePath);
  // Match content hashes: index-<hash>.js (hash at end of stem) and
  // main.<hash>.css. Expo/Metro emits 32-hex hashes; accept 12+ hex so short
  // numeric suffixes and dates stay out of the immutable bucket.
  return /[-.][0-9a-f]{12,}(?:[-.][^.]+)?$/i.test(base);
}

function isInsideResolvedDir(resolvedTarget: string, resolvedDir: string): boolean {
  return resolvedTarget === resolvedDir || resolvedTarget.startsWith(resolvedDir + path.sep);
}

interface ResolvedTarget {
  resolvedFile: string;
  isIndexHtml: boolean;
  stats: Stats;
}

interface ResolveTargetFileOptions {
  distDir: string;
  resolvedDistDir: string;
  requestPath: string;
  spaFallback: boolean;
}

function resolveTargetFile(options: ResolveTargetFileOptions): ResolvedTarget | null {
  const { distDir, resolvedDistDir, requestPath, spaFallback } = options;
  let filePath: string;
  if (requestPath === "/") {
    filePath = path.join(distDir, "index.html");
  } else {
    const safePath = path.normalize(requestPath).replace(/^(\.\.[/\\])+/, "");
    filePath = path.join(distDir, safePath);
  }

  let fileStat = safeStat(filePath);
  if (fileStat?.isDirectory()) {
    filePath = path.join(filePath, "index.html");
    fileStat = safeStat(filePath);
  }

  if (!fileStat?.isFile()) {
    if (!spaFallback) {
      return null;
    }
    const fallbackPath = path.join(distDir, "index.html");
    if (fallbackPath === filePath) {
      return null;
    }
    filePath = fallbackPath;
    fileStat = safeStat(filePath);
    if (!fileStat?.isFile()) {
      return null;
    }
  }

  const resolvedFile = path.resolve(filePath);
  if (!isInsideResolvedDir(resolvedFile, resolvedDistDir)) {
    return null;
  }

  const isIndexHtml = path.basename(resolvedFile).toLowerCase() === "index.html";
  return { resolvedFile, isIndexHtml, stats: fileStat };
}

function safeStat(filePath: string): Stats | null {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

interface ContentEncodingResult {
  finalFile: string;
  contentEncoding: string | null;
  stats: Stats;
}

function parseUnweightedEncodings(header: string): { br: boolean; gzip: boolean } {
  let acceptsBr = false;
  let acceptsGzip = false;
  const parts = header.split(",");
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!.trim().toLowerCase();
    if (token === "br") {
      acceptsBr = true;
    } else if (token === "gzip") {
      acceptsGzip = true;
    } else if (token === "*") {
      return { br: true, gzip: true };
    }
  }
  return { br: acceptsBr, gzip: acceptsGzip };
}

function resolveContentEncoding(
  { resolvedFile, isIndexHtml, stats }: ResolvedTarget,
  req: Request,
): ContentEncodingResult | null {
  const identity: ContentEncodingResult = {
    finalFile: resolvedFile,
    contentEncoding: null,
    stats,
  };
  const header = req.headers["accept-encoding"];
  if (isIndexHtml || !header) return identity;

  // Browsers list gzip before br. Keep Brotli first unless the client supplies weights.
  if (!header.includes(";")) {
    const accepted = parseUnweightedEncodings(header);
    if (accepted.br) {
      const brFile = `${resolvedFile}.br`;
      const brStat = safeStat(brFile);
      if (brStat?.isFile()) {
        return { finalFile: brFile, contentEncoding: "br", stats: brStat };
      }
    }
    if (accepted.gzip) {
      const gzFile = `${resolvedFile}.gz`;
      const gzStat = safeStat(gzFile);
      if (gzStat?.isFile()) {
        return { finalFile: gzFile, contentEncoding: "gzip", stats: gzStat };
      }
    }
    return identity;
  }

  // Express recognizes only lowercase q, but HTTP weight names are case-insensitive.
  if (header.includes("Q")) {
    req.headers["accept-encoding"] = header.replace(/;\s*Q=/g, ";q=");
  }

  const available = ["br", "gzip", "identity"];
  while (true) {
    const encoding = req.acceptsEncodings(available);
    if (!encoding) return null;
    if (encoding === "identity") return identity;
    const compressedFile = `${resolvedFile}.${encoding === "br" ? "br" : "gz"}`;
    const compressedStat = safeStat(compressedFile);
    if (compressedStat?.isFile()) {
      return { finalFile: compressedFile, contentEncoding: encoding, stats: compressedStat };
    }
    available.splice(available.indexOf(encoding), 1);
  }
}

function resolveNegotiatedEncoding(
  { resolvedFile, stats }: ResolvedTarget,
  req: Parameters<RequestHandler>[0],
): ContentEncodingResult | null {
  const header = req.headers["accept-encoding"];
  if (!header) return { finalFile: resolvedFile, contentEncoding: null, stats };

  if (!header.includes(";")) {
    const accepted = parseUnweightedEncodings(header);
    if (accepted.br) return { finalFile: resolvedFile, contentEncoding: "br", stats };
    if (accepted.gzip) return { finalFile: resolvedFile, contentEncoding: "gzip", stats };
    return { finalFile: resolvedFile, contentEncoding: null, stats };
  }

  if (header.includes("Q")) {
    req.headers["accept-encoding"] = header.replace(/;\s*Q=/g, ";q=");
  }

  const accepted = req.acceptsEncodings("br", "gzip", "identity");
  if (!accepted) return null;
  if (accepted === "identity") return { finalFile: resolvedFile, contentEncoding: null, stats };
  return { finalFile: resolvedFile, contentEncoding: accepted, stats };
}

function setResponseCacheHeaders(res: Response, isIndexHtml: boolean, hashedAsset: boolean): void {
  if (isIndexHtml) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  } else if (hashedAsset) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    res.setHeader("Cache-Control", "no-cache");
  }
}

function fileETag(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

function isNotModified(etag: string, mtime: Date, headers: Record<string, unknown>): boolean {
  const ifNoneMatch = headers["if-none-match"];
  if (typeof ifNoneMatch === "string") {
    return ifNoneMatch
      .split(",")
      .map((value) => value.trim().replace(/^W\//, ""))
      .some((value) => value === "*" || value === etag);
  }
  const ifModifiedSince = headers["if-modified-since"];
  if (typeof ifModifiedSince === "string") {
    const since = Date.parse(ifModifiedSince);
    return !Number.isNaN(since) && Math.floor(mtime.getTime() / 1000) <= Math.floor(since / 1000);
  }
  return false;
}

function getLru<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value !== undefined) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function setLru<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
}

export interface WebUiMiddlewareOptions {
  enabled: boolean;
  distDir: string | null;
  label: string;
  logger: Logger;
}

export function createWebUiMiddleware(options: WebUiMiddlewareOptions): RequestHandler {
  const { enabled, distDir, label, logger } = options;
  const childLogger = logger.child({ module: "web-ui" });
  const resolvedDistDir = distDir ? path.resolve(distDir) : null;

  if (!enabled || !distDir || !resolvedDistDir) {
    childLogger.info(
      { enabled, hasDistDir: !!distDir },
      "Daemon web UI disabled or missing dist directory",
    );
  } else {
    childLogger.info({ distDir }, "Daemon web UI mounted");
  }

  return (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }

    if (isExcludedPath(req.path)) {
      next();
      return;
    }

    if (!enabled || !distDir || !resolvedDistDir) {
      res.status(404).end();
      return;
    }

    serveWebUiFile({ distDir, resolvedDistDir, requestPath: req.path, label, req, res });
  };
}

interface ServeWebUiFileOptions {
  distDir: string;
  resolvedDistDir: string;
  requestPath: string;
  label: string;
  req: Parameters<RequestHandler>[0];
  res: Parameters<RequestHandler>[1];
}

function serveWebUiFile(options: ServeWebUiFileOptions): void {
  const { distDir, resolvedDistDir, requestPath, label, req, res } = options;

  const wellKnown = isWellKnownPath(requestPath);
  // File-shaped paths (missing hashed bundle, stale favicon) get a real 404:
  // serving index.html there makes the browser parse HTML as JS/CSS/image and
  // delays the failure the page needs to show. Extensionless routes keep the
  // SPA fallback for deep links.
  const looksLikeFile = /\.[^/]+$/.test(requestPath);
  const target = resolveTargetFile({
    distDir,
    resolvedDistDir,
    requestPath,
    spaFallback: !wellKnown && !looksLikeFile,
  });
  if (!target) {
    if (wellKnown) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(404).end();
    return;
  }

  const { resolvedFile, isIndexHtml } = target;
  res.vary("Accept-Encoding");
  // Index HTML carries a per-request injected hint, so its precompressed
  // siblings on disk cannot be served. Negotiate the encoding directly and
  // compress the injected body in sendIndexHtml; other assets stay on the
  // precompressed-file path.
  const representation = isIndexHtml
    ? resolveNegotiatedEncoding(target, req)
    : resolveContentEncoding(target, req);
  if (!representation) {
    res.status(406).end();
    return;
  }
  const { finalFile, contentEncoding, stats } = representation;
  res.setHeader("Content-Type", getContentType(resolvedFile));
  if (contentEncoding && !isIndexHtml) res.setHeader("Content-Encoding", contentEncoding);

  if (!isIndexHtml) {
    const hashedAsset = isHashedAsset(resolvedFile);
    const etag = fileETag(Number(stats.size), Number(stats.mtimeMs));
    res.setHeader("ETag", etag);
    res.setHeader("Last-Modified", stats.mtime.toUTCString());
    res.setHeader("Content-Length", String(stats.size));
    setResponseCacheHeaders(res, false, hashedAsset);
    if (isNotModified(etag, stats.mtime, req.headers)) {
      res.removeHeader("Content-Length");
      res.status(304).end();
      return;
    }
    if (req.method === "HEAD") {
      res.status(200).end();
      return;
    }
    if (hashedAsset) {
      serveHashedStaticFile(res, finalFile, stats);
      return;
    }
    serveStaticFile(res, finalFile);
    return;
  }

  setResponseCacheHeaders(res, true, false);

  if (req.method === "HEAD") {
    res.status(200).end();
    return;
  }

  sendIndexHtml(res, finalFile, stats, req, label, contentEncoding);
}

interface CachedStaticAsset {
  mtimeMs: number;
  size: number;
  buffer: Buffer;
}

const staticAssetCache = new Map<string, CachedStaticAsset>();
let staticAssetCacheBytes = 0;

function readCachedHashedAsset(filePath: string, stats: Stats): Buffer | null {
  const size = Number(stats.size);
  if (size > STATIC_ASSET_CACHE_MAX_ENTRY_BYTES) {
    return null;
  }
  const mtimeMs = Number(stats.mtimeMs);
  const cached = staticAssetCache.get(filePath);
  if (cached) {
    if (cached.mtimeMs === mtimeMs && cached.size === size) {
      staticAssetCache.delete(filePath);
      staticAssetCache.set(filePath, cached);
      return cached.buffer;
    }
    staticAssetCache.delete(filePath);
    staticAssetCacheBytes -= cached.buffer.byteLength;
  }

  const buffer = readFileSync(filePath);
  if (buffer.byteLength <= STATIC_ASSET_CACHE_MAX_ENTRY_BYTES && buffer.byteLength === size) {
    while (
      staticAssetCacheBytes + buffer.byteLength > STATIC_ASSET_CACHE_MAX_TOTAL_BYTES &&
      staticAssetCache.size > 0
    ) {
      const oldest = staticAssetCache.entries().next().value as
        | [string, CachedStaticAsset]
        | undefined;
      if (!oldest) break;
      staticAssetCache.delete(oldest[0]);
      staticAssetCacheBytes -= oldest[1].buffer.byteLength;
    }
    staticAssetCache.set(filePath, { mtimeMs, size, buffer });
    staticAssetCacheBytes += buffer.byteLength;
  }
  return buffer;
}

function serveHashedStaticFile(res: Response, filePath: string, stats: Stats): void {
  try {
    const buffer = readCachedHashedAsset(filePath, stats);
    if (buffer !== null) {
      if (buffer.byteLength !== Number(stats.size)) {
        res.setHeader("Content-Length", String(buffer.byteLength));
      }
      res.status(200).end(buffer);
      return;
    }
  } catch {
    if (!res.headersSent) {
      res.removeHeader("Content-Length");
      res.status(500).end();
    } else {
      res.end();
    }
    return;
  }
  serveStaticFile(res, filePath);
}

function serveStaticFile(res: Response, filePath: string): void {
  const stream = createReadStream(filePath, { highWaterMark: STATIC_STREAM_HIGH_WATER_MARK });
  stream.on("error", () => {
    if (!res.headersSent) {
      res.removeHeader("Content-Length");
      res.status(500).end();
    } else {
      res.end();
    }
  });
  stream.pipe(res);
}

interface CachedIndexHtmlTemplate {
  mtimeMs: number;
  size: number;
  prefix: string;
  suffix: string;
}

const indexHtmlTemplateCache = new Map<string, CachedIndexHtmlTemplate>();
const renderedIndexHtmlCache = new Map<string, Buffer>();

function readIndexHtmlTemplate(filePath: string, stats: Stats): CachedIndexHtmlTemplate {
  const mtimeMs = Number(stats.mtimeMs);
  const size = Number(stats.size);
  const cached = getLru(indexHtmlTemplateCache, filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached;
  }
  const html = readFileSync(filePath, "utf-8");
  const match = /<\/head>/i.exec(html);
  const entry: CachedIndexHtmlTemplate = match
    ? {
        mtimeMs,
        size,
        prefix: html.slice(0, match.index),
        suffix: `</head>${html.slice(match.index + match[0].length)}`,
      }
    : {
        mtimeMs,
        size,
        prefix: "",
        suffix: html,
      };
  setLru(indexHtmlTemplateCache, filePath, entry, INDEX_TEMPLATE_CACHE_MAX_ENTRIES);
  return entry;
}

function sendIndexHtml(
  res: Response,
  filePath: string,
  stats: Stats,
  req: Parameters<RequestHandler>[0],
  label: string,
  contentEncoding: string | null,
): void {
  try {
    const mtimeMs = Number(stats.mtimeMs);
    const size = Number(stats.size);
    const hint = resolveConnectionHint(req, label);
    const encoding =
      contentEncoding === "br" || contentEncoding === "gzip" ? contentEncoding : null;
    const cacheKey = `${filePath}\0${mtimeMs}\0${size}\0${hint.listen}\0${hint.useTls ? "1" : "0"}\0${hint.label}\0${encoding ?? ""}`;
    const cached = getLru(renderedIndexHtmlCache, cacheKey);
    if (cached) {
      if (encoding) {
        res.setHeader("Content-Encoding", encoding);
      }
      res.setHeader("Content-Length", String(cached.byteLength));
      res.status(200).end(cached);
      return;
    }

    const identityKey = encoding
      ? `${filePath}\0${mtimeMs}\0${size}\0${hint.listen}\0${hint.useTls ? "1" : "0"}\0${hint.label}\0`
      : cacheKey;
    let raw = getLru(renderedIndexHtmlCache, identityKey);
    if (!raw) {
      const template = readIndexHtmlTemplate(filePath, stats);
      const script = `<script>window.__PASEO_INITIAL_DAEMON_CONNECTION__=${serializeInlineScriptJson(hint)}</script>`;
      raw = Buffer.from(template.prefix + script + template.suffix, "utf-8");
      setLru(renderedIndexHtmlCache, identityKey, raw, RENDERED_INDEX_CACHE_MAX_ENTRIES);
    }

    if (encoding) {
      const compress = encoding === "br" ? brotliCompress : gzip;
      compress(raw, (error, body) => {
        if (error) {
          res.setHeader("Content-Length", String(raw.byteLength));
          res.status(200).end(raw);
          return;
        }
        setLru(renderedIndexHtmlCache, cacheKey, body, RENDERED_INDEX_CACHE_MAX_ENTRIES);
        res.setHeader("Content-Encoding", encoding);
        res.setHeader("Content-Length", String(body.byteLength));
        res.status(200).end(body);
      });
      return;
    }

    res.setHeader("Content-Length", String(raw.byteLength));
    res.status(200).end(raw);
  } catch {
    res.status(500).end();
  }
}

function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003C")
    .replace(/>/g, "\\u003E")
    .replace(/&/g, "\\u0026");
}

/**
 * A Host header carries no port when the client used the scheme's default one,
 * which is what every browser sends to a proxy terminating TLS on 443. The app
 * parses `listen` with parseHostPort, which requires an explicit port and
 * rejects the value outright, so the hint has to spell the port out.
 */
function hasExplicitPort(host: string): boolean {
  if (host.startsWith("[")) {
    // IPv6 literals are bracketed: [::1] has no port, [::1]:443 does.
    const end = host.indexOf("]");
    return end !== -1 && /^:\d{1,5}$/.test(host.slice(end + 1));
  }
  const colon = host.indexOf(":");
  return colon !== -1 && colon === host.lastIndexOf(":") && /^\d{1,5}$/.test(host.slice(colon + 1));
}

function resolveConnectionHint(
  req: Parameters<RequestHandler>[0],
  label: string,
): { listen: string; useTls: boolean; label: string } {
  const host = typeof req.headers.host === "string" ? req.headers.host : "";
  const useTls = req.protocol === "https";
  let listen = host;
  if (host && !hasExplicitPort(host)) {
    listen = `${host}:${useTls ? 443 : 80}`;
  }
  return {
    listen,
    useTls,
    label,
  };
}
