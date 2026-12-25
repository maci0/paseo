import path from "node:path";
import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";

const CLIPBOARD_TIMEOUT_MS = 2000;
const HASHED_EXPO_ASSET_RE = /-[0-9a-f]{32}\.(?:js|css)$/;
const HEAD_CLOSE_RE = /<\/head>/i;
const MATCH_MEDIA_CACHE = `(()=>{const o=window.matchMedia?.bind(window);if(!o)return;const c=new Map();window.matchMedia=(q)=>{let m=c.get(q);if(!m){m=o(q);if(c.size<64)c.set(q,m);}return m;};})();`;
const INDEX_RESPONSE_INIT = {
  headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
};

let cachedPathEnv = process.env.PATH ?? "";
const resolvedBinaryCache = new Map();

function resolveClipboardCommand(command) {
  const currentPath = process.env.PATH ?? "";
  if (currentPath !== cachedPathEnv) {
    cachedPathEnv = currentPath;
    resolvedBinaryCache.clear();
  }
  if (resolvedBinaryCache.has(command)) {
    return resolvedBinaryCache.get(command);
  }
  const resolved = Bun.which(command) ?? null;
  resolvedBinaryCache.set(command, resolved);
  return resolved;
}

function getReadClipboardCandidates() {
  if (process.platform === "darwin") return [["pbpaste"]];
  if (process.platform === "win32") {
    return [["powershell.exe", "-NoProfile", "-Command", "Get-Clipboard -Raw"]];
  }
  return process.env.WAYLAND_DISPLAY
    ? [
        ["wl-paste", "--no-newline"],
        ["xclip", "-o", "-selection", "clipboard"],
        ["xsel", "-ob"],
      ]
    : [
        ["xclip", "-o", "-selection", "clipboard"],
        ["xsel", "-ob"],
        ["wl-paste", "--no-newline"],
      ];
}

function getWriteClipboardCandidates() {
  if (process.platform === "darwin") return [["pbcopy"]];
  if (process.platform === "win32") return [["clip.exe"]];
  return process.env.WAYLAND_DISPLAY
    ? [["wl-copy"], ["xclip", "-i", "-selection", "clipboard"], ["xsel", "-ib"]]
    : [["xclip", "-i", "-selection", "clipboard"], ["xsel", "-ib"], ["wl-copy"]];
}

async function runClipboardRead(command, args) {
  const resolved = resolveClipboardCommand(command);
  if (!resolved) return null;
  let proc;
  try {
    proc = Bun.spawn([resolved, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
    });
  } catch {
    resolvedBinaryCache.set(command, null);
    return null;
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process already exited.
    }
  }, CLIPBOARD_TIMEOUT_MS);
  try {
    const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (timedOut || exitCode !== 0) return null;
    return text ?? "";
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function runClipboardWrite(command, args, text) {
  const resolved = resolveClipboardCommand(command);
  if (!resolved) return false;
  let proc;
  try {
    proc = Bun.spawn([resolved, ...args], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
  } catch {
    resolvedBinaryCache.set(command, null);
    return false;
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process already exited.
    }
  }, CLIPBOARD_TIMEOUT_MS);
  try {
    proc.stdin.write(text);
    await proc.stdin.end();
    const exitCode = await proc.exited;
    return !timedOut && exitCode === 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readSystemClipboardText() {
  for (const [command, ...args] of getReadClipboardCandidates()) {
    const text = await runClipboardRead(command, args);
    if (text !== null) return text;
  }
  return null;
}

async function writeSystemClipboardText(text) {
  for (const [command, ...args] of getWriteClipboardCandidates()) {
    if (await runClipboardWrite(command, args, text)) return true;
  }
  return false;
}

function extractPathname(rawUrl) {
  if (rawUrl.includes("\\")) return new URL(rawUrl).pathname;
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return new URL(rawUrl).pathname;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return "/";
  let pathEnd = rawUrl.length;
  const queryStart = rawUrl.indexOf("?", pathStart);
  if (queryStart !== -1 && queryStart < pathEnd) pathEnd = queryStart;
  const hashStart = rawUrl.indexOf("#", pathStart);
  if (hashStart !== -1 && hashStart < pathEnd) pathEnd = hashStart;
  return rawUrl.slice(pathStart, pathEnd);
}

function assetCacheControl(pathname) {
  if (pathname.endsWith(".html")) return "no-cache";
  // Expo gives exported scripts and styles a new URL when their content changes.
  if (pathname.startsWith("/_expo/static/") && HASHED_EXPO_ASSET_RE.test(pathname)) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

export function createUiHost({
  webRoot,
  daemonUrl,
  port = 6769,
  localServerId = null,
  updater = null,
}) {
  const root = path.resolve(webRoot);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const indexPath = path.join(root, "index.html");
  const target = new URL(daemonUrl);
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new Error("Invalid daemon HTTP URL");
  }
  const identity = JSON.stringify(localServerId).replace(/</g, "\\u003c");
  const sessions = new Set();
  const allowedHosts = new Set();
  const allowedOrigins = new Set();
  let indexScript = "";
  let cachedIndex = null;
  let server;
  const allowed = (request) => {
    const host = request.headers.get("host");
    if (!host || !allowedHosts.has(host)) return false;
    const origin = request.headers.get("origin");
    return !origin || allowedOrigins.has(origin);
  };
  const extractPathAndSearch = (rawUrl) => {
    const schemeEnd = rawUrl.indexOf("://");
    if (schemeEnd === -1 || rawUrl.includes("\\")) {
      const parsed = new URL(rawUrl);
      return parsed.pathname + parsed.search;
    }
    const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
    if (pathStart === -1) return "/";
    const hashStart = rawUrl.indexOf("#", pathStart);
    return hashStart === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, hashStart);
  };
  const proxy = (request) => {
    const pathAndSearch = extractPathAndSearch(request.url);
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("connection");
    headers.set("origin", target.origin);
    headers.set("accept-encoding", "identity");
    return fetch(new URL(pathAndSearch, target), {
      method: request.method,
      headers,
      redirect: "manual",
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    });
  };
  const indexResponse = async () => {
    const file = Bun.file(indexPath);
    const info = await file.stat();
    if (cachedIndex && cachedIndex.mtimeMs === info.mtimeMs && cachedIndex.size === info.size) {
      return new Response(cachedIndex.body, INDEX_RESPONSE_INIT);
    }
    const html = await file.text();
    const body = Buffer.from(html.replace(HEAD_CLOSE_RE, `${indexScript}</head>`), "utf8");
    cachedIndex = { mtimeMs: info.mtimeMs, size: info.size, body };
    return new Response(body, INDEX_RESPONSE_INIT);
  };
  const handleClipboard = async (request) => {
    const method = request.method;
    if (method !== "GET" && method !== "POST") {
      return new Response("Not found", { status: 404 });
    }
    if (!allowed(request) || request.headers.get("x-paseo-clipboard") !== "1") {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    if (method === "GET") {
      const text = await readSystemClipboardText();
      return text === null
        ? Response.json({ error: "Clipboard unavailable" }, { status: 503 })
        : Response.json({ text });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    if (typeof body?.text !== "string") {
      return Response.json({ error: "text must be a string" }, { status: 400 });
    }
    if (!(await writeSystemClipboardText(body.text))) {
      return Response.json({ error: "Clipboard unavailable" }, { status: 503 });
    }
    return Response.json({ ok: true });
  };
  const handleUpdate = async (request) => {
    const method = request.method;
    if (method === "GET") {
      if (!updater) return Response.json({ available: false, currentVersion: null, version: null });
      try {
        const { currentVersion, update } = await updater.check();
        return Response.json({
          available: Boolean(update),
          currentVersion,
          version: update?.version ?? null,
        });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : "Update check failed" },
          { status: 502 },
        );
      }
    }
    if (method === "POST") {
      if (!updater) {
        return Response.json({ error: "Updates are unavailable" }, { status: 404 });
      }
      try {
        const { update } = await updater.check();
        if (!update) return Response.json({ installed: false, version: null });
        await updater.stage(update);
        return Response.json(await updater.install());
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : "Update failed" },
          { status: 502 },
        );
      }
    }
    return new Response("Not found", { status: 404 });
  };
  const handleHttp = async (request, rawPathname) => {
    const method = request.method;
    if (rawPathname === "/__paseo_ui/health" && method === "GET") {
      return Response.json({ ok: true, framework: "elysia", daemon: target.origin });
    }
    if (rawPathname === "/__paseo_ui/clipboard") return handleClipboard(request);
    if (rawPathname === "/__paseo_ui/update") return handleUpdate(request);
    if (rawPathname.startsWith("/.well-known/") || rawPathname.startsWith("/api/")) {
      return proxy(request);
    }
    if (method !== "GET") {
      return new Response("Not found", { status: 404 });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(rawPathname);
    } catch {
      return new Response("Invalid path", { status: 400 });
    }
    const filePath = path.resolve(root, "." + pathname);
    if (filePath !== root && !filePath.startsWith(rootPrefix)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (filePath === root || filePath === indexPath) return indexResponse();
    const file = Bun.file(filePath);
    if (await file.exists()) {
      return new Response(file, {
        headers: {
          "Cache-Control": assetCacheControl(pathname),
        },
      });
    }
    if (path.extname(pathname)) return new Response("Not found", { status: 404 });
    return indexResponse();
  };

  async function upgrade(request) {
    const upstreamUrl = new URL(extractPathAndSearch(request.url), target);
    upstreamUrl.protocol = target.protocol === "https:" ? "wss:" : "ws:";
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const wsOptions =
      protocols.length > 0
        ? { protocols, headers: { Origin: target.origin } }
        : { headers: { Origin: target.origin } };
    const upstream = new globalThis.WebSocket(upstreamUrl.toString(), wsOptions);
    upstream.binaryType = "arraybuffer";
    const session = { upstream, front: null, pending: [], pendingBytes: 0, closed: false };
    const terminateUpstream = () => {
      try {
        upstream.close();
      } catch {
        // Already closed.
      }
    };
    upstream.addEventListener("message", (event) => {
      const data = event.data;
      const isString = typeof data === "string";
      const byteLength = isString ? data.length : data.byteLength;
      if (byteLength > MAX_WEBSOCKET_MESSAGE_BYTES) {
        terminateUpstream();
        return;
      }
      if (session.front) {
        session.front.send(isString ? data : new Uint8Array(data));
      } else {
        session.pendingBytes += byteLength;
        if (session.pendingBytes > MAX_WEBSOCKET_MESSAGE_BYTES) {
          terminateUpstream();
          return;
        }
        session.pending.push([isString ? data : new Uint8Array(data), !isString]);
      }
    });
    upstream.addEventListener("error", () =>
      session.front?.close(1011, "Daemon connection failed"),
    );
    upstream.addEventListener("close", () => {
      session.closed = true;
      session.front?.close();
    });
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          terminateUpstream();
          reject(new Error("Daemon timeout"));
        }, 10_000);
        const onOpen = () => {
          clearTimeout(timeout);
          upstream.removeEventListener("error", onError);
          upstream.removeEventListener("close", onClose);
          resolve();
        };
        const onError = (error) => {
          clearTimeout(timeout);
          upstream.removeEventListener("open", onOpen);
          upstream.removeEventListener("close", onClose);
          reject(error);
        };
        const onClose = () => {
          clearTimeout(timeout);
          upstream.removeEventListener("open", onOpen);
          upstream.removeEventListener("error", onError);
          reject(new Error("Daemon closed"));
        };
        upstream.addEventListener("open", onOpen, { once: true });
        upstream.addEventListener("error", onError, { once: true });
        upstream.addEventListener("close", onClose, { once: true });
      });
      if (session.closed) throw new Error("Daemon closed");
      const upgradeOptions = upstream.protocol
        ? { data: session, headers: { "Sec-WebSocket-Protocol": upstream.protocol } }
        : { data: session };
      if (server.upgrade(request, upgradeOptions)) {
        sessions.add(session);
        return;
      }
    } catch {
      /* The HTTP handshake must fail rather than create a disconnected client. */
    }
    terminateUpstream();
    return new Response("Daemon unavailable", { status: 502 });
  }
  server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      if (!allowed(request)) return new Response("Forbidden", { status: 403 });
      const rawPathname = extractPathname(request.url);
      if (rawPathname === "/ws" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return upgrade(request);
      }
      return handleHttp(request, rawPathname);
    },
    websocket: {
      maxPayloadLength: MAX_WEBSOCKET_MESSAGE_BYTES,
      backpressureLimit: 2 * MAX_WEBSOCKET_MESSAGE_BYTES,
      closeOnBackpressureLimit: true,
      open(socket) {
        const session = socket.data;
        session.front = socket;
        for (const [data] of session.pending) socket.send(data);
        session.pending = [];
        session.pendingBytes = 0;
        if (session.closed) socket.close();
      },
      message(socket, data) {
        const upstream = socket.data.upstream;
        if (
          upstream.readyState !== globalThis.WebSocket.OPEN ||
          upstream.bufferedAmount > 2 * MAX_WEBSOCKET_MESSAGE_BYTES
        ) {
          socket.close(1013, "Daemon busy");
          return;
        }
        try {
          upstream.send(data);
        } catch {
          socket.close(1011);
        }
      },
      close(socket) {
        sessions.delete(socket.data);
        socket.data.upstream.close();
      },
    },
  });
  allowedHosts.add(`127.0.0.1:${server.port}`);
  allowedHosts.add(`localhost:${server.port}`);
  allowedOrigins.add(`http://127.0.0.1:${server.port}`);
  allowedOrigins.add(`http://localhost:${server.port}`);
  const hint = { listen: `127.0.0.1:${server.port}`, useTls: false, label: "Paseo Bun" };
  indexScript = `<script>${MATCH_MEDIA_CACHE}window.__PASEO_INITIAL_DAEMON_CONNECTION__=${JSON.stringify(hint)};window.__PASEO_LOCAL_DAEMON_SERVER_ID__=${identity};window.__PASEO_BUN_DESKTOP__=true</script>`;
  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    stop() {
      for (const session of sessions) {
        try {
          session.upstream.close();
        } catch {
          // Already closed.
        }
      }
      sessions.clear();
      server.stop(true);
    },
  };
}
