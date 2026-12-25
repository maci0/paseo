import type { Agent } from "node:http";
import { HttpsProxyAgent } from "https-proxy-agent";

export interface ProxyEnvironment {
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

let environment = readProxyEnvironment(process.env, process.platform).environment;

export function readProxyEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): {
  environment: ProxyEnvironment;
  ignored: string[];
} {
  // process.env lookups are case-insensitive on Windows. Read each actual entry once.
  const values = new Map(
    Object.entries(env).map(([name, value]) => [
      platform === "win32" ? name.toLowerCase() : name,
      value,
    ]),
  );
  const ignored: string[] = [];
  function proxy(variable: string): string | undefined {
    const value = values.get(variable);
    if (value === undefined) return undefined;
    if (!value.trim()) return undefined;
    try {
      const url = new URL(value.includes("://") ? value : `http://${value}`);
      if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error("Unsupported proxy protocol");
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      return url.href;
    } catch {
      ignored.push(variable);
      return undefined;
    }
  }
  const httpProxy = proxy("http_proxy") ?? proxy("HTTP_PROXY") ?? "";
  return {
    environment: {
      httpProxy,
      httpsProxy: proxy("https_proxy") ?? proxy("HTTPS_PROXY") ?? httpProxy,
      noProxy: values.get("no_proxy") ?? values.get("NO_PROXY") ?? "",
    },
    ignored,
  };
}

export function setProxyEnvironment(next: ProxyEnvironment): void {
  environment = next;
}

export function bypassList(noProxy: string): string {
  return noProxy.split(/[,\s]+/).includes("*") ? "*" : `${noProxy},localhost,127.0.0.1,[::1],::1`;
}

/** ws uses Node HTTP agents rather than the fetch dispatcher. */
export function webSocketProxyAgent(address: string): Agent | undefined {
  const url = new URL(address);
  const hostname = url.hostname.toLowerCase();
  const secure =
    url.protocol === "wss:" || (process.versions.v8 === "0.0.0" && url.protocol === "https:");
  const port = url.port || (secure ? "443" : "80");
  const entries = bypassList(environment.noProxy)
    .toLowerCase()
    .split(/[,\s]+/);
  if (
    entries.some((entry) => {
      if (entry === "*") return true;
      const match = entry.match(/^(.+):(\d+)$/);
      if (match && Number(match[2]) !== Number(port)) return false;
      const host = (match ? match[1]! : entry).replace(/^\*?\./, "");
      return host !== "" && (hostname === host || hostname.endsWith(`.${host}`));
    })
  )
    return undefined;
  const proxy = secure ? environment.httpsProxy : environment.httpProxy;
  return proxy ? new HttpsProxyAgent(proxy) : undefined;
}
