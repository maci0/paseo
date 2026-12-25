import * as undici from "undici";
import {
  bypassList,
  readProxyEnvironment,
  setProxyEnvironment,
  webSocketProxyAgent,
} from "./proxy-environment.js";

export { webSocketProxyAgent } from "./proxy-environment.js";

const { EnvHttpProxyAgent, Pool, setGlobalDispatcher } = undici;

function proxyClient(origin: URL, options: object) {
  const pool = new Pool(origin, options);
  if (!origin.username && !origin.password) return pool;
  const credentials = `${decodeURIComponent(origin.username)}:${decodeURIComponent(origin.password)}`;
  const authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
  // This pool only sends CONNECT requests to this proxy, never requests to the origin.
  // undici's URL auth requires both fields; HTTP Basic also permits either field to be empty.
  return pool.compose(
    (dispatch) => (request, handler) =>
      dispatch(
        {
          ...request,
          headers: { ...request.headers, "proxy-authorization": authorization },
        },
        handler,
      ),
  );
}

/** Install once at startup; return ignored variable names for logging without exposing credentials. */
export function initializeEnvironmentProxy(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const resolved = readProxyEnvironment(env, platform);
  const environment = resolved.environment;
  setProxyEnvironment(environment);
  if (process.versions.v8 === "0.0.0") {
    const setFetchProxyAgent = (
      undici as typeof undici & {
        setFetchProxyAgent?: (select: typeof webSocketProxyAgent) => void;
      }
    ).setFetchProxyAgent;
    if (setFetchProxyAgent) {
      setFetchProxyAgent(webSocketProxyAgent);
      return resolved.ignored;
    }
  }
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: environment.httpProxy,
      httpsProxy: environment.httpsProxy,
      noProxy: bypassList(environment.noProxy),
      clientFactory: proxyClient,
    }),
  );
  return resolved.ignored;
}
